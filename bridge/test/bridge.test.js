import assert from 'node:assert/strict';
import test from 'node:test';
import {
  luhnCheck,
  maskPan,
  parseCobolSettlement,
  processBatch,
  serializeCobolRequest,
} from '../src/cobol-runner.js';
import { decodeIso8583, encodeIso8583, frameMessage } from '../src/iso8583.js';
import { createSwitchCore } from '../src/server.js';
import { buildHighloadBatch, dispatchBatch, isValidTonAddress } from '../src/ton-relayer.js';

const TEST_TON_ADDR = 'EQD__________________________________________0vo';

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
});
