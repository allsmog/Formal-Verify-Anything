// Strict JSON reading and RFC 8785 canonical encoding for review objects.
// The parser rejects duplicate keys before object construction, invalid UTF-8,
// lone surrogates, non-integer or unsafe numbers and excessive nesting.

import { createHash } from 'node:crypto';
import { inputError } from './errors.mjs';

export const MAX_JSON_DEPTH = 64;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
export const SHA_PATTERN = /^[0-9a-f]{64}$/;
const NUMBER = /-?(?:0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?/y;

export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Decode bytes as strict UTF-8. A byte order mark is rejected. */
export function decodeUtf8(bytes, path = '$') {
  if (typeof bytes === 'string') return bytes;
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw inputError('INVALID_UTF8', 'Input is not valid UTF-8', { path }); }
  if (text.charCodeAt(0) === 0xfeff) throw inputError('INVALID_JSON', 'A byte order mark is not allowed', { path });
  return text;
}

/**
 * Parse JSON strictly.
 * @param {string|Uint8Array} input
 * @param {{maxDepth?: number, path?: string}} [options]
 */
export function parseStrictJson(input, options = {}) {
  const maxDepth = options.maxDepth ?? MAX_JSON_DEPTH;
  const origin = options.path ?? '$';
  const text = decodeUtf8(input, origin);
  let i = 0;
  const fail = (message) => { throw inputError('INVALID_JSON', `${message} at offset ${i}`, { path: origin }); };
  const ws = () => { while (i < text.length && ' \t\n\r'.includes(text[i])) i++; };
  const parseString = () => {
    if (text[i] !== '"') fail('Expected string');
    i++;
    let out = '';
    for (;;) {
      if (i >= text.length) fail('Unterminated string');
      const ch = text[i];
      const code = ch.charCodeAt(0);
      if (ch === '"') { i++; break; }
      if (code < 0x20) fail('Unescaped control character in string');
      if (ch !== '\\') { out += ch; i++; continue; }
      const esc = text[i + 1];
      const simple = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' }[esc];
      if (simple !== undefined) { out += simple; i += 2; continue; }
      if (esc !== 'u' || !/^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))) fail('Invalid escape');
      out += String.fromCharCode(parseInt(text.slice(i + 2, i + 6), 16));
      i += 6;
    }
    if (LONE_SURROGATE.test(out)) fail('Lone surrogate in string');
    return out;
  };
  const parseNumber = () => {
    NUMBER.lastIndex = i;
    const match = NUMBER.exec(text);
    if (!match) fail('Invalid number');
    if (match[1] || match[2]) fail('Only integers are allowed; use a typed decimal string');
    const value = Number(match[0]);
    if (!Number.isSafeInteger(value)) fail('Integer outside the safe range');
    if (Object.is(value, -0)) fail('Negative zero is not allowed');
    i += match[0].length;
    return value;
  };
  const parseValue = (depth) => {
    if (depth > maxDepth) fail(`Nesting deeper than ${maxDepth}`);
    ws();
    const ch = text[i];
    if (ch === '{') {
      i++;
      const keys = new Set();
      const object = {};
      ws();
      if (text[i] === '}') { i++; return object; }
      for (;;) {
        ws();
        const key = parseString();
        if (key === '__proto__') fail('Reserved key __proto__');
        if (keys.has(key)) fail(`Duplicate key ${JSON.stringify(key).slice(0, 80)}`);
        keys.add(key);
        ws();
        if (text[i] !== ':') fail('Expected colon');
        i++;
        object[key] = parseValue(depth + 1);
        ws();
        if (text[i] === ',') { i++; continue; }
        if (text[i] === '}') { i++; return object; }
        fail('Expected comma or closing brace');
      }
    }
    if (ch === '[') {
      i++;
      const array = [];
      ws();
      if (text[i] === ']') { i++; return array; }
      for (;;) {
        array.push(parseValue(depth + 1));
        ws();
        if (text[i] === ',') { i++; continue; }
        if (text[i] === ']') { i++; return array; }
        fail('Expected comma or closing bracket');
      }
    }
    if (ch === '"') return parseString();
    if (ch === '-' || (ch >= '0' && ch <= '9')) return parseNumber();
    for (const [word, value] of [['true', true], ['false', false], ['null', null]]) {
      if (text.startsWith(word, i)) { i += word.length; return value; }
    }
    return fail('Unexpected token');
  };
  const value = parseValue(1);
  ws();
  if (i !== text.length) fail('Trailing content');
  return value;
}

/** RFC 8785 canonical JSON for the restricted value domain used by review objects. */
export function canonicalize(value, path = '$') {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw inputError('NONCANONICAL_NUMBER', 'Only safe integers can be canonicalized', { path });
    return Object.is(value, -0) ? '0' : String(value);
  }
  if (typeof value === 'string') {
    if (LONE_SURROGATE.test(value)) throw inputError('INVALID_STRING', 'Lone surrogate in string', { path });
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((item, index) => canonicalize(item, `${path}[${index}]`)).join(',')}]`;
  if (typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) throw inputError('INVALID_OBJECT', 'Only plain objects can be canonicalized', { path });
    const keys = Object.keys(value).sort();
    return `{${keys.map(key => {
      if (value[key] === undefined) throw inputError('INVALID_OBJECT', `Undefined value at ${key}`, { path });
      return `${JSON.stringify(key)}:${canonicalize(value[key], `${path}.${key}`)}`;
    }).join(',')}}`;
  }
  throw inputError('INVALID_OBJECT', `Unsupported value type ${typeof value}`, { path });
}

export function canonicalBytes(value) {
  return Buffer.from(canonicalize(value), 'utf8');
}

/** SHA-256 over the canonical UTF-8 encoding, including the version tag. */
export function digestObject(value) {
  return sha256Hex(canonicalBytes(value));
}

/** Sort strings by their UTF-8 bytes and reject duplicates, for explicitly unordered sets. */
export function canonicalSet(values, path = '$') {
  const seen = new Set();
  for (const value of values) {
    if (seen.has(value)) throw inputError('DUPLICATE_SET_MEMBER', 'Duplicate member in an unordered set', { path });
    seen.add(value);
  }
  return [...values].sort((a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')));
}

export function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}
