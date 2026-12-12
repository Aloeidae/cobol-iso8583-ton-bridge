import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import {
  luhnCheck,
  maskPan,
  parseCobolSettlement,
  processBatch,
  serializeCobolRequest,
} from '../src/cobol-runner.js';
import { decodeIso8583, encodeIso8583, frameMessage } from '../src/iso8583.js';
import { sendIsoMessage } from '../src/pos-sim.js';
import { createSwitchCore, startSwitchServers } from '../src/server.js';
import {
  buildHighloadBatch,
  dispatchBatch,
  formatNanoton,
  isValidTonAddress,
} from '../src/ton-relayer.js';

const TEST_TON_ADDR = 'EQD__________________________________________0vo';
const COBOL_BIN = resolve(import.meta.dirname, '../../cobol/bin/iso-switch');

test('encodes and decodes ISO 8583 messages with LLVAR and LLLVAR fields', () => {
  const encoded = encodeIso8583('0200', {
    2: '4111111111111111',
    3: '000000',
    4: '000000012500',
    11: '000042',
    18: '5411',
    37: 'RRN000000042',
    41: 'POS00001',
    42: 'MERCH0000000001',
    48: TEST_TON_ADDR,
    49: '840',
  });

  const decoded = decodeIso8583(encoded);
  assert.equal(decoded.mti, '0200');
  assert.equal(decoded.fields[2], '4111111111111111');
  assert.equal(decoded.fields[4], '000000012500');
  assert.equal(decoded.fields[48], TEST_TON_ADDR);
});

test('validates Luhn checksum and masks PAN without leaking middle digits', () => {
  assert.equal(luhnCheck('4111111111111111'), true);
  assert.equal(luhnCheck('4111111111111112'), false);
  assert.equal(maskPan('4111111111111111'), '411111******1111');
});

test('computes fixed-point fees and nanoton conversion matching COBOL schedule', () => {
  const { records } = processBatch([
    {
      mti: '0200',
      pan: '4111111111111111',
      amountCents: 10000,
      mcc: '5411',
      tonAddress: TEST_TON_ADDR,
    },
  ]);

  assert.equal(records.length, 1);
  const rec = records[0];
  assert.equal(rec.respCode, '00');
  assert.equal(rec.maskedPan, '411111******1111');
  assert.equal(rec.interchangeCents, 180);
  assert.equal(rec.schemeCents, 15);
  assert.equal(rec.acquirerCents, 35);
  assert.equal(rec.netCents, 9770);
  assert.equal(rec.netNanoton, '19540000000');
});

test('declines invalid card, restricted MCC, and over-limit transactions', () => {
  const { records } = processBatch([
    { pan: '4111111111111112', amountCents: 5000, mcc: '5411' },
    { pan: '4111111111111111', amountCents: 5000, mcc: '7995' },
    { pan: '4111111111111111', amountCents: 600000, mcc: '5411' },
  ]);

  assert.equal(records[0].respCode, '14');
  assert.equal(records[1].respCode, '57');
  assert.equal(records[2].respCode, '51');
});

test('serializes fixed-width COBOL request records to exact 147 bytes', () => {
  const line = serializeCobolRequest({
    mti: '0200',
    pan: '4111111111111111',
    amountCents: 2500,
    tonAddress: TEST_TON_ADDR,
  });
  assert.equal(line.length, 147);
});

test('parses fixed-width COBOL settlement output records', () => {
  const raw =
    '0210' +
    '00' +
    '000001' +
    'RRN000000001' +
    'MERCHANT0000001' +
    '411111******1111   ' +
    '000000010000' +
    '000000180' +
    '000000015' +
    '000000035' +
    '000000009770' +
    '000000019540000000' +
    '840' +
    TEST_TON_ADDR;

  const parsed = parseCobolSettlement(raw);
  assert.equal(parsed.respCode, '00');
  assert.equal(parsed.netCents, 9770);
  assert.equal(parsed.netNanoton, '19540000000');
  assert.equal(parsed.tonAddress, TEST_TON_ADDR);
});

test('aggregates approved merchant settlements into TON Highload batch', async () => {
  assert.equal(isValidTonAddress(TEST_TON_ADDR), true);
  const { records } = processBatch([
    { pan: '4111111111111111', amountCents: 10000, rrn: 'RRN000000001', tonAddress: TEST_TON_ADDR },
    { pan: '4111111111111111', amountCents: 10000, rrn: 'RRN000000002', tonAddress: TEST_TON_ADDR },
    { pan: '4111111111111112', amountCents: 10000, rrn: 'RRN000000003', tonAddress: TEST_TON_ADDR },
  ]);

  const batches = buildHighloadBatch(records, { batchId: 'test-batch-1' });
  assert.equal(batches.length, 1);
  assert.equal(batches[0].transferCount, 1);
  assert.equal(batches[0].transfers[0].txCount, 2);
  assert.equal(batches[0].totalNanoton, '39080000000');

  const receipt = await dispatchBatch(batches[0], { mode: 'dry-run' });
  assert.equal(receipt.status, 'simulated');
  assert.equal(receipt.batchId, 'test-batch-1');
});

test('processes framed ISO 8583 request through switch core and settles batch', async () => {
  const core = createSwitchCore();
  const reqPayload = encodeIso8583('0200', {
    2: '4111111111111111',
    3: '000000',
    4: '000000010000',
    11: '000007',
    18: '5411',
    37: 'RRN000000007',
    41: 'POS00001',
    42: 'MERCH0000000001',
    48: TEST_TON_ADDR,
    49: '840',
  });

  const framed = frameMessage(reqPayload);
  assert.equal(framed.readUInt16BE(0), reqPayload.length);

  const respRaw = core.handleIsoFrame(framed.subarray(2).toString('ascii'));
  const resp = decodeIso8583(respRaw);
  assert.equal(resp.mti, '0210');
  assert.equal(resp.fields[39], '00');
  assert.equal(core.ledger.length, 1);
  assert.equal(core.ledger[0].maskedPan, '411111******1111');

  const settled = await core.settleAll('dry-run');
  assert.equal(settled.batchCount, 1);
  assert.equal(settled.results[0].batch.totalNanoton, '19540000000');

  const secondSettle = await core.settleAll('dry-run');
  assert.equal(secondSettle.batchCount, 0);
});

test('formats large nanoton values without floating-point precision loss', () => {
  assert.equal(formatNanoton(19540000000n), '19.540000000');
  assert.equal(formatNanoton('9007199254740993123456789'), '9007199254740993.123456789');
});

test('matches GnuCOBOL binary output identically against JS reference engine', { skip: !existsSync(COBOL_BIN) }, () => {
  const sample = [
    { mti: '0200', pan: '4111111111111111', amountCents: 10000, mcc: '5411', rrn: 'RRN000000010', tonAddress: TEST_TON_ADDR },
    { mti: '0100', pan: '5500000000000004', amountCents: 24999, mcc: '5999', rrn: 'RRN000000011', tonAddress: TEST_TON_ADDR },
    { mti: '0200', pan: '4111111111111112', amountCents: 5000, mcc: '5411', rrn: 'RRN000000012', tonAddress: TEST_TON_ADDR },
    { mti: '0200', pan: '4111111111111111', amountCents: 5000, mcc: '7995', rrn: 'RRN000000013', tonAddress: TEST_TON_ADDR },
    { mti: '0200', pan: '4111111111111111', amountCents: 600000, mcc: '5411', rrn: 'RRN000000014', tonAddress: TEST_TON_ADDR },
  ];

  const cobolRes = processBatch(sample, { cobolBin: COBOL_BIN });
  const jsRes = processBatch(sample, { engine: 'js' });

  assert.equal(cobolRes.engine, 'gnucobol');
  assert.equal(jsRes.engine, 'js-reference');
  assert.deepEqual(cobolRes.records, jsRes.records);
});

test('processes live TCP ISO 8583 frame and settles via HTTP endpoint', async (t) => {
  const srv = await startSwitchServers({ tcpPort: 0, httpPort: 0 });
  try {
    let posRes;
    try {
      posRes = await sendIsoMessage({
        port: srv.tcpPort,
        mti: '0200',
        fields: {
          2: '4111111111111111',
          3: '000000',
          4: '000000010000',
          11: '000007',
          18: '5411',
          37: 'RRN000000007',
          41: 'POS00001',
          42: 'MERCH0000000001',
          48: TEST_TON_ADDR,
          49: '840',
        },
      });
    } catch (err) {
      if (err.code === 'EACCES') {
        t.skip('Loopback TCP sockets are restricted in this environment');
        return;
      }
      throw err;
    }

    assert.equal(posRes.mti, '0210');
    assert.equal(posRes.fields[39], '00');

    const settleRes = await fetch(`http://127.0.0.1:${srv.httpPort}/settle`, {
      method: 'POST',
    });
    assert.equal(settleRes.status, 200);
    const body = await settleRes.json();
    assert.equal(body.batchCount, 1);
    assert.equal(body.results[0].batch.totalNanoton, '19540000000');

    const metricsRes = await fetch(`http://127.0.0.1:${srv.httpPort}/metrics`);
    assert.equal(metricsRes.status, 200);
    const metricsText = await metricsRes.text();
    assert.match(metricsText, /iso8583_tx_total\{resp_code="00"\} 1/);
    assert.match(metricsText, /iso8583_settled_batches_total 1/);
  } finally {
    await srv.close();
  }
});

test('handles 0800 echo, 0400 reversals, duplicate 0200 (DE39=94), and .ton domains', async () => {
  assert.equal(isValidTonAddress('coffee-shop.ton'), true);
  const core = createSwitchCore();

  const echoResp = decodeIso8583(core.handleIsoFrame(encodeIso8583('0800', { 11: '000099' })));
  assert.equal(echoResp.mti, '0810');
  assert.equal(echoResp.fields[39], '00');

  const saleFrame = encodeIso8583('0200', {
    2: '4111111111111111',
    3: '000000',
    4: '000000010000',
    11: '000101',
    18: '5411',
    37: 'RRN000000101',
    41: 'POS00001',
    42: 'MERCH_CAFE_01',
    48: 'coffee-shop.ton',
    49: '840',
  });
  assert.equal(decodeIso8583(core.handleIsoFrame(saleFrame)).fields[39], '00');
  assert.equal(decodeIso8583(core.handleIsoFrame(saleFrame)).fields[39], '94');

  const revFrame = encodeIso8583('0400', {
    4: '000000010000',
    11: '000101',
    37: 'RRN000000101',
  });
  const revResp = decodeIso8583(core.handleIsoFrame(revFrame));
  assert.equal(revResp.mti, '0410');
  assert.equal(revResp.fields[39], '00');

  const settled = await core.settleAll('dry-run');
  assert.equal(settled.batchCount, 0);
});

test('enforces Bearer token auth on HTTP API when SWITCH_API_TOKEN is set', async () => {
  const srv = await startSwitchServers({ tcpPort: 0, httpPort: 0, apiToken: 'bridge-secret' });
  try {
    const health = await fetch(`http://127.0.0.1:${srv.httpPort}/health`);
    assert.equal(health.status, 200);

    const unauth = await fetch(`http://127.0.0.1:${srv.httpPort}/ledger`);
    assert.equal(unauth.status, 401);

    const authed = await fetch(`http://127.0.0.1:${srv.httpPort}/ledger`, {
      headers: { authorization: 'Bearer bridge-secret' },
    });
    assert.equal(authed.status, 200);
  } finally {
    await srv.close();
  }
});
