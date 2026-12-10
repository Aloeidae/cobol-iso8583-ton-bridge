import { createServer as createHttpServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { pathToFileURL } from 'node:url';
import { processBatch } from './cobol-runner.js';
import { decodeIso8583, encodeIso8583, frameMessage } from './iso8583.js';
import { buildHighloadBatch, dispatchBatch } from './ton-relayer.js';

const MAX_ISO_FRAME_BYTES = 4096;

export function createSwitchCore(options = {}) {
  const ledger = [];

  function handleIsoFrame(rawPayload) {
    const decoded = decodeIso8583(rawPayload);
    const f = decoded.fields;
    const { engine, records } = processBatch(
      [
        {
          mti: decoded.mti,
          pan: f[2],
          procCode: f[3] || '000000',
          amountCents: Number(f[4] || 0),
          stan: f[11] || '000001',
          localTime: f[12] || '120000',
          localDate: f[13] || '1209',
          mcc: f[18] || '5411',
          rrn: f[37] || String(Date.now()).slice(-12),
          terminalId: f[41] || 'TERM0001',
          merchantId: f[42] || 'MERCHANT0000001',
          tonAddress: f[48] || '',
          currency: f[49] || '840',
        },
      ],
      { engine: options.engine }
    );

    const rec = records[0];
    ledger.push({
      ...rec,
      engine,
      settled: false,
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
    const pending = ledger.filter((rec) => !rec.settled && rec.respCode === '00');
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
    return { batchCount: receipts.length, results: receipts };
  }

  return { ledger, handleIsoFrame, settleAll };
}

export function startSwitchServers(options = {}) {
  const tcpPort = options.tcpPort ?? Number(process.env.ISO_TCP_PORT || 8583);
  const httpPort = options.httpPort ?? Number(process.env.HTTP_PORT || 8080);
  const host = options.host || '127.0.0.1';
  const core = createSwitchCore(options);
  const { ledger, handleIsoFrame, settleAll } = core;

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
    res.setHeader('content-type', 'application/json');

    if (req.method === 'GET' && req.url === '/health') {
      res.end(JSON.stringify({ ok: true, transactions: ledger.length }));
      return;
    }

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
