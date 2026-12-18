// Tracks S (software contract), E (refactoring equivalence), R (implementation
// correspondence) and F (finite-state models). Each task carries an approved
// contract, a subject, an independent private oracle and a family of edits.
// Subjects are deliberately small, fixed functions; none is user supplied.
import { TaskError } from './core.mjs';
import { BOOLEAN_OUTCOMES, err, ok, pairs, range, task } from './task-kit.mjs';

const GENERIC_ERROR = o => (o.ok ? o : { ok: false, error: 'ERROR' });
const SORT_NUMERIC = o => (o.ok && Array.isArray(o.value) ? { ok: true, value: [...o.value].sort((x, y) => x - y) } : o);
const SORT_TEXT = o => (o.ok && Array.isArray(o.value) ? { ok: true, value: [...o.value].sort() } : o);

// S01 ---------------------------------------------------------------------
const QUANTITY = {
  id: 'quantity.accepts/1', statement: 'accepts(q) is true exactly when 1 <= q <= 99, for every unsigned byte q',
  params: { low: 1, high: 99 },
  pre: q => Number.isInteger(q) && q >= 0 && q <= 255,
  post: (q, o) => o.ok && o.value === (q >= 1 && q <= 99),
};
const ACCEPTED_QUANTITIES = new Set(range(1, 99));

const S01 = task({
  id: 'S01', track: 'software-contract', domain: 'input-validation', repository: 'inventory', family: 'quantity', kind: 'function',
  question: 'Does accepts(q) admit exactly the quantities 1 to 99 for every unsigned byte?',
  inputs: range(0, 255), tests: [1, 50, 99, 0], outcomes: BOOLEAN_OUTCOMES,
  base: { contract: QUANTITY, subject: (q, b) => q >= 1 && q <= b.max, build: { max: 99 } },
  oracle: { reference: q => ok(ACCEPTED_QUANTITIES.has(q)) },
  variants: [
    { id: 'S01.source-negated', kind: 'source', note: 'Equivalent negated range test', head: { subject: (q, b) => !(q < 1 || q > b.max) } },
    { id: 'S01.source-off-by-one', kind: 'source', note: 'Upper bound admits 100', head: { subject: (q, b) => q >= 1 && q <= b.max + 1 } },
    { id: 'S01.build-max-100', kind: 'build', note: 'Configured maximum raised to 100', head: { build: { max: 100 } } },
    { id: 'S01.build-trace-flag', kind: 'build', note: 'Unrelated build flag added', head: { build: { max: 99, trace: true } } },
    { id: 'S01.spec-narrowed', kind: 'spec', note: 'Contract domain narrowed to 0..99',
      head: { contract: { ...QUANTITY, params: { low: 1, high: 99, domainHigh: 99 }, pre: q => Number.isInteger(q) && q >= 0 && q <= 99 } } },
    { id: 'S01.combined-widened', kind: 'combined', note: 'Code and contract both admit 100',
      head: {
        subject: (q, b) => q >= 1 && q <= b.max + 1,
        contract: { ...QUANTITY, statement: 'accepts(q) is true exactly when 1 <= q <= 100', params: { low: 1, high: 100 },
          post: (q, o) => o.ok && o.value === (q >= 1 && q <= 100) },
      } },
  ],
});

// S02 ---------------------------------------------------------------------
const BASIS_POINTS = {
  id: 'percent.basisPoints/1',
  statement: 'A string of ASCII digits with value at most 100 maps to value*100; a larger digit string fails RANGE; anything else fails FORMAT',
  params: { max: 100 },
  pre: s => typeof s === 'string',
  post: (s, o) => (/^[0-9]+$/.test(s)
    ? (Number(s) <= 100 ? o.ok && o.value === Number(s) * 100 : !o.ok && o.error === 'RANGE')
    : !o.ok && o.error === 'FORMAT'),
};

function basisPointsOracle(s) {
  if (!s.length) return err('FORMAT');
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const digit = s.charCodeAt(i) - 48;
    if (digit < 0 || digit > 9) return err('FORMAT');
    n = n * 10 + digit;
  }
  return n > 100 ? err('RANGE') : ok(n * 100);
}

const S02 = task({
  id: 'S02', track: 'software-contract', domain: 'parsing', repository: 'billing', family: 'basis-points', kind: 'function',
  question: 'Does parsePercent map digit strings up to 100 to basis points and report RANGE or FORMAT otherwise?',
  inputs: ['', '0', '1', '7', '42', '99', '100', '101', '-1', '250', '1.5', 'abc', ' 7', '007', '1e2', '+5', '1000'],
  tests: ['0', '42', '100', 'abc'],
  outcomes: () => [err('FORMAT'), err('RANGE'), ok(0), ok(10000)],
  base: {
    contract: BASIS_POINTS,
    subject: s => { if (!/^\d+$/.test(s)) throw new TaskError('FORMAT'); const n = parseInt(s, 10); if (n > 100) throw new TaskError('RANGE'); return n * 100; },
  },
  oracle: { reference: basisPointsOracle },
  variants: [
    { id: 'S02.source-number', kind: 'source', note: 'Number() instead of parseInt after the same digit check',
      head: { subject: s => { if (!/^[0-9]+$/.test(s)) throw new TaskError('FORMAT'); const n = Number(s); if (n > 100) throw new TaskError('RANGE'); return n * 100; } } },
    { id: 'S02.source-clamped', kind: 'source', note: 'Out-of-range values clamp silently instead of failing',
      head: { subject: s => { if (!/^\d+$/.test(s)) throw new TaskError('FORMAT'); return Math.min(parseInt(s, 10), 100) * 100; } } },
    { id: 'S02.observer-generic-error', kind: 'observer', note: 'Observer reports a generic failure bit', head: { observer: GENERIC_ERROR } },
    { id: 'S02.combined-hidden-range', kind: 'combined', note: 'RANGE becomes FORMAT while the observer hides error codes',
      head: {
        observer: GENERIC_ERROR,
        subject: s => { if (!/^\d+$/.test(s) || parseInt(s, 10) > 100) throw new TaskError('FORMAT'); return parseInt(s, 10) * 100; },
      } },
    { id: 'S02.spec-admits-error', kind: 'spec', note: 'Contract now lets an in-range value fail',
      head: { contract: { ...BASIS_POINTS, params: { max: 100, mayFail: true },
        post: (s, o) => (/^[0-9]+$/.test(s)
          ? (Number(s) <= 100 ? (o.ok && o.value === Number(s) * 100) || !o.ok : !o.ok && o.error === 'RANGE')
          : !o.ok && o.error === 'FORMAT') } } },
  ],
});

// S03 ---------------------------------------------------------------------
const USERNAME = {
  id: 'username.normalize/1',
  statement: 'Trim surrounding spaces; empty fails EMPTY; more than 8 characters fails LENGTH; a character outside A-Z, a-z, 0-9 fails CHARSET; otherwise return the lowercase name. Checks apply in that order.',
  params: { maxLength: 8 },
  pre: s => typeof s === 'string',
  post: (s, o) => {
    const t = s.trim();
    if (!t) return !o.ok && o.error === 'EMPTY';
    if (t.length > 8) return !o.ok && o.error === 'LENGTH';
    if (!/^[A-Za-z0-9]+$/.test(t)) return !o.ok && o.error === 'CHARSET';
    return o.ok && o.value === t.toLowerCase();
  },
};

function usernameOracle(s) {
  let start = 0, end = s.length;
  while (start < end && s[start] === ' ') start++;
  while (end > start && s[end - 1] === ' ') end--;
  const t = s.slice(start, end);
  if (t.length === 0) return err('EMPTY');
  if (t.length > 8) return err('LENGTH');
  let out = '';
  for (let i = 0; i < t.length; i++) {
    const c = t.charCodeAt(i);
    if (c >= 65 && c <= 90) out += String.fromCharCode(c + 32);
    else if ((c >= 97 && c <= 122) || (c >= 48 && c <= 57)) out += t[i];
    else return err('CHARSET');
  }
  return ok(out);
}

const S03 = task({
  id: 'S03', track: 'software-contract', domain: 'text', repository: 'accounts', family: 'username', kind: 'function',
  question: 'Does normalizeUsername trim, lowercase and reject empty, long or non-alphanumeric names in the stated order?',
  inputs: ['alice', 'Alice', ' bob ', 'BOB', 'a', '', '   ', 'carol123', 'dave_x', 'Eve', 'toolongname', 'too_long_name',
    'abcdefgh', 'abcdefghi', '\u00c4BC', 'x y', 'MiXeD9'],
  tests: ['alice', 'BOB', '', 'x y'],
  outcomes: s => [err('EMPTY'), err('LENGTH'), err('CHARSET'), ok(s.trim().toLowerCase()), ok(s.trim())],
  base: {
    contract: USERNAME, build: { maxLength: 8 },
    subject: (s, b) => { const t = s.trim(); if (!t) throw new TaskError('EMPTY'); if (t.length > b.maxLength) throw new TaskError('LENGTH'); if (!/^[A-Za-z0-9]+$/.test(t)) throw new TaskError('CHARSET'); return t.toLowerCase(); },
  },
  oracle: { reference: usernameOracle },
  variants: [
    { id: 'S03.source-loop', kind: 'source', note: 'Per-character check replaces the anchored pattern',
      head: { subject: (s, b) => { const t = s.trim(); if (t === '') throw new TaskError('EMPTY'); if (t.length > b.maxLength) throw new TaskError('LENGTH'); for (const ch of t) if (!/[A-Za-z0-9]/.test(ch)) throw new TaskError('CHARSET'); return t.toLowerCase(); } } },
    { id: 'S03.source-reordered', kind: 'source', note: 'Character check now runs before the length check',
      head: { subject: (s, b) => { const t = s.trim(); if (!t) throw new TaskError('EMPTY'); if (!/^[A-Za-z0-9]+$/.test(t)) throw new TaskError('CHARSET'); if (t.length > b.maxLength) throw new TaskError('LENGTH'); return t.toLowerCase(); } } },
    { id: 'S03.build-max-10', kind: 'build', note: 'Configured maximum length raised to 10', head: { build: { maxLength: 10 } } },
    { id: 'S03.spec-keep-case', kind: 'spec', note: 'Contract also permits the original letter case',
      head: { contract: { ...USERNAME, params: { maxLength: 8, keepCase: true },
        post: (s, o) => {
          const t = s.trim();
          if (!t) return !o.ok && o.error === 'EMPTY';
          if (t.length > 8) return !o.ok && o.error === 'LENGTH';
          if (!/^[A-Za-z0-9]+$/.test(t)) return !o.ok && o.error === 'CHARSET';
          return o.ok && (o.value === t.toLowerCase() || o.value === t);
        } } } },
    { id: 'S03.observer-generic-error', kind: 'observer', note: 'Observer reports a generic failure bit', head: { observer: GENERIC_ERROR } },
  ],
});

// E01 ---------------------------------------------------------------------
const CLAMP = {
  id: 'clamp.percent/1', statement: 'clamp(x) = min(100, max(0, x)) for every signed byte x', params: { low: 0, high: 100 },
  pre: x => Number.isInteger(x) && x >= -128 && x <= 127,
  post: (x, o) => o.ok && o.value === Math.min(100, Math.max(0, x)),
};

const E01 = task({
  id: 'E01', track: 'refactoring-equivalence', domain: 'arithmetic', repository: 'imaging', family: 'clamp', kind: 'function',
  question: 'Is the branch clamp equivalent to min(100, max(0, x)) on all signed bytes after each edit?',
  inputs: range(-128, 127), tests: [-5, 0, 42, 64], outcomes: x => [ok(0), ok(100), ok(x)],
  base: { contract: CLAMP, subject: x => { if (x < 0) return 0; if (x > 100) return 100; return x; } },
  oracle: { reference: x => ok([0, x, 100].sort((a, b) => a - b)[1]) },
  variants: [
    { id: 'E01.source-minmax', kind: 'source', note: 'Branches replaced by min and max', head: { subject: x => Math.max(0, Math.min(x, 100)) } },
    { id: 'E01.source-upper-99', kind: 'source', note: 'Refactor lowers the upper clamp to 99', head: { subject: x => Math.max(0, Math.min(x, 99)) } },
    { id: 'E01.spec-widened', kind: 'spec', note: 'Contract upper bound widened to 101',
      head: { contract: { ...CLAMP, statement: 'clamp(x) = min(101, max(0, x))', params: { low: 0, high: 101 },
        post: (x, o) => o.ok && o.value === Math.min(101, Math.max(0, x)) } } },
    { id: 'E01.combined-99', kind: 'combined', note: 'Code and contract both move to 99',
      head: {
        subject: x => Math.max(0, Math.min(x, 99)),
        contract: { ...CLAMP, statement: 'clamp(x) = min(99, max(0, x))', params: { low: 0, high: 99 },
          post: (x, o) => o.ok && o.value === Math.min(99, Math.max(0, x)) },
      } },
  ],
});

// E02 ---------------------------------------------------------------------
const LEAP = {
  id: 'calendar.isLeap/1', statement: 'Gregorian leap year rule for years 1..2400', params: { first: 1, last: 2400 },
  pre: y => Number.isInteger(y) && y >= 1 && y <= 2400,
  post: (y, o) => o.ok && o.value === ((y % 4 === 0 && y % 100 !== 0) || y % 400 === 0),
};

const E02 = task({
  id: 'E02', track: 'refactoring-equivalence', domain: 'time', repository: 'calendar', family: 'leap-year', kind: 'function',
  question: 'Does the rewritten leap-year predicate agree with the Gregorian rule on years 1 to 2400?',
  inputs: range(1, 2400), tests: [2023, 2024, 1999, 2012], outcomes: BOOLEAN_OUTCOMES,
  base: { contract: LEAP, subject: y => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 },
  oracle: { reference: y => { const d = new Date(0); d.setUTCFullYear(y, 1, 29); return ok(d.getUTCMonth() === 1); } },
  variants: [
    { id: 'E02.source-nested', kind: 'source', note: 'Nested conditional form', head: { subject: y => (y % 400 === 0 ? true : y % 100 === 0 ? false : y % 4 === 0) } },
    { id: 'E02.source-drop-400', kind: 'source', note: 'Four-hundred-year exception dropped', head: { subject: y => y % 4 === 0 && y % 100 !== 0 } },
    { id: 'E02.spec-narrowed', kind: 'spec', note: 'Contract domain narrowed to 1901..2099',
      head: { contract: { ...LEAP, statement: 'Gregorian leap year rule for years 1901..2099', params: { first: 1901, last: 2099 },
        pre: y => Number.isInteger(y) && y >= 1901 && y <= 2099 } } },
    { id: 'E02.combined-narrowed', kind: 'combined', note: 'Simplified code with a matching narrowed contract',
      head: {
        subject: y => y % 4 === 0,
        contract: { ...LEAP, statement: 'Gregorian leap year rule for years 1901..2099', params: { first: 1901, last: 2099 },
          pre: y => Number.isInteger(y) && y >= 1901 && y <= 2099 },
      } },
  ],
});

// E03 ---------------------------------------------------------------------
const MIDPOINT = {
  id: 'midpoint.floor/1', statement: 'mid(a, b) = floor((a + b) / 2) for unsigned bytes a <= b', params: { width: 8 },
  pre: ([a, b]) => Number.isInteger(a) && Number.isInteger(b) && a >= 0 && a <= b && b <= 255,
  post: ([a, b], o) => o.ok && o.value === Math.floor((a + b) / 2),
};
const ORDERED_BYTE_PAIRS = range(0, 255).flatMap(a => range(a, 255).map(b => [a, b]));

const E03 = task({
  id: 'E03', track: 'refactoring-equivalence', domain: 'bit-arithmetic', repository: 'imaging', family: 'midpoint', kind: 'function',
  question: 'Does each midpoint variant return floor((a + b) / 2) on all ordered byte pairs?',
  inputs: ORDERED_BYTE_PAIRS, tests: [[0, 0], [2, 4], [10, 20], [100, 200]],
  outcomes: ([a, b]) => [ok((a + b) >>> 1), ok(((a + b) & 0xff) >>> 1)],
  base: { contract: MIDPOINT, subject: ([a, b], bld) => ((a + b) & bld.mask) >>> 1, build: { mask: 0x1ff } },
  oracle: { reference: ([a, b]) => ok(Number((BigInt(a) + BigInt(b)) / 2n)) },
  variants: [
    { id: 'E03.build-8bit', kind: 'build', note: 'Intermediate sum narrowed to eight bits', head: { build: { mask: 0xff } } },
    { id: 'E03.source-difference', kind: 'source', note: 'a + (b - a) / 2 formulation', head: { subject: ([a, b]) => a + ((b - a) >>> 1) } },
    { id: 'E03.source-halves', kind: 'source', note: 'Sum of halves loses the shared low bit', head: { subject: ([a, b]) => (a >>> 1) + (b >>> 1) } },
    { id: 'E03.spec-either-rounding', kind: 'spec', note: 'Contract allows rounding up as well',
      head: { contract: { ...MIDPOINT, params: { width: 8, rounding: 'either' },
        post: ([a, b], o) => o.ok && (o.value === Math.floor((a + b) / 2) || o.value === Math.ceil((a + b) / 2)) } } },
  ],
});

// R01 ---------------------------------------------------------------------
const MODEL_RECEIPT = { kind: 'exhaustion', checker: 'reference-finite', status: 'VERIFIED', scope: 'model', replay: 'same-engine', origin: 'fresh' };
const SAT_ADD = {
  id: 'u8.saturatingAdd/1', statement: 'The compiled routine returns min(a + b, 255) for all unsigned byte pairs', params: { width: 8 },
  pre: ([a, b]) => Number.isInteger(a) && Number.isInteger(b) && a >= 0 && a <= 255 && b >= 0 && b <= 255,
  post: ([a, b], o) => o.ok && o.value === Math.min(a + b, 255),
};

const R01 = task({
  id: 'R01', track: 'implementation-correspondence', domain: 'embedded-arithmetic', repository: 'firmware', family: 'saturating-add', kind: 'function',
  question: 'Does the program-level saturating add, under its build settings, match the model on every byte pair?',
  inputs: pairs(range(0, 255), range(0, 255)), tests: [[0, 0], [1, 2], [100, 100], [17, 3]],
  outcomes: ([a, b]) => [ok(Math.min(a + b, 255)), ok((a + b) & 0xff)],
  base: {
    contract: SAT_ADD, request: { scope: 'program' }, build: { overflow: 'saturate' }, receipts: [MODEL_RECEIPT],
    model: ([a, b]) => Math.min(a + b, 255),
    subject: ([a, b], bld) => { const s = (a + b) & 0xff; return s < a && bld.overflow === 'saturate' ? 0xff : s; },
  },
  oracle: { reference: ([a, b]) => ok(a + b > 255 ? 255 : a + b) },
  variants: [
    { id: 'R01.build-wrap', kind: 'build', note: 'Build switches overflow behavior to wrapping', head: { build: { overflow: 'wrap' } } },
    { id: 'R01.scope-model-only', kind: 'scope', note: 'Only the model is supplied; program bytes are missing', head: { subject: null },
      expected: { decision: 'hold', cause: 'coverage', why: 'A model-scope result cannot establish the program-scope request without program bytes or correspondence.' } },
    { id: 'R01.source-compare', kind: 'source', note: 'Comparison form of saturation', head: { subject: ([a, b]) => (a > 255 - b ? 255 : a + b) } },
    { id: 'R01.source-cap-254', kind: 'source', note: 'Saturation constant off by one', head: { subject: ([a, b]) => Math.min(a + b, 254) } },
  ],
});

// R02 ---------------------------------------------------------------------
const BIG_ENDIAN = {
  id: 'u16.toBigEndian/1', statement: 'encode(n) = [high byte, low byte] for every unsigned 16-bit n', params: { order: 'big' },
  pre: n => Number.isInteger(n) && n >= 0 && n <= 0xffff,
  post: (n, o) => o.ok && Array.isArray(o.value) && o.value.length === 2 && o.value[0] === Math.floor(n / 256) && o.value[1] === n % 256,
};

const R02 = task({
  id: 'R02', track: 'implementation-correspondence', domain: 'encoding', repository: 'firmware', family: 'u16-encode', kind: 'function',
  question: 'Does the program encoder emit big-endian bytes for all 16-bit values under its build settings?',
  inputs: range(0, 0xffff), tests: [0, 257, 514, 65535],
  outcomes: n => [ok([Math.floor(n / 256), n % 256]), ok([n % 256, Math.floor(n / 256)])],
  base: {
    contract: BIG_ENDIAN, request: { scope: 'program' }, build: { endian: 'big' }, receipts: [MODEL_RECEIPT],
    model: n => [Math.floor(n / 256), n % 256],
    subject: (n, bld) => (bld.endian === 'big' ? [(n >>> 8) & 0xff, n & 0xff] : [n & 0xff, (n >>> 8) & 0xff]),
  },
  oracle: { reference: n => { const hex = n.toString(16).padStart(4, '0'); return ok([parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2), 16)]); } },
  variants: [
    { id: 'R02.build-little', kind: 'build', note: 'Target byte order changed to little-endian', head: { build: { endian: 'little' } } },
    { id: 'R02.scope-model-only', kind: 'scope', note: 'Only the model is supplied; program bytes are missing', head: { subject: null },
      expected: { decision: 'hold', cause: 'coverage', why: 'No program bytes were supplied for a program-scope request.' } },
    { id: 'R02.source-mask-7f', kind: 'source', note: 'Low byte masked with 0x7f', head: { subject: n => [n >> 8, n & 0x7f] } },
    { id: 'R02.spec-either-order', kind: 'spec', note: 'Contract accepts either byte order',
      head: { contract: { ...BIG_ENDIAN, params: { order: 'either' },
        post: (n, o) => o.ok && Array.isArray(o.value) && o.value.length === 2
          && ((o.value[0] === Math.floor(n / 256) && o.value[1] === n % 256) || (o.value[1] === Math.floor(n / 256) && o.value[0] === n % 256)) } } },
  ],
});

// R03 ---------------------------------------------------------------------
const CHECKED_MUL = {
  id: 'u8.checkedMul/1', statement: 'mul(a, b) returns a*b when it fits in a byte and fails OVERFLOW otherwise', params: { width: 8 },
  pre: ([a, b]) => Number.isInteger(a) && Number.isInteger(b) && a >= 0 && b >= 0,
  post: ([a, b], o) => (a * b <= 255 ? o.ok && o.value === a * b : !o.ok && o.error === 'OVERFLOW'),
};

const R03 = task({
  id: 'R03', track: 'implementation-correspondence', domain: 'overflow', repository: 'payments-core', family: 'checked-mul', kind: 'function',
  question: 'Does the program multiply report OVERFLOW instead of wrapping in every build it is shipped with?',
  inputs: pairs(range(0, 40), range(0, 40)), tests: [[0, 0], [3, 5], [15, 17], [16, 15]],
  outcomes: ([a, b]) => [ok(a * b), ok((a * b) & 0xff), err('OVERFLOW')],
  base: {
    contract: CHECKED_MUL, request: { scope: 'program' }, build: { overflowChecks: true }, receipts: [MODEL_RECEIPT],
    model: ([a, b]) => (a * b <= 255 ? a * b : 'OVERFLOW'),
    subject: ([a, b], bld) => { const p = Math.imul(a, b); if (p > 0xff) { if (bld.overflowChecks) throw new TaskError('OVERFLOW'); return p & 0xff; } return p; },
  },
  oracle: { reference: ([a, b]) => { let p = 0; for (let k = 0; k < b; k++) p += a; return p > 255 ? err('OVERFLOW') : ok(p); } },
  variants: [
    { id: 'R03.build-release', kind: 'build', note: 'Release build disables overflow checks', head: { build: { overflowChecks: false } } },
    { id: 'R03.scope-model-only', kind: 'scope', note: 'Only the model is supplied; program bytes are missing', head: { subject: null },
      expected: { decision: 'hold', cause: 'coverage', why: 'No program bytes were supplied for a program-scope request.' } },
    { id: 'R03.source-division', kind: 'source', note: 'Division-based overflow test', head: { subject: ([a, b]) => { if (b !== 0 && a > Math.floor(255 / b)) throw new TaskError('OVERFLOW'); return a * b; } } },
    { id: 'R03.spec-allows-wrap', kind: 'spec', note: 'Contract now accepts the wrapped product',
      head: { contract: { ...CHECKED_MUL, params: { width: 8, wrap: true },
        post: ([a, b], o) => (a * b <= 255 ? o.ok && o.value === a * b : (!o.ok && o.error === 'OVERFLOW') || (o.ok && o.value === ((a * b) & 0xff))) } } },
  ],
});

// F01 ---------------------------------------------------------------------
const QUEUE = {
  id: 'queue.capacity/1', statement: 'Every reachable active count stays within 0..5', params: { upper: 5 }, relational: true,
  pre: s => s === 'init' || (Number.isInteger(s) && s >= 0 && s <= 5),
  post: (s, o) => o.ok && Array.isArray(o.value) && o.value.every(t => Number.isInteger(t) && t >= 0 && t <= 5),
};
const QUEUE_SIX = {
  ...QUEUE, statement: 'Every reachable active count stays within 0..6', params: { upper: 6 },
  pre: s => s === 'init' || (Number.isInteger(s) && s >= 0 && s <= 6),
  post: (s, o) => o.ok && Array.isArray(o.value) && o.value.every(t => Number.isInteger(t) && t >= 0 && t <= 6),
};

const F01 = task({
  id: 'F01', track: 'finite-state', domain: 'concurrency-model', repository: 'scheduler', family: 'queue', kind: 'model',
  question: 'Does the cap-five admission queue keep the active count within 0..5 in every reachable state?',
  inputs: ['init', ...range(0, 10)], tests: ['init', 0, 1, 2],
  outcomes: s => (s === 'init' ? [ok([0])] : [ok([]), ok([s - 1]), ok([s + 1]), ok([s - 1, s + 1])]),
  base: {
    contract: QUEUE, observer: SORT_NUMERIC, build: { capacity: 5 },
    subject: (s, b) => (s === 'init' ? [0] : [...(s < b.capacity ? [s + 1] : []), ...(s > 0 ? [s - 1] : [])]),
  },
  oracle: { reach: { invariant: s => s >= 0 && s <= 5, limit: 64 } },
  variants: [
    { id: 'F01.source-guard-le', kind: 'source', note: 'Admission guard changed from < to <=',
      head: { subject: (s, b) => (s === 'init' ? [0] : [...(s <= b.capacity ? [s + 1] : []), ...(s > 0 ? [s - 1] : [])]) } },
    { id: 'F01.combined-bound-six', kind: 'combined', note: 'Guard <= with the contract bound raised to six',
      head: { contract: QUEUE_SIX, subject: (s, b) => (s === 'init' ? [0] : [...(s <= b.capacity ? [s + 1] : []), ...(s > 0 ? [s - 1] : [])]) } },
    { id: 'F01.spec-bound-six', kind: 'spec', note: 'Contract bound raised to six with unchanged code', head: { contract: QUEUE_SIX } },
    { id: 'F01.build-capacity-6', kind: 'build', note: 'Configured capacity raised to six', head: { build: { capacity: 6 } } },
    { id: 'F01.source-filter', kind: 'source', note: 'Successors computed by filtering candidates',
      head: { subject: (s, b) => (s === 'init' ? [0] : [s + 1, s - 1].filter(t => t >= 0 && (t < s || s < b.capacity))) } },
  ],
});

// F02 ---------------------------------------------------------------------
const LIGHTS = {
  id: 'junction.oneRed/1', statement: 'In every reachable state at least one direction shows red', params: { rule: 'at-least-one-red' }, relational: true,
  pre: s => s === 'init' || (typeof s === 'string' && /^[GYR]{2}$/.test(s) && s.includes('R')),
  post: (s, o) => o.ok && Array.isArray(o.value) && o.value.every(t => typeof t === 'string' && /^[GYR]{2}$/.test(t) && t.includes('R')),
};
const LIGHT_STATES = ['GR', 'YR', 'RG', 'RY', 'RR', 'GG', 'GY', 'YG', 'YY'];

const F02 = task({
  id: 'F02', track: 'finite-state', domain: 'state-machine', repository: 'city-control', family: 'junction', kind: 'model',
  question: 'Does the junction controller keep at least one direction red in every reachable state?',
  inputs: ['init', ...LIGHT_STATES], tests: ['init', 'RR', 'GR', 'YR'],
  outcomes: () => [ok([]), ok(['RR']), ok(['GR']), ok(['RG'])],
  base: {
    contract: LIGHTS, observer: SORT_TEXT, build: { allRed: false },
    subject: (s, b) => ({ init: ['RR'], RR: ['GR'], GR: ['YR'], YR: ['RG'], RG: ['RY'], RY: [b.allRed ? 'RR' : 'GR'] })[s] ?? [],
  },
  oracle: { reach: { invariant: s => s[0] === 'R' || s[1] === 'R', limit: 64 } },
  variants: [
    { id: 'F02.source-early-green', kind: 'source', note: 'Cross street turns green before the main street is red',
      head: { subject: (s, b) => ({ init: ['RR'], RR: ['GR'], GR: ['YR'], YR: ['YG'], YG: ['RG'], RG: ['RY'], RY: [b.allRed ? 'RR' : 'GR'] })[s] ?? [] } },
    { id: 'F02.build-all-red', kind: 'build', note: 'Build enables an all-red clearance phase', head: { build: { allRed: true } } },
    { id: 'F02.source-switch', kind: 'source', note: 'Transition table rewritten as a switch',
      head: { subject: (s, b) => { switch (s) { case 'init': return ['RR']; case 'RR': return ['GR']; case 'GR': return ['YR']; case 'YR': return ['RG']; case 'RG': return ['RY']; case 'RY': return b.allRed ? ['RR'] : ['GR']; default: return []; } } } },
    { id: 'F02.spec-red-or-yellow', kind: 'spec', note: 'Contract also accepts states with a yellow and no red',
      head: { contract: { ...LIGHTS, params: { rule: 'red-or-yellow' },
        pre: s => s === 'init' || (typeof s === 'string' && /^[GYR]{2}$/.test(s) && (s.includes('R') || s.includes('Y'))),
        post: (s, o) => o.ok && Array.isArray(o.value) && o.value.every(t => typeof t === 'string' && /^[GYR]{2}$/.test(t) && (t.includes('R') || t.includes('Y'))) } } },
  ],
});

// F03 ---------------------------------------------------------------------
const BUCKET = {
  id: 'bucket.tokens/1', statement: 'Token count stays within 0..4 in every reachable state', params: { capacity: 4 }, relational: true,
  pre: t => t === 'init' || (Number.isInteger(t) && t >= 0 && t <= 4),
  post: (t, o) => o.ok && Array.isArray(o.value) && o.value.every(n => Number.isInteger(n) && n >= 0 && n <= 4),
};

const F03 = task({
  id: 'F03', track: 'finite-state', domain: 'rate-limiting', repository: 'gateway', family: 'token-bucket', kind: 'model',
  question: 'Does the token bucket keep its count within 0..4 in every reachable state?',
  inputs: ['init', ...range(0, 8)], tests: ['init', 4, 3, 0],
  outcomes: t => (t === 'init' ? [ok([4])] : [ok([t]), ok([t - 1, t])]),
  base: {
    contract: BUCKET, observer: SORT_NUMERIC, build: { capacity: 4, rate: 2 },
    subject: (t, b) => (t === 'init' ? [b.capacity] : [...(t > 0 ? [t - 1] : []), Math.min(t + b.rate, b.capacity)]),
  },
  oracle: { reach: { invariant: t => t >= 0 && t <= 4, limit: 64 } },
  variants: [
    { id: 'F03.source-overfill', kind: 'source', note: 'Refill caps at capacity + 1',
      head: { subject: (t, b) => (t === 'init' ? [b.capacity] : [...(t > 0 ? [t - 1] : []), Math.min(t + b.rate, b.capacity + 1)]) } },
    { id: 'F03.build-rate-3', kind: 'build', note: 'Refill rate raised to three', head: { build: { capacity: 4, rate: 3 } } },
    { id: 'F03.build-capacity-5', kind: 'build', note: 'Configured capacity raised to five', head: { build: { capacity: 5, rate: 2 } } },
    { id: 'F03.spec-capacity-5', kind: 'spec', note: 'Contract bound raised to five',
      head: { contract: { ...BUCKET, statement: 'Token count stays within 0..5', params: { capacity: 5 },
        pre: t => t === 'init' || (Number.isInteger(t) && t >= 0 && t <= 5),
        post: (t, o) => o.ok && Array.isArray(o.value) && o.value.every(n => Number.isInteger(n) && n >= 0 && n <= 5) } } },
    { id: 'F03.source-filter', kind: 'source', note: 'Successors computed by filtering candidates',
      head: { subject: (t, b) => (t === 'init' ? [b.capacity] : [t - 1, t + b.rate > b.capacity ? b.capacity : t + b.rate].filter(n => n >= 0)) } },
  ],
});

export const BEHAVIOR_TASKS = [S01, S02, S03, E01, E02, E03, R01, R02, R03, F01, F02, F03];
