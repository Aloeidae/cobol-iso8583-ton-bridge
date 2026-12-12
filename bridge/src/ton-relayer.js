import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// TON Highload Wallet v3 allows up to 254 outbound messages per batch.
const HIGHLOAD_MAX_TRANSFERS = 254;
const TON_ADDRESS_RE = /^(EQ|UQ|kQ|0Q)[A-Za-z0-9_-]{46}$/;
const TON_DNS_RE = /^[a-z0-9-]{4,63}\.ton$/i;

export function formatNanoton(nanoton) {
  const val = BigInt(nanoton);
  const sign = val < 0n ? '-' : '';
  const abs = val < 0n ? -val : val;
  const whole = abs / 1000000000n;
  const frac = (abs % 1000000000n).toString().padStart(9, '0');
  return `${sign}${whole}.${frac}`;
}

export function isValidTonAddress(addr) {
  const clean = String(addr || '').trim();
  return TON_ADDRESS_RE.test(clean) || TON_DNS_RE.test(clean);
}

export function buildHighloadBatch(settlementRecords, options = {}) {
  const approved = settlementRecords.filter(
    (rec) => rec.respCode === '00' && BigInt(rec.netNanoton) > 0n && isValidTonAddress(rec.tonAddress)
  );

  // Aggregate payouts by merchant TON address to minimize on-chain messages.
  const byAddress = new Map();
  for (const rec of approved) {
    const prev = byAddress.get(rec.tonAddress) || {
      destination: rec.tonAddress,
      merchantId: rec.merchantId,
      amountNanoton: 0n,
      netCents: 0,
      txCount: 0,
      rrns: [],
    };
    prev.amountNanoton += BigInt(rec.netNanoton);
    prev.netCents += rec.netCents;
    prev.txCount += 1;
    prev.rrns.push(rec.rrn);
    byAddress.set(rec.tonAddress, prev);
  }

  const transfers = Array.from(byAddress.values()).map((item) => ({
    destination: item.destination,
    merchantId: item.merchantId,
    amountNanoton: item.amountNanoton.toString(),
    amountTon: formatNanoton(item.amountNanoton),
    netCents: item.netCents,
    txCount: item.txCount,
    comment: `ISO8583-SETTLE:${item.merchantId}:${item.txCount}`,
    rrns: item.rrns,
  }));

  const chunks = [];
  for (let i = 0; i < transfers.length; i += HIGHLOAD_MAX_TRANSFERS) {
    const slice = transfers.slice(i, i + HIGHLOAD_MAX_TRANSFERS);
    const totalNanoton = slice.reduce((acc, t) => acc + BigInt(t.amountNanoton), 0n);
    const batchId =
      options.batchId ||
      `ton-batch-${Date.now()}-${Math.floor(i / HIGHLOAD_MAX_TRANSFERS) + 1}`;
    const payloadHash = createHash('sha256')
      .update(JSON.stringify({ batchId, transfers: slice }))
      .digest('hex');

    chunks.push({
      batchId,
      walletType: 'highload-v3',
      network: options.network || 'testnet',
      transferCount: slice.length,
      totalNanoton: totalNanoton.toString(),
      totalTon: formatNanoton(totalNanoton),
      payloadHash,
      transfers: slice,
    });
  }

  return chunks;
}

export async function dispatchBatch(batch, options = {}) {
  const mode = options.mode || 'dry-run';
  if (mode === 'dry-run') {
    return {
      status: 'simulated',
      mode,
      batchId: batch.batchId,
      simulatedTxHash: batch.payloadHash,
      explorerUrl: `https://testnet.tonviewer.com/transaction/${batch.payloadHash}`,
      transferCount: batch.transferCount,
      totalTon: batch.totalTon,
    };
  }

  const endpoint =
    options.rpcUrl || process.env.TON_RPC_URL || 'https://testnet.toncenter.com/api/v2/jsonRPC';
  const apiKey = options.apiKey || process.env.TON_API_KEY;
  const boc = options.signedBoc || process.env.TON_SIGNED_BOC;

  if (!boc) {
    throw new Error(
      'Testnet broadcast requires a signed BOC (TON_SIGNED_BOC) produced by your highload wallet signer.'
    );
  }

  const headers = { 'content-type': 'application/json' };
  if (apiKey) headers['X-API-Key'] = apiKey;

  const res = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      id: 1,
      jsonrpc: '2.0',
      method: 'sendBocReturnHash',
      params: { boc },
    }),
  });

  if (!res.ok) {
    throw new Error(`TON RPC error: HTTP ${res.status}`);
  }
  const body = await res.json();
  if (body.error) {
    throw new Error(`TON RPC rejected BOC: ${body.error.message || JSON.stringify(body.error)}`);
  }

  return {
    status: 'broadcast',
    mode,
    batchId: batch.batchId,
    txHash: body.result?.hash || batch.payloadHash,
    transferCount: batch.transferCount,
    totalTon: batch.totalTon,
  };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const args = process.argv.slice(2);
  const inputIdx = args.indexOf('--input');
  const outIdx = args.indexOf('--out');
  const modeIdx = args.indexOf('--mode');

  const inputPath = inputIdx !== -1 ? args[inputIdx + 1] : null;
  const outPath = outIdx !== -1 ? args[outIdx + 1] : null;
  const mode = modeIdx !== -1 ? args[modeIdx + 1] : 'dry-run';

  if (!inputPath) {
    console.error('Usage: node src/ton-relayer.js --input <settlements.json> [--out <manifest.json>] [--mode dry-run|testnet]');
    process.exit(1);
  }

  const records = JSON.parse(readFileSync(inputPath, 'utf8'));
  const batches = buildHighloadBatch(records);
  const results = [];
  for (const batch of batches) {
    const receipt = await dispatchBatch(batch, { mode });
    results.push({ batch, receipt });
  }

  const output = JSON.stringify(results, null, 2);
  if (outPath) {
    writeFileSync(outPath, output, 'utf8');
    console.log(`Wrote ${results.length} TON batch(es) to ${outPath}`);
  } else {
    console.log(output);
  }
}
