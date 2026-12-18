// Fixed-width scalar types for the fva.kani.arith/1 fragment.
// Pure data and functions only: no I/O, no subprocesses, no dynamic code.
// Integer values are always BigInt. Booleans are JavaScript booleans.

export const SEMANTIC_PROFILE = 'fva.kani.arith/1';

const intEntry = (bits, signed) => {
  const modulus = 1n << BigInt(bits);
  const min = signed ? -(modulus >> 1n) : 0n;
  const max = signed ? (modulus >> 1n) - 1n : modulus - 1n;
  return Object.freeze({ kind: 'int', bits, bytes: bits / 8, signed, min, max, modulus });
};

// usize and isize are deliberately absent: their width depends on the target and
// the fragment refuses target-dependent arithmetic.
export const SCALAR_TYPES = Object.freeze({
  u8: intEntry(8, false),
  u16: intEntry(16, false),
  u32: intEntry(32, false),
  u64: intEntry(64, false),
  u128: intEntry(128, false),
  i8: intEntry(8, true),
  i16: intEntry(16, true),
  i32: intEntry(32, true),
  i64: intEntry(64, true),
  i128: intEntry(128, true),
  bool: Object.freeze({ kind: 'bool', bits: 8, bytes: 1, signed: false }),
});

export const isScalarType = (t) => typeof t === 'string' && Object.hasOwn(SCALAR_TYPES, t);
export const isIntType = (t) => isScalarType(t) && SCALAR_TYPES[t].kind === 'int';
export const typeInfo = (t) => (isScalarType(t) ? SCALAR_TYPES[t] : null);

export function inRange(type, value) {
  const info = typeInfo(type);
  if (!info) return false;
  if (info.kind === 'bool') return typeof value === 'boolean';
  return typeof value === 'bigint' && value >= info.min && value <= info.max;
}

const DECIMAL = /^-?(?:0|[1-9][0-9]{0,39})$/;

/** Parse a typed decimal literal. Returns null when malformed or out of range. */
export function parseTypedLiteral(type, text) {
  const info = typeInfo(type);
  if (!info || typeof text !== 'string') return null;
  if (info.kind === 'bool') return text === 'true' ? true : text === 'false' ? false : null;
  if (!DECIMAL.test(text) || text === '-0') return null;
  const v = BigInt(text);
  return v >= info.min && v <= info.max ? v : null;
}

/** Decimal rendering used in every JSON observation. */
export const renderValue = (v) => (typeof v === 'bigint' ? v.toString(10) : String(v));

/**
 * Decode little-endian bytes as the declared type. The byte count must equal the
 * declared width exactly: a short or long vector is a different type, not a value.
 */
export function fromLeBytes(type, bytes) {
  const info = typeInfo(type);
  if (!info) return { ok: false, reason: 'unsupported-type' };
  if (!Array.isArray(bytes) || bytes.length !== info.bytes) return { ok: false, reason: 'width-mismatch' };
  if (!bytes.every((b) => Number.isInteger(b) && b >= 0 && b <= 255)) return { ok: false, reason: 'invalid-byte' };
  if (info.kind === 'bool') {
    if (bytes[0] > 1) return { ok: false, reason: 'invalid-bool' };
    return { ok: true, value: bytes[0] === 1 };
  }
  let raw = 0n;
  for (let i = bytes.length - 1; i >= 0; i -= 1) raw = (raw << 8n) | BigInt(bytes[i]);
  const value = info.signed && raw > info.max ? raw - info.modulus : raw;
  return { ok: true, value };
}

export function toLeBytes(type, value) {
  const info = typeInfo(type);
  if (!info || !inRange(type, value)) throw new RangeError(`value out of range for ${type}`);
  if (info.kind === 'bool') return [value ? 1 : 0];
  let raw = value < 0n ? value + info.modulus : value;
  const out = [];
  for (let i = 0; i < info.bytes; i += 1) {
    out.push(Number(raw & 0xffn));
    raw >>= 8n;
  }
  return out;
}

// Rust panic messages for the operations the fragment admits. Keys are the
// failure kinds used by the decoder, replay and oracle.
export const PANIC_MESSAGES = Object.freeze({
  'add-overflow': 'attempt to add with overflow',
  'sub-overflow': 'attempt to subtract with overflow',
  'mul-overflow': 'attempt to multiply with overflow',
  'div-zero': 'attempt to divide by zero',
  'div-overflow': 'attempt to divide with overflow',
  'rem-zero': 'attempt to calculate the remainder with a divisor of zero',
  'rem-overflow': 'attempt to calculate the remainder with overflow',
});

export function panicKindForMessage(message) {
  for (const [kind, text] of Object.entries(PANIC_MESSAGES)) if (message === text) return kind;
  return null;
}
