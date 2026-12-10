import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const DEFAULT_COBOL_BIN = resolve(import.meta.dirname, '../../cobol/bin/iso-switch');

const FEES = {
  interchangeBps: 180n,
  schemeBps: 15n,
  acquirerBps: 25n,
  fixedFeeCents: 10n,
  maxSingleTxCents: 500000n,
  tonUsdRateCents: 500n,
};

const BLOCKED_MCCS = new Set(['7995', '6211']);

export function luhnCheck(pan) {
  const clean = String(pan || '').trim();
  if (!/^\d{13,19}$/.test(clean)) return false;

  let sum = 0;
  let shouldDouble = false;
  for (let i = clean.length - 1; i >= 0; i--) {
    let digit = Number(clean[i]);
    if (shouldDouble) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

export function maskPan(pan) {
  const clean = String(pan || '').trim();
  if (clean.length < 10) return 'INVALID-PAN';
  return clean.slice(0, 6) + '*'.repeat(clean.length - 10) + clean.slice(-4);
}

// Half-up division to match COBOL COMPUTE ... ROUNDED.
function divRoundHalfUp(numerator, denominator) {
  return (numerator + denominator / 2n) / denominator;
}

// Fixed-width layout matching cobol/copybooks/ISO8583-MSG.cpy.
export function serializeCobolRequest(tx) {
  return (
    String(tx.mti || '0200').padEnd(4, ' ').slice(0, 4) +
    String(tx.pan || '').padEnd(19, ' ').slice(0, 19) +
    String(tx.procCode || '000000').padEnd(6, ' ').slice(0, 6) +
    String(tx.amountCents ?? 0).padStart(12, '0').slice(-12) +
    String(tx.stan || '000001').padStart(6, '0').slice(-6) +
    String(tx.localTime || '120000').padStart(6, '0').slice(-6) +
    String(tx.localDate || '1209').padStart(4, '0').slice(-4) +
    String(tx.mcc || '5411').padStart(4, '0').slice(-4) +
    String(tx.rrn || '000000000001').padEnd(12, ' ').slice(0, 12) +
    String(tx.terminalId || 'TERM0001').padEnd(8, ' ').slice(0, 8) +
    String(tx.merchantId || 'MERCHANT0000001').padEnd(15, ' ').slice(0, 15) +
    String(tx.currency || '840').padStart(3, '0').slice(-3) +
    String(tx.tonAddress || '').padEnd(48, ' ').slice(0, 48)
  );
}

// Fixed-width layout matching cobol/copybooks/SETTLEMENT-REC.cpy.
export function parseCobolSettlement(line) {
  return {
    mti: line.slice(0, 4).trim(),
    respCode: line.slice(4, 6).trim(),
    stan: line.slice(6, 12).trim(),
    rrn: line.slice(12, 24).trim(),
    merchantId: line.slice(24, 39).trim(),
    maskedPan: line.slice(39, 58).trim(),
    grossCents: Number(line.slice(58, 70)),
    interchangeCents: Number(line.slice(70, 79)),
    schemeCents: Number(line.slice(79, 88)),
    acquirerCents: Number(line.slice(88, 97)),
    netCents: Number(line.slice(97, 109)),
    netNanoton: BigInt(line.slice(109, 127)).toString(),
    currency: line.slice(127, 130).trim(),
    tonAddress: line.slice(130, 178).trim(),
  };
}

function runReferenceEngine(tx) {
  const mti = tx.mti === '0100' ? '0110' : '0210';
  const gross = BigInt(tx.amountCents ?? 0);
  const base = {
    mti,
    respCode: '00',
    stan: String(tx.stan || '000001').padStart(6, '0'),
    rrn: String(tx.rrn || '000000000001').trim(),
    merchantId: String(tx.merchantId || 'MERCHANT0000001').trim(),
    maskedPan: maskPan(tx.pan),
    grossCents: Number(gross),
    interchangeCents: 0,
    schemeCents: 0,
    acquirerCents: 0,
    netCents: 0,
    netNanoton: '0',
    currency: String(tx.currency || '840').padStart(3, '0'),
    tonAddress: String(tx.tonAddress || '').trim(),
  };

  if (!luhnCheck(tx.pan)) return { ...base, respCode: '14' };
  if (BLOCKED_MCCS.has(String(tx.mcc || '').padStart(4, '0'))) {
    return { ...base, respCode: '57' };
  }
  if (gross === 0n) return { ...base, respCode: '13' };
  if (gross > FEES.maxSingleTxCents) return { ...base, respCode: '51' };

  const interchange = divRoundHalfUp(gross * FEES.interchangeBps, 10000n);
  const scheme = divRoundHalfUp(gross * FEES.schemeBps, 10000n);
  const acquirer = divRoundHalfUp(gross * FEES.acquirerBps, 10000n) + FEES.fixedFeeCents;
  const net = gross - (interchange + scheme + acquirer);

  if (net <= 0n) return { ...base, respCode: '05' };

  const nanoton = (net * 1000000000n) / FEES.tonUsdRateCents;
  return {
    ...base,
    respCode: '00',
    interchangeCents: Number(interchange),
    schemeCents: Number(scheme),
    acquirerCents: Number(acquirer),
    netCents: Number(net),
    netNanoton: nanoton.toString(),
  };
}

export function processBatch(transactions, options = {}) {
  const cobolBin = options.cobolBin || process.env.COBOL_SWITCH_BIN || DEFAULT_COBOL_BIN;
  const forceJs = options.engine === 'js' || process.env.SWITCH_ENGINE === 'js';

  if (!forceJs && existsSync(cobolBin)) {
    const dir = mkdtempSync(join(tmpdir(), 'iso-switch-'));
    const inFile = join(dir, 'requests.dat');
    const outFile = join(dir, 'settled.dat');
    try {
      const lines = transactions.map(serializeCobolRequest).join('\n') + '\n';
      writeFileSync(inFile, lines, 'ascii');
      execFileSync(cobolBin, [inFile, outFile], { stdio: 'pipe' });
      const rawOut = readFileSync(outFile, 'ascii').split(/\r?\n/).filter(Boolean);
      return {
        engine: 'gnucobol',
        records: rawOut.map(parseCobolSettlement),
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  return {
    engine: 'js-reference',
    records: transactions.map(runReferenceEngine),
  };
}
