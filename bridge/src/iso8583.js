// ISO 8583:1987 ASCII wire codec with 16-hex-char primary bitmap.

const FIELD_SPECS = {
  2: { type: 'llvar', max: 19 },
  3: { type: 'fixed', len: 6 },
  4: { type: 'fixed', len: 12 },
  11: { type: 'fixed', len: 6 },
  12: { type: 'fixed', len: 6 },
  13: { type: 'fixed', len: 4 },
  18: { type: 'fixed', len: 4 },
  37: { type: 'fixed', len: 12 },
  39: { type: 'fixed', len: 2 },
  41: { type: 'fixed', len: 8 },
  42: { type: 'fixed', len: 15 },
  48: { type: 'lllvar', max: 999 },
  49: { type: 'fixed', len: 3 },
};

export function encodeIso8583(mti, fields) {
  if (!/^\d{4}$/.test(mti)) {
    throw new Error(`Invalid MTI: ${mti}`);
  }

  let bitmap = 0n;
  const bodyParts = [];
  const sortedIds = Object.keys(fields)
    .map(Number)
    .filter((id) => fields[id] !== undefined && fields[id] !== null)
    .sort((a, b) => a - b);

  for (const id of sortedIds) {
    const spec = FIELD_SPECS[id];
    if (!spec) {
      throw new Error(`Unsupported ISO 8583 field: DE${id}`);
    }
    bitmap |= 1n << BigInt(64 - id);
    const val = String(fields[id]);

    if (spec.type === 'fixed') {
      if (val.length > spec.len) {
        throw new Error(`DE${id} exceeds fixed length ${spec.len}`);
      }
      const padded =
        id === 4 || id === 11 || id === 12 || id === 13 || id === 18 || id === 49
          ? val.padStart(spec.len, '0')
          : val.padEnd(spec.len, ' ');
      bodyParts.push(padded);
    } else if (spec.type === 'llvar') {
      if (val.length > spec.max) {
        throw new Error(`DE${id} exceeds max length ${spec.max}`);
      }
      bodyParts.push(String(val.length).padStart(2, '0') + val);
    } else if (spec.type === 'lllvar') {
      if (val.length > spec.max) {
        throw new Error(`DE${id} exceeds max length ${spec.max}`);
      }
      bodyParts.push(String(val.length).padStart(3, '0') + val);
    }
  }

  const bitmapHex = bitmap.toString(16).toUpperCase().padStart(16, '0');
  return mti + bitmapHex + bodyParts.join('');
}

export function decodeIso8583(raw) {
  if (typeof raw !== 'string' || raw.length < 20) {
    throw new Error('ISO 8583 message too short');
  }

  const mti = raw.slice(0, 4);
  if (!/^\d{4}$/.test(mti)) {
    throw new Error(`Invalid MTI: ${mti}`);
  }

  const bitmapHex = raw.slice(4, 20);
  if (!/^[0-9A-Fa-f]{16}$/.test(bitmapHex)) {
    throw new Error(`Invalid bitmap: ${bitmapHex}`);
  }

  const bitmap = BigInt('0x' + bitmapHex);
  const fields = {};
  let offset = 20;

  for (let id = 2; id <= 64; id++) {
    const present = (bitmap & (1n << BigInt(64 - id))) !== 0n;
    if (!present) continue;

    const spec = FIELD_SPECS[id];
    if (!spec) {
      throw new Error(`Unsupported field in bitmap: DE${id}`);
    }

    if (spec.type === 'fixed') {
      if (offset + spec.len > raw.length) {
        throw new Error(`Truncated DE${id}`);
      }
      fields[id] = raw.slice(offset, offset + spec.len).trimEnd();
      offset += spec.len;
    } else if (spec.type === 'llvar') {
      const len = Number(raw.slice(offset, offset + 2));
      offset += 2;
      if (Number.isNaN(len) || offset + len > raw.length) {
        throw new Error(`Truncated LLVAR DE${id}`);
      }
      fields[id] = raw.slice(offset, offset + len);
      offset += len;
    } else if (spec.type === 'lllvar') {
      const len = Number(raw.slice(offset, offset + 3));
      offset += 3;
      if (Number.isNaN(len) || offset + len > raw.length) {
        throw new Error(`Truncated LLLVAR DE${id}`);
      }
      fields[id] = raw.slice(offset, offset + len);
      offset += len;
    }
  }

  return { mti, bitmapHex, fields };
}

// 2-byte big-endian length header used by standard ISO 8583 TCP links.
export function frameMessage(payload) {
  const body = Buffer.from(payload, 'ascii');
  const header = Buffer.alloc(2);
  header.writeUInt16BE(body.length, 0);
  return Buffer.concat([header, body]);
}
