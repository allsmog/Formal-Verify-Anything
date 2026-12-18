// Strict, bounded JSON decoding for untrusted Anneal material.
// Pure functions only: no I/O, no subprocesses, no dynamic code.

import { createHash } from 'node:crypto';

export const LIMITS = Object.freeze({
  receiptBytes: 4 * 1024 * 1024,
  jsonDepth: 64,
  objectBytes: 256 * 1024 * 1024,
  totalBytes: 1024 * 1024 * 1024,
  objects: 10_000,
  pathLength: 1024,
  frameBytes: 1024 * 1024,
});

export class StrictJsonError extends Error {
  constructor(message, offset) {
    super(message);
    this.name = 'StrictJsonError';
    this.offset = offset;
  }
}

export const sha256Hex = (bytes) => createHash('sha256').update(bytes).digest('hex');

export const SHA256_RE = /^[0-9a-f]{64}$/;

// A digest made of one repeated character is a placeholder, never evidence.
export function isPlaceholderDigest(value) {
  return typeof value === 'string' && SHA256_RE.test(value) && /^(.)\1{63}$/.test(value);
}

const ESCAPES = Object.freeze({ '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' });
const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

// Decode UTF-8 strictly. Rejects malformed sequences and a byte order mark.
export function decodeUtf8Strict(bytes) {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    throw new StrictJsonError('byte order mark is not permitted', 0);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new StrictJsonError('malformed UTF-8', 0);
  }
}

// RFC 8259 parser that rejects duplicate keys, excess nesting and trailing data.
// Keys such as "__proto__" become ordinary own properties.
export function parseStrictJson(text, { maxDepth = LIMITS.jsonDepth } = {}) {
  if (typeof text !== 'string') throw new StrictJsonError('input must be a string', 0);
  let i = 0;
  const n = text.length;
  const fail = (message) => { throw new StrictJsonError(`${message} at offset ${i}`, i); };
  const ws = () => {
    while (i < n) {
      const c = text.charCodeAt(i);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) i += 1;
      else break;
    }
  };

  function string() {
    i += 1;
    let out = '';
    let start = i;
    for (;;) {
      if (i >= n) fail('unterminated string');
      const c = text.charCodeAt(i);
      if (c === 0x22) {
        out += text.slice(start, i);
        i += 1;
        return out;
      }
      if (c < 0x20) fail('unescaped control character in string');
      if (c === 0x5c) {
        out += text.slice(start, i);
        const e = text[i + 1];
        if (e !== undefined && Object.hasOwn(ESCAPES, e)) {
          out += ESCAPES[e];
          i += 2;
        } else if (e === 'u') {
          const hex = text.slice(i + 2, i + 6);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail('invalid unicode escape');
          out += String.fromCharCode(Number.parseInt(hex, 16));
          i += 6;
        } else {
          fail('invalid escape');
        }
        start = i;
        continue;
      }
      i += 1;
    }
  }

  function object(depth) {
    if (depth > maxDepth) fail('nesting exceeds limit');
    i += 1;
    const out = {};
    const seen = new Set();
    ws();
    if (text[i] === '}') { i += 1; return out; }
    for (;;) {
      ws();
      if (text[i] !== '"') fail('expected string key');
      const key = string();
      if (seen.has(key)) fail(`duplicate key ${JSON.stringify(key)}`);
      seen.add(key);
      ws();
      if (text[i] !== ':') fail('expected colon');
      i += 1;
      Object.defineProperty(out, key, { value: value(depth), enumerable: true, writable: true, configurable: true });
      ws();
      if (text[i] === ',') { i += 1; continue; }
      if (text[i] === '}') { i += 1; return out; }
      fail('expected comma or closing brace');
    }
  }

  function array(depth) {
    if (depth > maxDepth) fail('nesting exceeds limit');
    i += 1;
    const out = [];
    ws();
    if (text[i] === ']') { i += 1; return out; }
    for (;;) {
      out.push(value(depth));
      ws();
      if (text[i] === ',') { i += 1; continue; }
      if (text[i] === ']') { i += 1; return out; }
      fail('expected comma or closing bracket');
    }
  }

  function value(depth) {
    ws();
    if (i >= n) fail('unexpected end of input');
    const c = text[i];
    if (c === '{') return object(depth + 1);
    if (c === '[') return array(depth + 1);
    if (c === '"') return string();
    if (text.startsWith('true', i)) { i += 4; return true; }
    if (text.startsWith('false', i)) { i += 5; return false; }
    if (text.startsWith('null', i)) { i += 4; return null; }
    NUMBER.lastIndex = i;
    const m = NUMBER.exec(text);
    if (!m || m[0].length === 0) fail('unexpected token');
    i += m[0].length;
    const v = Number(m[0]);
    if (!Number.isFinite(v)) fail('number out of range');
    return v;
  }

  const result = value(0);
  ws();
  if (i !== n) fail('trailing content');
  return result;
}

// Render untrusted text inertly: escape control characters (including ANSI ESC),
// bidi overrides and Markdown/HTML metacharacters, and bound the length.
export function safeText(value, max = 512) {
  const s = typeof value === 'string' ? value : JSON.stringify(value) ?? String(value);
  let out = '';
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f) || (cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2066 && cp <= 0x2069)) {
      out += `\\u{${cp.toString(16)}}`;
    } else if (ch === '<' || ch === '>' || ch === '`') {
      out += `\\u{${cp.toString(16)}}`;
    } else {
      out += ch;
    }
    if (out.length >= max) return `${out.slice(0, max)}...[truncated]`;
  }
  return out;
}

// Validate a relative artifact path without touching the filesystem.
export function checkRelativePath(p) {
  if (typeof p !== 'string' || p.length === 0) return 'path must be a non-empty string';
  if (p.length > LIMITS.pathLength) return 'path exceeds length limit';
  if (p.includes('\0')) return 'path contains NUL';
  if (p.includes('\\')) return 'path contains backslash';
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p)) return 'path is absolute';
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.' || seg === '..') return 'path has empty, dot or parent segment';
    if (/[\u0000-\u001f\u007f]/.test(seg)) return 'path has control characters';
  }
  return null;
}
