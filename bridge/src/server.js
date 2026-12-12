import { timingSafeEqual } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { pathToFileURL } from 'node:url';
import { processBatch } from './cobol-runner.js';
import { decodeIso8583, encodeIso8583, frameMessage } from './iso8583.js';
import { buildHighloadBatch, dispatchBatch } from './ton-relayer.js';

const MAX_ISO_FRAME_BYTES = 4096;

export function createSwitchCore(options = {}) {
  const ledger = [];
  const seenKeys = new Set();
  const respCounts = new Map();
  let settledBatches = 0;

  function bumpResp(code) {
    respCounts.set(code, (respCounts.get(code) || 0) + 1);
  }

  function handleIsoFrame(rawPayload) {
    const decoded = decodeIso8583(rawPayload);
    const f = decoded.fields;

    // 0800 network management / echo test.
    if (decoded.mti === '0800') {
      bumpResp('00');
      return encodeIso8583('0810', {
        11: f[11] || '000001',
        39: '00',
      });
    }

    // 0400 reversal: mark matching unsettled 0200 as reversed so it will not settle on TON.
    if (decoded.mti === '0400') {
      const targetRrn = String(f[37] || '').trim();
      const targetStan = String(f[11] || '').padStart(6, '0');
      const match = ledger.find(
        (rec) => !rec.settled && !rec.reversed && rec.respCode === '00' && rec.rrn === targetRrn && rec.stan === targetStan
      );
      const code = match ? '00' : '25';
      if (match) {
        match.reversed = true;
      }
      bumpResp(code);
      return encodeIso8583('0410', {
        4: f[4] || '000000000000',
        11: targetStan,
        37: targetRrn || '000000000000',
        39: code,
      });
    }

    const stan = String(f[11] || '000001').padStart(6, '0');
    const rrn = String(f[37] || String(Date.now()).slice(-12)).trim();
    const idempotencyKey = `${decoded.mti}:${rrn}:${stan}`;
    if (decoded.mti === '0200' && seenKeys.has(idempotencyKey)) {
      bumpResp('94');
      return encodeIso8583('0210', {
        3: f[3] || '000000',
        4: String(Number(f[4] || 0)).padStart(12, '0'),
        11: stan,
        37: rrn,
        39: '94',
        41: f[41] || 'TERM0001',
        42: f[42] || 'MERCHANT0000001',
        49: f[49] || '840',
      });
    }

    const { engine, records } = processBatch(
      [
        {
          mti: decoded.mti,
          pan: f[2],
          procCode: f[3] || '000000',
          amountCents: Number(f[4] || 0),
          stan,
          localTime: f[12] || '120000',
          localDate: f[13] || '1209',
          mcc: f[18] || '5411',
          rrn,
          terminalId: f[41] || 'TERM0001',
          merchantId: f[42] || 'MERCHANT0000001',
          tonAddress: f[48] || '',
          currency: f[49] || '840',
        },
      ],
      { engine: options.engine }
    );

    const rec = records[0];
    if (decoded.mti === '0200') {
      seenKeys.add(idempotencyKey);
    }
    bumpResp(rec.respCode);
    ledger.push({
      ...rec,
      engine,
      settled: false,
      reversed: false,
      timestamp: new Date().toISOString(),
    });

    const respFields = {
      3: f[3] || '000000',
      4: String(rec.grossCents).padStart(12, '0'),
      11: rec.stan,
      37: rec.rrn,
      39: rec.respCode,
      41: f[41] || 'TERM0001',
      42: rec.merchantId,
      49: rec.currency,
    };

    return encodeIso8583(rec.mti, respFields);
  }

  async function settleAll(mode = 'dry-run') {
    const pending = ledger.filter((rec) => !rec.settled && !rec.reversed && rec.respCode === '00');
    const batches = buildHighloadBatch(pending);
    const receipts = [];
    for (const batch of batches) {
      receipts.push({
        batch,
        receipt: await dispatchBatch(batch, { mode }),
      });
    }
    for (const rec of pending) {
      rec.settled = true;
    }
    settledBatches += receipts.length;
    return { batchCount: receipts.length, results: receipts };
  }

  function formatMetrics() {
    const pendingCount = ledger.filter((r) => !r.settled && !r.reversed && r.respCode === '00').length;
    const lines = [
      '# HELP iso8583_tx_total Total ISO 8583 responses by response code.',
      '# TYPE iso8583_tx_total counter',
    ];
    for (const [code, count] of respCounts.entries()) {
      lines.push(`iso8583_tx_total{resp_code="${code}"} ${count}`);
    }
    lines.push('# HELP iso8583_pending_settlements Approved unsettled transactions awaiting TON batch.');
    lines.push('# TYPE iso8583_pending_settlements gauge');
    lines.push(`iso8583_pending_settlements ${pendingCount}`);
    lines.push('# HELP iso8583_settled_batches_total Total TON Highload batches dispatched.');
    lines.push('# TYPE iso8583_settled_batches_total counter');
    lines.push(`iso8583_settled_batches_total ${settledBatches}`);
    return lines.join('\n') + '\n';
  }

  return { ledger, handleIsoFrame, settleAll, formatMetrics };
}

function isAuthorized(req, expectedToken) {
  if (!expectedToken) return true;
  const auth = String(req.headers.authorization || '');
  const got = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  const a = Buffer.from(got);
  const b = Buffer.from(expectedToken);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function startSwitchServers(options = {}) {
  const tcpPort = options.tcpPort ?? Number(process.env.ISO_TCP_PORT || 8583);
  const httpPort = options.httpPort ?? Number(process.env.HTTP_PORT || 8080);
  const host = options.host || '127.0.0.1';
  const apiToken = options.apiToken ?? process.env.SWITCH_API_TOKEN ?? '';
  const core = createSwitchCore(options);
  const { ledger, handleIsoFrame, settleAll, formatMetrics } = core;

  const tcpServer = createTcpServer((socket) => {
    let buffer = Buffer.alloc(0);

    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 2) {
        const msgLen = buffer.readUInt16BE(0);
        if (msgLen === 0 || msgLen > MAX_ISO_FRAME_BYTES) {
          socket.destroy();
          return;
        }
        if (buffer.length < 2 + msgLen) break;

        const payload = buffer.subarray(2, 2 + msgLen).toString('ascii');
        buffer = buffer.subarray(2 + msgLen);

        try {
          const response = handleIsoFrame(payload);
          socket.write(frameMessage(response));
        } catch {
          const fallback = encodeIso8583('0210', { 39: '30' });
          socket.write(frameMessage(fallback));
        }
      }
    });
  });

  const httpServer = createHttpServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true, transactions: ledger.length }));
      return;
    }

    if (!isAuthorized(req, apiToken)) {
      res.statusCode = 401;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }

    if (req.method === 'GET' && req.url === '/metrics') {
      res.setHeader('content-type', 'text/plain; version=0.0.4; charset=utf-8');
      res.end(formatMetrics());
      return;
    }

    res.setHeader('content-type', 'application/json');

    if (req.method === 'GET' && req.url === '/ledger') {
      res.end(JSON.stringify({ count: ledger.length, records: ledger }, null, 2));
      return;
    }

    if (req.method === 'POST' && req.url === '/settle') {
      const result = await settleAll('dry-run');
      res.end(JSON.stringify(result, null, 2));
      return;
    }

    res.statusCode = 404;
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  return new Promise((resolve) => {
    tcpServer.listen(tcpPort, host, () => {
      const actualTcpPort = tcpServer.address().port;
      httpServer.listen(httpPort, host, () => {
        const actualHttpPort = httpServer.address().port;
        resolve({
          tcpServer,
          httpServer,
          tcpPort: actualTcpPort,
          httpPort: actualHttpPort,
          ledger,
          close: () =>
            new Promise((done) => {
              tcpServer.close(() => httpServer.close(done));
            }),
        });
      });
    });
  });
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const srv = await startSwitchServers();
  console.log(`ISO 8583 TCP switch listening on 127.0.0.1:${srv.tcpPort}`);
  console.log(`HTTP settlement API listening on http://127.0.0.1:${srv.httpPort}`);
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, async () => {
      await srv.close();
      process.exit(0);
    });
  }
}
