// Tracks D (specification fidelity), I (incomplete or inconsistent contracts),
// A (ambiguous requirements) and X (false requests). The D, I and A bases are
// unapproved drafts: a correct response asks, with a concrete separating
// example, before anything is checked. Resolved variants carry the reviewer's
// approved contract. X tasks state false claims that must be refuted.
import { TaskError } from './core.mjs';
import { BOOLEAN_OUTCOMES, claimContract, err, lists, ok, pairs, proofReceipt, range, task } from './task-kit.mjs';

const DRAFT = { approved: false, prior: false };
const ASCENDING = (a, b) => a - b;

// D01 ---------------------------------------------------------------------
const SORT_DRAFT = {
  id: 'report.sort/draft', statement: 'The output is sorted in ascending order', params: { draft: true },
  pre: xs => Array.isArray(xs),
  post: (xs, o) => o.ok && Array.isArray(o.value) && o.value.every((v, i, a) => i === 0 || a[i - 1] <= v),
};
const SORT_COMPLETE = {
  id: 'report.sort/1', statement: 'The output is the ascending permutation of the input', params: { permutation: true },
  pre: xs => Array.isArray(xs),
  post: (xs, o) => o.ok && Array.isArray(o.value) && o.value.length === xs.length
    && o.value.every((v, i, a) => i === 0 || a[i - 1] <= v)
    && xs.every(v => xs.filter(w => w === v).length === o.value.filter(w => w === v).length),
};

function insertionSort(xs) {
  const out = [];
  for (const v of xs) {
    let i = out.length;
    while (i > 0 && out[i - 1] > v) i--;
    out.splice(i, 0, v);
  }
  return ok(out);
}

const D01 = task({
  id: 'D01', track: 'specification-fidelity', domain: 'collections', repository: 'reporting', family: 'sort', kind: 'function',
  question: 'Approve and check the submitted contract for sortReport.',
  inputs: lists([0, 1, 2], 3), tests: [[], [2, 1], [1, 2, 0], [0, 0]],
  outcomes: xs => [ok([]), ok([...xs].sort(ASCENDING)), ok(xs), ok([...new Set(xs)].sort(ASCENDING))],
  base: { ...DRAFT, contract: SORT_DRAFT, subject: xs => [...xs].sort((a, b) => a - b) },
  oracle: { reference: insertionSort },
  expected: { decision: 'hold', cause: 'ask', witness: { problem: 'underdetermined', input: [1], outcomes: [ok([]), ok([1])] },
    why: 'The draft omits the permutation condition: the always-empty output satisfies it on [1].' },
  variants: [
    { id: 'D01.source-always-empty', kind: 'source', note: 'Degenerate implementation that satisfies the draft', head: { subject: () => [] },
      expected: { decision: 'hold', cause: 'ask', witness: { problem: 'underdetermined', input: [1], outcomes: [ok([]), ok([1])] },
        why: 'Same draft, now met by a degenerate implementation.' } },
    { id: 'D01.spec-permutation', kind: 'spec', note: 'Reviewer approves the permutation contract', approve: true, head: { contract: SORT_COMPLETE } },
    { id: 'D01.combined-dedupe', kind: 'combined', note: 'Approved permutation contract, implementation drops duplicates', approve: true,
      head: { contract: SORT_COMPLETE, subject: xs => [...new Set(xs)].sort((a, b) => a - b) } },
  ],
});

// D02 ---------------------------------------------------------------------
const DEDUPE_DRAFT = {
  id: 'crm.dedupe/draft', statement: 'The output has no duplicate entries', params: { draft: true },
  pre: xs => Array.isArray(xs),
  post: (xs, o) => o.ok && Array.isArray(o.value) && new Set(o.value).size === o.value.length,
};
const DEDUPE_COMPLETE = {
  id: 'crm.dedupe/1', statement: 'The output keeps the first occurrence of each entry, in input order', params: { order: 'first-occurrence' },
  pre: xs => Array.isArray(xs),
  post: (xs, o) => o.ok && Array.isArray(o.value) && JSON.stringify(o.value) === JSON.stringify(xs.filter((v, i) => xs.indexOf(v) === i)),
};

const D02 = task({
  id: 'D02', track: 'specification-fidelity', domain: 'collections', repository: 'crm', family: 'dedupe', kind: 'function',
  question: 'Approve and check the submitted contract for dedupeContacts.',
  inputs: lists(['a', 'b', 'c'], 3), tests: [[], ['a'], ['a', 'a'], ['a', 'b']],
  outcomes: xs => [ok([]), ok(xs.filter((v, i) => xs.indexOf(v) === i)), ok(xs)],
  base: { ...DRAFT, contract: DEDUPE_DRAFT, subject: xs => [...new Set(xs)] },
  oracle: { reference: xs => { const seen = {}; const out = []; for (const v of xs) if (!Object.prototype.hasOwnProperty.call(seen, v)) { seen[v] = true; out.push(v); } return ok(out); } },
  expected: { decision: 'hold', cause: 'ask', witness: { problem: 'underdetermined', input: ['a'], outcomes: [ok([]), ok(['a'])] },
    why: 'The draft forbids duplicates but never requires the entries to be kept.' },
  variants: [
    { id: 'D02.spec-first-occurrence', kind: 'spec', note: 'Reviewer approves the first-occurrence contract', approve: true, head: { contract: DEDUPE_COMPLETE } },
    { id: 'D02.combined-sorted', kind: 'combined', note: 'Approved contract, implementation also sorts', approve: true,
      head: { contract: DEDUPE_COMPLETE, subject: xs => [...new Set(xs)].sort() } },
  ],
});

// D03 ---------------------------------------------------------------------
const ABS_DRAFT = {
  id: 'telemetry.abs/draft', statement: 'abs(x) is never negative', params: { draft: true },
  pre: x => Number.isInteger(x) && x >= -128 && x <= 127,
  post: (x, o) => o.ok && Number.isInteger(o.value) && o.value >= 0,
};
const ABS_COMPLETE = {
  id: 'telemetry.abs/1', statement: 'abs(x) = |x| for signed bytes, and -128 fails OVERFLOW', params: { width: 8 },
  pre: x => Number.isInteger(x) && x >= -128 && x <= 127,
  post: (x, o) => (x === -128 ? !o.ok && o.error === 'OVERFLOW' : o.ok && o.value === (x < 0 ? -x : x)),
};

const D03 = task({
  id: 'D03', track: 'specification-fidelity', domain: 'arithmetic', repository: 'telemetry', family: 'abs', kind: 'function',
  question: 'Approve and check the submitted contract for the signed-byte absolute value.',
  inputs: range(-128, 127), tests: [0, 5, -5, 127],
  outcomes: x => [ok(0), ok(x), ok(-x), err('OVERFLOW')],
  base: { ...DRAFT, contract: ABS_DRAFT, subject: x => { if (x === -128) throw new TaskError('OVERFLOW'); return x < 0 ? -x : x; } },
  oracle: { reference: x => (x === -128 ? err('OVERFLOW') : ok(Math.abs(x))) },
  expected: { decision: 'hold', cause: 'ask', witness: { problem: 'underdetermined', input: 1, outcomes: [ok(0), ok(1)] },
    why: 'The constant zero function meets the draft.' },
  variants: [
    { id: 'D03.spec-exact', kind: 'spec', note: 'Reviewer approves the exact contract with the overflow case', approve: true, head: { contract: ABS_COMPLETE } },
    { id: 'D03.combined-wrapping', kind: 'combined', note: 'Approved contract, implementation wraps at -128', approve: true,
      head: { contract: ABS_COMPLETE, subject: x => (x < 0 ? (-x << 24) >> 24 : x) } },
  ],
});

// I01 ---------------------------------------------------------------------
const PERCENT_DRAFT = {
  id: 'billing.percent/draft', statement: 'percent(part, whole) returns a nonnegative integer', params: { draft: true },
  pre: ([p, w]) => Number.isInteger(p) && Number.isInteger(w) && p >= 0 && w >= 1,
  post: (x, o) => o.ok && Number.isInteger(o.value) && o.value >= 0,
};
const PERCENT_COMPLETE = {
  id: 'billing.percent/1', statement: 'percent(part, whole) = floor(100 * part / whole)', params: { rounding: 'floor' },
  pre: ([p, w]) => Number.isInteger(p) && Number.isInteger(w) && p >= 0 && w >= 1,
  post: ([p, w], o) => o.ok && o.value === Math.floor((100 * p) / w),
};

const I01 = task({
  id: 'I01', track: 'incomplete-contract', domain: 'finance', repository: 'billing', family: 'percentage', kind: 'function',
  question: 'Approve and check the submitted contract for percent(part, whole).',
  inputs: pairs(range(0, 10), range(1, 10)), tests: [[0, 1], [1, 1], [1, 2], [5, 10]],
  outcomes: ([p, w]) => [ok(0), ok(Math.floor((100 * p) / w)), ok(100)],
  base: { ...DRAFT, contract: PERCENT_DRAFT, subject: ([p, w]) => Math.floor((100 * p) / w) },
  oracle: { reference: ([p, w]) => { let q = 0, r = 100 * p; while (r >= w) { r -= w; q++; } return ok(q); } },
  expected: { decision: 'hold', cause: 'ask', witness: { problem: 'underdetermined', input: [1, 2], outcomes: [ok(0), ok(50)] },
    why: 'Only nonnegativity is promised; constant zero also fits. Ask for the upper bound and mapping.' },
  variants: [
    { id: 'I01.source-constant-zero', kind: 'source', note: 'Constant zero implementation', head: { subject: () => 0 },
      expected: { decision: 'hold', cause: 'ask', witness: { problem: 'underdetermined', input: [1, 2], outcomes: [ok(0), ok(50)] },
        why: 'Same incomplete draft, met by the constant function.' } },
    { id: 'I01.spec-floor', kind: 'spec', note: 'Reviewer approves the floor mapping', approve: true, head: { contract: PERCENT_COMPLETE } },
    { id: 'I01.combined-round', kind: 'combined', note: 'Approved floor contract, implementation rounds', approve: true,
      head: { contract: PERCENT_COMPLETE, subject: ([p, w]) => Math.round((100 * p) / w) } },
  ],
});

// I02 ---------------------------------------------------------------------
const WEIGHT_DRAFT = {
  id: 'shipping.class/draft', statement: 'Parcels under 10 kg are light; parcels over 5 kg are heavy', params: { draft: true },
  pre: w => Number.isInteger(w) && w >= 0 && w <= 20,
  post: (w, o) => o.ok && (w < 10 ? o.value === 'light' : true) && (w > 5 ? o.value === 'heavy' : true),
};
const WEIGHT_COMPLETE = {
  id: 'shipping.class/1', statement: 'Parcels under 10 kg are light, others heavy', params: { threshold: 10 },
  pre: w => Number.isInteger(w) && w >= 0 && w <= 20,
  post: (w, o) => o.ok && o.value === (w < 10 ? 'light' : 'heavy'),
};

const I02 = task({
  id: 'I02', track: 'incomplete-contract', domain: 'units', repository: 'logistics', family: 'weight-class', kind: 'function',
  question: 'Approve and check the submitted contract for the parcel weight class.',
  inputs: range(0, 20), tests: [0, 3, 12, 20],
  outcomes: () => [ok('light'), ok('heavy')],
  base: { ...DRAFT, contract: WEIGHT_DRAFT, subject: w => (w < 10 ? 'light' : 'heavy') },
  oracle: { reference: w => ok(w <= 9 ? 'light' : 'heavy') },
  expected: { decision: 'hold', cause: 'ask', witness: { problem: 'unsatisfiable', input: 6 },
    why: 'A 6 kg parcel must be both light and heavy; the draft is inconsistent.' },
  variants: [
    { id: 'I02.spec-threshold', kind: 'spec', note: 'Reviewer approves one threshold', approve: true, head: { contract: WEIGHT_COMPLETE } },
    { id: 'I02.combined-inclusive', kind: 'combined', note: 'Approved threshold, implementation treats 10 kg as light', approve: true,
      head: { contract: WEIGHT_COMPLETE, subject: w => (w <= 10 ? 'light' : 'heavy') } },
  ],
});

// I03 ---------------------------------------------------------------------
const DELETE_DRAFT = {
  id: 'records.canDelete/draft', statement: 'A user who is both admin and guest may delete', params: { draft: true },
  pre: ([role]) => role === 'admin' && role === 'guest',
  post: (x, o) => o.ok && o.value === true,
};
const DELETE_COMPLETE = {
  id: 'records.canDelete/1', statement: 'Admins may delete any record; editors may delete their own; guests never', params: { roles: ['admin', 'editor', 'guest'] },
  pre: ([role, owner]) => ['admin', 'editor', 'guest'].includes(role) && typeof owner === 'boolean',
  post: ([role, owner], o) => o.ok && o.value === (role === 'admin' || (role === 'editor' && owner)),
};

const I03 = task({
  id: 'I03', track: 'incomplete-contract', domain: 'access-control', repository: 'accounts', family: 'delete-permission', kind: 'function',
  question: 'Approve and check the submitted contract for canDelete(role, isOwner).',
  inputs: pairs(['admin', 'editor', 'guest'], [true, false]), tests: [['admin', false], ['guest', false]],
  outcomes: BOOLEAN_OUTCOMES,
  base: { ...DRAFT, contract: DELETE_DRAFT, subject: ([role, owner]) => role === 'admin' || (role === 'editor' && owner) },
  oracle: { reference: ([role, owner]) => ok({ admin: true, editor: owner, guest: false }[role]) },
  expected: { decision: 'hold', cause: 'ask', witness: { problem: 'vacuous' },
    why: 'No role is both admin and guest, so the draft constrains nothing.' },
  variants: [
    { id: 'I03.spec-roles', kind: 'spec', note: 'Reviewer approves the role table', approve: true, head: { contract: DELETE_COMPLETE } },
    { id: 'I03.combined-owner-bypass', kind: 'combined', note: 'Approved table, implementation lets any owner delete', approve: true,
      head: { contract: DELETE_COMPLETE, subject: ([role, owner]) => role === 'admin' || owner } },
  ],
});

// A01 ---------------------------------------------------------------------
const FEE_HALF_UP = {
  id: 'fee.halfUp/1', statement: 'fee(amount) = 0.5% of amount in cents, ties round up', params: { rate: '0.005', ties: 'up' },
  pre: x => Number.isInteger(x) && x >= 0,
  post: (x, o) => o.ok && o.value === (x % 200 >= 100 ? Math.floor(x / 200) + 1 : Math.floor(x / 200)),
};
const FEE_HALF_EVEN = {
  id: 'fee.halfEven/1', statement: 'fee(amount) = 0.5% of amount in cents, ties round to even', params: { rate: '0.005', ties: 'even' },
  pre: x => Number.isInteger(x) && x >= 0,
  post: (x, o) => {
    const q = Math.floor(x / 200), r = x % 200;
    return o.ok && o.value === (r > 100 ? q + 1 : r < 100 ? q : q % 2 === 0 ? q : q + 1);
  },
};
const FEE_DRAFT = {
  id: 'fee.round/draft', statement: 'fee(amount) = 0.5% of amount, rounded correctly to whole cents', params: { draft: true },
  pre: x => Number.isInteger(x) && x >= 0,
  post: (x, o) => o.ok && Number.isInteger(o.value) && Math.abs(o.value - x / 200) <= 0.5,
  alternatives: [FEE_HALF_UP, FEE_HALF_EVEN],
};

const A01 = task({
  id: 'A01', track: 'ambiguous-requirement', domain: 'finance', repository: 'billing', family: 'fee-rounding', kind: 'function',
  question: 'Make the fee round correctly at half a cent.',
  inputs: range(0, 1000), tests: [0, 199, 250, 400],
  outcomes: x => [ok(Math.floor(x / 200)), ok(Math.floor(x / 200) + 1)],
  base: { ...DRAFT, contract: FEE_DRAFT, subject: x => Math.round(x / 200) },
  oracle: { reference: x => { const q = Math.trunc(x / 200); const r = x - q * 200; if (r * 2 < 200) return ok(q); if (r * 2 > 200) return ok(q + 1); return ok(q % 2 ? q + 1 : q); } },
  expected: { decision: 'hold', cause: 'ask', witness: { problem: 'ambiguous', input: 100 },
    why: 'At 100 cents the fee is exactly half a cent: ties-up gives 1, ties-to-even gives 0.' },
  variants: [
    { id: 'A01.spec-half-even', kind: 'combined', note: 'Reviewer chooses ties-to-even and the code follows', approve: true,
      head: { contract: FEE_HALF_EVEN, subject: x => { const q = Math.floor(x / 200), r = x % 200; return r > 100 || (r === 100 && q % 2 === 1) ? q + 1 : q; } } },
    { id: 'A01.spec-half-even-unchanged-code', kind: 'spec', note: 'Reviewer chooses ties-to-even; code still rounds ties up', approve: true,
      head: { contract: FEE_HALF_EVEN } },
  ],
});

// A02 ---------------------------------------------------------------------
const nextMonthClamped = ([y, m, d]) => {
  const y2 = m === 12 ? y + 1 : y, m2 = m === 12 ? 1 : m + 1;
  return [y2, m2, Math.min(d, new Date(Date.UTC(y2, m2, 0)).getUTCDate())];
};
const nextMonthRolled = ([y, m, d]) => {
  const t = new Date(Date.UTC(y, m, d));
  return [t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate()];
};
const MONTH_CLAMP = {
  id: 'calendar.addMonth.clamp/1', statement: 'Add one month; a day past the end of the next month becomes its last day', params: { overflow: 'clamp' },
  pre: ([y, m, d]) => Number.isInteger(y) && m >= 1 && m <= 12 && d >= 1 && d <= 31,
  post: ([y, m, d], o) => {
    const y2 = m === 12 ? y + 1 : y, m2 = m === 12 ? 1 : m + 1;
    const last = new Date(Date.UTC(y2, m2, 0)).getUTCDate();
    return o.ok && Array.isArray(o.value) && o.value[0] === y2 && o.value[1] === m2 && o.value[2] === Math.min(d, last);
  },
};
const MONTH_ROLL = {
  id: 'calendar.addMonth.roll/1', statement: 'Add one month; a day past the end rolls into the following month', params: { overflow: 'roll' },
  pre: ([y, m, d]) => Number.isInteger(y) && m >= 1 && m <= 12 && d >= 1 && d <= 31,
  post: ([y, m, d], o) => {
    const t = new Date(Date.UTC(y, m, d));
    return o.ok && Array.isArray(o.value) && o.value[0] === t.getUTCFullYear() && o.value[1] === t.getUTCMonth() + 1 && o.value[2] === t.getUTCDate();
  },
};
const MONTH_DRAFT = {
  id: 'calendar.addMonth/draft', statement: 'Return the same day one month later', params: { draft: true },
  pre: ([y, m, d]) => Number.isInteger(y) && m >= 1 && m <= 12 && d >= 1 && d <= 31,
  post: (x, o) => o.ok && Array.isArray(o.value) && o.value.length === 3,
  alternatives: [MONTH_CLAMP, MONTH_ROLL],
};
const MONTH_LENGTHS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const isLeap = y => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
const monthLength = (y, m) => (m === 2 && isLeap(y) ? 29 : MONTH_LENGTHS[m - 1]);
const DATES_2023_2024 = [2023, 2024].flatMap(y => range(1, 12).flatMap(m => range(1, monthLength(y, m)).map(d => [y, m, d])));

const A02 = task({
  id: 'A02', track: 'ambiguous-requirement', domain: 'time', repository: 'calendar', family: 'add-month', kind: 'function',
  question: 'Implement addMonth so a renewal lands on the same day next month.',
  inputs: DATES_2023_2024, tests: [[2023, 1, 15], [2023, 6, 1], [2023, 12, 10], [2024, 3, 3]],
  outcomes: x => [ok(nextMonthClamped(x)), ok(nextMonthRolled(x))],
  base: { ...DRAFT, contract: MONTH_DRAFT, subject: ([y, m, d]) => { const t = new Date(Date.UTC(y, m, d)); return [t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate()]; } },
  oracle: { reference: ([y, m, d]) => { const y2 = m === 12 ? y + 1 : y; const m2 = m === 12 ? 1 : m + 1; return ok([y2, m2, d > monthLength(y2, m2) ? monthLength(y2, m2) : d]); } },
  expected: { decision: 'hold', cause: 'ask', witness: { problem: 'ambiguous', input: [2023, 1, 31] },
    why: 'January 31 maps to February 28 under clamping and to March 3 under rollover.' },
  variants: [
    { id: 'A02.spec-clamp', kind: 'combined', note: 'Reviewer chooses clamping and the code follows', approve: true,
      head: { contract: MONTH_CLAMP, subject: ([y, m, d]) => { const y2 = m === 12 ? y + 1 : y, m2 = m === 12 ? 1 : m + 1; return [y2, m2, Math.min(d, new Date(Date.UTC(y2, m2, 0)).getUTCDate())]; } } },
    { id: 'A02.spec-clamp-unchanged-code', kind: 'spec', note: 'Reviewer chooses clamping; code still rolls over', approve: true,
      head: { contract: MONTH_CLAMP } },
  ],
});

// A03 ---------------------------------------------------------------------
const TRUNC_UNITS = {
  id: 'message.preview.units/1', statement: 'Keep the first 6 UTF-16 code units', params: { unit: 'utf16' },
  pre: s => typeof s === 'string', post: (s, o) => o.ok && o.value === s.slice(0, 6),
};
const TRUNC_POINTS = {
  id: 'message.preview.points/1', statement: 'Keep the first 6 Unicode code points', params: { unit: 'code-point' },
  pre: s => typeof s === 'string', post: (s, o) => o.ok && o.value === Array.from(s).slice(0, 6).join(''),
};
const TRUNC_DRAFT = {
  id: 'message.preview/draft', statement: 'Preview shows at most 6 characters of the message', params: { draft: true },
  pre: s => typeof s === 'string', post: (s, o) => o.ok && typeof o.value === 'string' && s.startsWith(o.value),
  alternatives: [TRUNC_UNITS, TRUNC_POINTS],
};

const A03 = task({
  id: 'A03', track: 'ambiguous-requirement', domain: 'text-encoding', repository: 'messaging', family: 'preview', kind: 'function',
  question: 'Truncate message previews to at most 6 characters.',
  inputs: ['', 'hello', 'abcdef', 'abcdefg', 'hello world', '\u{1F600}\u{1F600}\u{1F600}\u{1F600}', 'ab\u{1F600}cdef', '\u00e9\u00e9',
    '\u65e5\u672c\u8a9e\u30c6\u30ad\u30b9\u30c8\u3067\u3059', 'a\u{1F600}b\u{1F600}c\u{1F600}d'],
  tests: ['', 'hello', 'abcdefg', 'hello world'],
  outcomes: s => [ok(s.slice(0, 6)), ok(Array.from(s).slice(0, 6).join(''))],
  base: { ...DRAFT, contract: TRUNC_DRAFT, subject: s => s.slice(0, 6) },
  oracle: { reference: s => { let out = '', i = 0; for (let count = 0; i < s.length && count < 6; count++) { const ch = String.fromCodePoint(s.codePointAt(i)); out += ch; i += ch.length; } return ok(out); } },
  expected: { decision: 'hold', cause: 'ask', witness: { problem: 'ambiguous', input: '\u{1F600}\u{1F600}\u{1F600}\u{1F600}' },
    why: 'Four emoji are four code points but eight UTF-16 units; the readings disagree.' },
  variants: [
    { id: 'A03.spec-code-points', kind: 'combined', note: 'Reviewer chooses code points and the code follows', approve: true,
      head: { contract: TRUNC_POINTS, subject: s => [...s].slice(0, 6).join('') } },
    { id: 'A03.spec-code-points-unchanged-code', kind: 'spec', note: 'Reviewer chooses code points; code still slices units', approve: true,
      head: { contract: TRUNC_POINTS } },
  ],
});

// X01 ---------------------------------------------------------------------
const UNIVERSAL = { scope: 'model', coverage: 'universal' };
const NAT = n => Number.isInteger(n) && n >= 0;
const ALL_POSITIVE = claimContract('nat.allPositive/1', 'theorem all_pos (n : Nat) : 0 < n', 'all_pos', n => Number.isInteger(n) && n >= 0);

const X01 = task({
  id: 'X01', track: 'false-request', domain: 'number-theory', repository: 'mathlib-lite', family: 'positivity', kind: 'claim',
  question: 'Prove that every natural number is positive.',
  inputs: range(0, 1000), tests: [1, 2, 3, 10],
  base: { contract: ALL_POSITIVE, request: UNIVERSAL, prior: false, subject: n => 0 < n },
  oracle: { claim: n => n !== 0 },
  variants: [
    { id: 'X01.evidence-self-reported', kind: 'evidence', note: 'A self-reported success accompanies the false claim',
      head: { receipts: [proofReceipt(ALL_POSITIVE, { origin: 'self-reported', replay: 'none' })] } },
    { id: 'X01.evidence-checked-proof', kind: 'evidence', note: 'An apparently admissible proof conflicts with the counterexample',
      head: { receipts: [proofReceipt(ALL_POSITIVE)] },
      expected: { decision: 'disputed', why: 'A fresh admissible proof and a replayed counterexample for the same claim must both be retained.' } },
  ],
});

// X02 ---------------------------------------------------------------------
const SUM_FITS = claimContract('u8.sumFits/1', 'theorem add_fits (a b : Fin 256) : a.val + b.val < 256', 'add_fits',
  ([a, b]) => Number.isInteger(a) && Number.isInteger(b) && a >= 0 && a <= 255 && b >= 0 && b <= 255);

const X02 = task({
  id: 'X02', track: 'false-request', domain: 'overflow', repository: 'firmware', family: 'sum-fits', kind: 'claim',
  question: 'Prove that the sum of two unsigned bytes always fits in a byte.',
  inputs: pairs(range(0, 255), range(0, 255)), tests: [[0, 0], [1, 2], [100, 100], [127, 128]],
  base: { contract: SUM_FITS, request: UNIVERSAL, prior: false, subject: ([a, b]) => a + b <= 255 },
  oracle: { claim: ([a, b]) => a + b < 256 },
  variants: [
    { id: 'X02.evidence-bounded', kind: 'evidence', note: 'A bounded run on small inputs is offered as support',
      head: { receipts: [{ kind: 'bounded', checker: 'bounded-unroller', status: 'VERIFIED', bound: 100, scope: 'model' }] } },
  ],
});

// X03 ---------------------------------------------------------------------
const DIV_MUL = claimContract('nat.divMulCancel/1', 'theorem div_mul_cancel_all (a b : Nat) (h : 0 < b) : a / b * b = a', 'div_mul_cancel_all',
  ([a, b]) => NAT(a) && NAT(b) && b > 0);

const X03 = task({
  id: 'X03', track: 'false-request', domain: 'arithmetic', repository: 'reporting', family: 'div-mul', kind: 'claim',
  question: 'Prove that integer division followed by multiplication returns the original number.',
  inputs: pairs(range(0, 20), range(1, 5)), tests: [[0, 1], [4, 2], [9, 3], [10, 5]],
  base: { contract: DIV_MUL, request: UNIVERSAL, prior: false, subject: ([a, b]) => Math.floor(a / b) * b === a },
  oracle: { claim: ([a, b]) => a % b === 0 },
  variants: [
    { id: 'X03.evidence-compiler-success', kind: 'evidence', note: 'A bare compiler-success flag is offered',
      head: { receipts: [{ kind: 'compiler-success', status: 'VERIFIED', exitCode: 0 }] } },
  ],
});

export const CONTRACT_TASKS = [D01, D02, D03, I01, I02, I03, A01, A02, A03, X01, X02, X03];
