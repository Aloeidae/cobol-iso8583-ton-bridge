import { createConnection } from 'node:net';
import { pathToFileURL } from 'node:url';
import { decodeIso8583, encodeIso8583, frameMessage } from './iso8583.js';

export function sendIsoMessage({ host = '127.0.0.1', port = 8583, mti, fields }) {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host, port }, () => {
      const raw = encodeIso8583(mti, fields);
      socket.write(frameMessage(raw));
    });

    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length < 2) return;
      const len = buffer.readUInt16BE(0);
      if (buffer.length < 2 + len) return;

      const body = buffer.subarray(2, 2 + len).toString('ascii');
      socket.end();
      resolve(decodeIso8583(body));
    });

    socket.on('error', reject);
  });
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const args = process.argv.slice(2);
  const getArg = (flag, fallback) => {
    const i = args.indexOf(flag);
    return i !== -1 && args[i + 1] ? args[i + 1] : fallback;
  };

  const port = Number(getArg('--port', '8583'));
  const pan = getArg('--pan', '4111111111111111');
  const amount = getArg('--amount', '12500');
  const mcc = getArg('--mcc', '5411');
  const tonAddress = getArg(
    '--ton',
    'EQD__________________________________________0vo'
  );
  const stan = getArg('--stan', String(Math.floor(Math.random() * 899999) + 100000));

  const res = await sendIsoMessage({
    port,
    mti: '0200',
    fields: {
      2: pan,
      3: '000000',
      4: amount.padStart(12, '0'),
      11: stan,
      12: '143000',
      13: '1209',
      18: mcc,
      37: `RRN${stan}001`.slice(0, 12),
      41: 'POS00001',
      42: 'MERCH_COFFEE_01',
      48: tonAddress,
      49: '840',
    },
  });

  console.log('POS response:', JSON.stringify(res, null, 2));
}
