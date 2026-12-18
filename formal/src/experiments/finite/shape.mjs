// Closed-shape validation helpers shared by the finite pilot modules.
// Every reader rejects unknown fields, missing fields and non-plain objects so
// an input can never smuggle an unreviewed option past validation.

import { inputError } from '../../review/errors.mjs';

export function isPlain(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

const label = (key) => JSON.stringify(String(key).slice(0, 40));

/** Require a plain object with exactly the listed own keys. */
export function requireClosed(value, keys, path) {
  if (!isPlain(value)) throw inputError('INVALID_SHAPE', 'Expected a plain object', { path });
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) throw inputError('UNKNOWN_FIELD', `Unknown field ${label(key)}`, { path: `${path}.${String(key).slice(0, 40)}` });
  }
  for (const key of keys) {
    if (!Object.hasOwn(value, key)) throw inputError('MISSING_FIELD', `Missing field ${label(key)}`, { path: `${path}.${key}` });
  }
}

export function requireArray(value, path, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (!Array.isArray(value)) throw inputError('INVALID_ARRAY', 'Expected an array', { path });
  if (value.length < min || value.length > max) {
    throw inputError('ARRAY_LENGTH', `Expected between ${min} and ${max} entries`, { path });
  }
}

export function requireSafeInt(value, path, lo, hi) {
  if (!Number.isSafeInteger(value) || value < lo || value > hi || Object.is(value, -0)) {
    throw inputError('OUT_OF_RANGE', `Expected an integer in ${lo}..${hi}`, { path });
  }
  return value;
}

export function requireEnum(value, options, path, code = 'UNSUPPORTED_VALUE') {
  if (typeof value !== 'string' || !options.includes(value)) {
    throw inputError(code, `Expected one of ${options.join(', ')}`, { path });
  }
  return value;
}

export function sameList(a, b) {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}
