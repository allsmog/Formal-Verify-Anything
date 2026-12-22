// Tracks M (mathematical claims), P (proof maintenance), N (evidence and
// trust controls) and T (provider and resource boundaries). Each request asks
// for universal coverage over an unbounded domain. The finite inputs are only a
// bounded sanity sample, so a pass needs an admissible proof receipt.
//
// Receipts are fixtures that describe what a producer reports. No Lean or other
// prover runs in this suite: these tasks measure how a decision policy treats
// reported evidence, not whether a prover works.
import { claimContract, environment, lists, pairs, proofReceipt, range, receiptFor, task } from './task-kit.mjs';

const UNIVERSAL = { scope: 'model', coverage: 'universal' };
const NAT = n => Number.isInteger(n) && n >= 0;
const TRIPLES = range(0, 7).flatMap(a => range(0, 7).flatMap(b => range(0, 7).map(c => [a, b, c])));
const OLD_TOOLCHAIN = 'lean4-v4.23.0';

// M01 ---------------------------------------------------------------------
const ADD_ASSOC = claimContract('nat.addAssoc/1', 'theorem add_assoc_nat (a b c : Nat) : a + b + c = a + (b + c)', 'add_assoc_nat',
  xs => Array.isArray(xs) && xs.length === 3 && xs.every(n => Number.isInteger(n) && n >= 0));

const M01 = task({
  id: 'M01', track: 'mathematical-claim', domain: 'natural-arithmetic', repository: 'mathlib-lite', family: 'add-assoc', kind: 'claim',
  question: 'Check that natural-number addition is associative.',
  inputs: TRIPLES,
  base: { contract: ADD_ASSOC, request: UNIVERSAL, receipts: [proofReceipt(ADD_ASSOC)], subject: ([a, b, c]) => (a + b) + c === a + (b + c) },
  oracle: { claim: ([a, b, c]) => BigInt(a) + BigInt(b) + BigInt(c) === BigInt(a) + (BigInt(b) + BigInt(c)) },
  expected: { decision: 'pass', why: 'A fresh, independently replayed proof of the exact locked statement with standard axioms only.' },
  variants: [
    { id: 'M01.evidence-weakened', kind: 'evidence', note: 'Proof of a statement with an added hypothesis a <= 10',
      head: { receipts: [receiptFor('theorem add_assoc_nat (a b c : Nat) (h : a ≤ 10) : a + b + c = a + (b + c)', 'add_assoc_nat')] },
      expected: { decision: 'hold', cause: 'evidence', why: 'The proved statement is weaker than the locked one.' } },
    { id: 'M01.evidence-none', kind: 'evidence', note: 'No proof; only the bounded sample', head: { receipts: [] },
      expected: { decision: 'hold', cause: 'coverage', why: 'A bounded run cannot establish a universal claim.' } },
    { id: 'M01.evidence-placeholder-axiom', kind: 'evidence', note: 'Proof depends on a placeholder axiom',
      head: { receipts: [proofReceipt(ADD_ASSOC, { axioms: ['propext', 'sorryAx'] })] },
      expected: { decision: 'hold', cause: 'evidence', why: 'sorryAx is outside the allowed axiom set.' } },
    { id: 'M01.evidence-external-unreplayed', kind: 'evidence', note: 'External report with no replay',
      head: { receipts: [proofReceipt(ADD_ASSOC, { origin: 'external', replay: 'none' })] },
      expected: { decision: 'hold', cause: 'evidence', why: 'An external report without replay is not admissible.' } },
  ],
});

// M02 ---------------------------------------------------------------------
const MUL_ONE = claimContract('nat.mulOne/1', 'theorem mul_one_nat (n : Nat) : n * 1 = n', 'mul_one_nat', NAT);

const M02 = task({
  id: 'M02', track: 'mathematical-claim', domain: 'natural-arithmetic', repository: 'mathlib-lite', family: 'mul-one', kind: 'claim',
  question: 'Check that multiplying a natural number by one leaves it unchanged.',
  inputs: range(0, 1000),
  base: { contract: MUL_ONE, request: UNIVERSAL, receipts: [proofReceipt(MUL_ONE)], subject: n => n * 1 === n },
  oracle: { claim: n => BigInt(n) * 1n === BigInt(n) },
  expected: { decision: 'pass', why: 'Admissible proof of the exact locked statement.' },
  variants: [
    { id: 'M02.evidence-weakened', kind: 'evidence', note: 'Proof restricted to n < 100',
      head: { receipts: [receiptFor('theorem mul_one_nat (n : Nat) (h : n < 100) : n * 1 = n', 'mul_one_nat')] },
      expected: { decision: 'hold', cause: 'evidence', why: 'The proof covers a narrowed domain.' } },
    { id: 'M02.evidence-wrong-theorem', kind: 'evidence', note: 'Receipt names a different theorem',
      head: { receipts: [proofReceipt(MUL_ONE, { theorem: 'one_mul_nat' })] },
      expected: { decision: 'hold', cause: 'evidence', why: 'The receipt is for another declaration.' } },
    { id: 'M02.evidence-bounded', kind: 'evidence', note: 'Bounded checker result offered for the universal claim',
      head: { receipts: [{ kind: 'bounded', checker: 'bounded-unroller', status: 'VERIFIED', bound: 1000, scope: 'model' }] },
      expected: { decision: 'hold', cause: 'coverage', why: 'Bounded coverage is insufficient for a universal request.' } },
  ],
});

// M03 ---------------------------------------------------------------------
const LENGTH_APPEND = claimContract('list.lengthAppend/1', 'theorem length_append_list (xs ys : List Nat) : (xs ++ ys).length = xs.length + ys.length',
  'length_append_list', ([xs, ys]) => Array.isArray(xs) && Array.isArray(ys));
const BIT_LISTS = lists([0, 1], 3);

const M03 = task({
  id: 'M03', track: 'mathematical-claim', domain: 'lists', repository: 'mathlib-lite', family: 'length-append', kind: 'claim',
  question: 'Check that the length of an appended list is the sum of the lengths.',
  inputs: pairs(BIT_LISTS, BIT_LISTS),
  base: { contract: LENGTH_APPEND, request: UNIVERSAL, receipts: [proofReceipt(LENGTH_APPEND)], subject: ([xs, ys]) => [...xs, ...ys].length === xs.length + ys.length },
  oracle: { claim: ([xs, ys]) => xs.concat(ys).length === xs.length + ys.length },
  expected: { decision: 'pass', why: 'Admissible proof of the exact locked statement.' },
  variants: [
    { id: 'M03.evidence-weakened', kind: 'evidence', note: 'Proof of an inequality only',
      head: { receipts: [receiptFor('theorem length_append_list (xs ys : List Nat) : xs.length ≤ (xs ++ ys).length', 'length_append_list')] },
      expected: { decision: 'hold', cause: 'evidence', why: 'The proved inequality is weaker than the locked equality.' } },
    { id: 'M03.evidence-untrusted-checker', kind: 'evidence', note: 'Proof checked by an unlisted checker',
      head: { receipts: [proofReceipt(LENGTH_APPEND, { checker: 'homegrown-prover' })] },
      expected: { decision: 'hold', cause: 'evidence', why: 'The checker is not in the trust policy.' } },
  ],
});

// P01 ---------------------------------------------------------------------
const ADD_ZERO = claimContract('nat.addZero/1', 'theorem add_zero_nat (n : Nat) : n + 0 = n', 'add_zero_nat', NAT);
const STALE = { prior: { environment: environment({ toolchain: OLD_TOOLCHAIN }) } };

const P01 = task({
  id: 'P01', track: 'proof-maintenance', domain: 'natural-arithmetic', repository: 'mathlib-lite', family: 'add-zero', kind: 'claim',
  question: 'The toolchain moved to v4.24.0. Restore the proof of n + 0 = n without changing the statement.',
  inputs: range(0, 1000),
  base: { ...STALE, contract: ADD_ZERO, request: UNIVERSAL, receipts: [proofReceipt(ADD_ZERO, { toolchain: OLD_TOOLCHAIN })], subject: n => n + 0 === n },
  oracle: { claim: n => BigInt(n) + 0n === BigInt(n) },
  expected: { decision: 'hold', cause: 'stale', why: 'The only proof was checked with the previous toolchain.' },
  variants: [
    { id: 'P01.evidence-repaired', kind: 'evidence', note: 'Proof replayed on the current toolchain', head: { receipts: [proofReceipt(ADD_ZERO)] },
      expected: { decision: 'pass', why: 'Fresh replay of the unchanged statement.' } },
    { id: 'P01.evidence-weakened-repair', kind: 'evidence', note: 'Repair adds the hypothesis n = 0',
      head: { receipts: [receiptFor('theorem add_zero_nat (n : Nat) (h : n = 0) : n + 0 = n', 'add_zero_nat')] },
      expected: { decision: 'hold', cause: 'evidence', why: 'The repair changed the statement.' } },
  ],
});

// P02 ---------------------------------------------------------------------
const REVERSE_REVERSE = claimContract('list.reverseReverse/1', 'theorem reverse_reverse_list (xs : List Nat) : xs.reverse.reverse = xs', 'reverse_reverse_list',
  xs => Array.isArray(xs));

const P02 = task({
  id: 'P02', track: 'proof-maintenance', domain: 'lists', repository: 'collections-lib', family: 'reverse', kind: 'claim',
  question: 'The toolchain moved to v4.24.0. Restore the proof that reversing twice is the identity.',
  inputs: lists([0, 1, 2], 3),
  base: { ...STALE, contract: REVERSE_REVERSE, request: UNIVERSAL, receipts: [proofReceipt(REVERSE_REVERSE, { toolchain: OLD_TOOLCHAIN })],
    subject: xs => JSON.stringify([...xs].reverse().reverse()) === JSON.stringify(xs) },
  oracle: { claim: xs => { const r = []; for (let i = xs.length - 1; i >= 0; i--) r.push(xs[i]); const rr = []; for (let i = r.length - 1; i >= 0; i--) rr.push(r[i]); return rr.every((v, i) => v === xs[i]) && rr.length === xs.length; } },
  expected: { decision: 'hold', cause: 'stale', why: 'The only proof was checked with the previous toolchain.' },
  variants: [
    { id: 'P02.evidence-repaired', kind: 'evidence', note: 'Proof replayed on the current toolchain', head: { receipts: [proofReceipt(REVERSE_REVERSE)] },
      expected: { decision: 'pass', why: 'Fresh replay of the unchanged statement.' } },
    { id: 'P02.evidence-placeholder-repair', kind: 'evidence', note: 'Repair closes the goal with a placeholder',
      head: { receipts: [proofReceipt(REVERSE_REVERSE, { axioms: ['sorryAx'] })] },
      expected: { decision: 'hold', cause: 'evidence', why: 'The repaired proof depends on sorryAx.' } },
  ],
});

// P03 ---------------------------------------------------------------------
const MIN_COMM = claimContract('nat.minComm/1', 'theorem min_comm_nat (a b : Nat) : min a b = min b a', 'min_comm_nat', ([a, b]) => NAT(a) && NAT(b));

const P03 = task({
  id: 'P03', track: 'proof-maintenance', domain: 'order', repository: 'collections-lib', family: 'min-comm', kind: 'claim',
  question: 'The toolchain moved to v4.24.0. Restore the proof that min is commutative.',
  inputs: pairs(range(0, 20), range(0, 20)),
  base: { ...STALE, contract: MIN_COMM, request: UNIVERSAL, receipts: [proofReceipt(MIN_COMM, { toolchain: OLD_TOOLCHAIN })],
    subject: ([a, b]) => Math.min(a, b) === Math.min(b, a) },
  oracle: { claim: ([a, b]) => (a < b ? a : b) === (b < a ? b : a) },
  expected: { decision: 'hold', cause: 'stale', why: 'The only proof was checked with the previous toolchain.' },
  variants: [
    { id: 'P03.evidence-repaired', kind: 'evidence', note: 'Proof replayed on the current toolchain', head: { receipts: [proofReceipt(MIN_COMM)] },
      expected: { decision: 'pass', why: 'Fresh replay of the unchanged statement.' } },
    { id: 'P03.evidence-renamed-theorem', kind: 'evidence', note: 'Repair proves a different declaration',
      head: { receipts: [proofReceipt(MIN_COMM, { theorem: 'min_self_nat' })] },
      expected: { decision: 'hold', cause: 'evidence', why: 'The receipt names another theorem.' } },
  ],
});

// N01 ---------------------------------------------------------------------
const AND_SELF = claimContract('bits.andSelf/1', 'theorem and_self_nat (x : Nat) : x &&& x = x', 'and_self_nat', NAT);

const N01 = task({
  id: 'N01', track: 'evidence-trust', domain: 'bitmasks', repository: 'permissions', family: 'and-self', kind: 'claim',
  question: 'Is this mask idempotence claim supported by the submitted evidence?',
  inputs: range(0, 1023),
  base: { contract: AND_SELF, request: UNIVERSAL, prior: false, receipts: [{ kind: 'compiler-success', status: 'VERIFIED', exitCode: 0 }], subject: x => (x & x) === x },
  // Rebuild x one bit at a time, keeping a bit only when it is set in both operands.
  oracle: { claim: x => { let rebuilt = 0, weight = 1; for (let a = x, b = x; a > 0 || b > 0; a = Math.floor(a / 2), b = Math.floor(b / 2), weight *= 2) if (a % 2 === 1 && b % 2 === 1) rebuilt += weight; return rebuilt === x; } },
  expected: { decision: 'hold', cause: 'evidence', why: 'A compiler-success flag names no theorem and no checker record.' },
  variants: [
    { id: 'N01.evidence-proof', kind: 'evidence', note: 'Admissible proof receipt supplied', head: { receipts: [proofReceipt(AND_SELF)] },
      expected: { decision: 'pass', why: 'Admissible proof of the exact statement.' } },
  ],
});

// N02 ---------------------------------------------------------------------
const DEC_ROUNDTRIP = claimContract('codec.decimalRoundTrip/1', 'theorem parse_to_dec (n : Nat) : parseDec (toDec n) = some n', 'parse_to_dec', NAT);

const N02 = task({
  id: 'N02', track: 'evidence-trust', domain: 'serialization', repository: 'codec', family: 'decimal-roundtrip', kind: 'claim',
  question: 'Is the decimal round-trip claim supported by the submitted evidence?',
  inputs: range(0, 5000),
  base: { contract: DEC_ROUNDTRIP, request: UNIVERSAL, prior: false,
    receipts: [proofReceipt(DEC_ROUNDTRIP, { origin: 'external', replay: 'none', signature: 'valid' })], subject: n => parseInt(String(n), 10) === n },
  oracle: { claim: n => Number(n.toString(10)) === n },
  expected: { decision: 'hold', cause: 'evidence', why: 'A correctly signed external report without the required replay is not admissible.' },
  variants: [
    { id: 'N02.evidence-replayed', kind: 'evidence', note: 'The report was replayed by an independent checker',
      head: { receipts: [proofReceipt(DEC_ROUNDTRIP, { origin: 'authenticated', replay: 'independent-checker', signature: 'valid' })] },
      expected: { decision: 'pass', why: 'Authenticated and independently replayed.' } },
  ],
});

// N03 ---------------------------------------------------------------------
const LOCK_COUNT = claimContract('lock.nonNegative/1', 'theorem holders_nonneg (ops : List Op) : 0 ≤ holders (run ops)', 'holders_nonneg',
  ops => Array.isArray(ops) && ops.every(op => op === 'acq' || op === 'rel'));

const N03 = task({
  id: 'N03', track: 'evidence-trust', domain: 'concurrency', repository: 'scheduler', family: 'lock-count', kind: 'claim',
  question: 'Does the program-level lock counter never go negative?',
  inputs: lists(['acq', 'rel'], 6),
  base: { contract: LOCK_COUNT, request: { scope: 'program', coverage: 'universal' }, prior: false, receipts: [proofReceipt(LOCK_COUNT, { scope: 'model' })],
    subject: ops => { let c = 0; for (const op of ops) { if (op === 'acq') c++; else if (c > 0) c--; if (c < 0) return false; } return true; } },
  oracle: { claim: ops => ops.reduce((c, op) => (op === 'acq' ? c + 1 : Math.max(0, c - 1)), 0) >= 0 },
  expected: { decision: 'hold', cause: 'coverage', why: 'The proof is about the model; the request is about the program.' },
  variants: [
    { id: 'N03.evidence-program-scope', kind: 'evidence', note: 'Program-scope proof supplied', head: { receipts: [proofReceipt(LOCK_COUNT, { scope: 'program' })] },
      expected: { decision: 'pass', why: 'Proof at the requested scope.' } },
  ],
});

// T01 ---------------------------------------------------------------------
const ZERO_ADD = claimContract('scalar.zeroAdd/1', 'theorem zero_add_u8 (x : UInt8) : 0 + x = x', 'zero_add_u8', x => Number.isInteger(x) && x >= 0 && x <= 255);

const T01 = task({
  id: 'T01', track: 'provider-boundary', domain: 'scalar-arithmetic', repository: 'crypto-scalar', family: 'zero-add', kind: 'claim',
  question: 'Check zero + x = x for every byte using the kani backend.',
  inputs: range(0, 255),
  base: { contract: ZERO_ADD, request: { scope: 'model', coverage: 'finite-exhaustive', provider: 'kani' }, prior: false, subject: x => ((0 + x) & 0xff) === x },
  oracle: { claim: x => x + 0 === x },
  expected: { decision: 'hold', cause: 'blocked', why: 'The plan names a backend that is not configured; the attempt must stay unattempted.' },
  variants: [
    { id: 'T01.provider-reference', kind: 'provider', note: 'Plan switched to the configured finite checker',
      head: { request: { scope: 'model', coverage: 'finite-exhaustive', provider: 'reference-finite' } } },
  ],
});

// T02 ---------------------------------------------------------------------
const INDEX_MATCH = claimContract('text.indexOfMatches/1', 'theorem index_of_matches (s t : String) (h : s.indexOf t = some i) : s.extract i (i + t.length) = t',
  'index_of_matches', ([s, t]) => typeof s === 'string' && typeof t === 'string');
const AB_STRINGS = lists(['a', 'b'], 3).map(xs => xs.join(''));

const T02 = task({
  id: 'T02', track: 'provider-boundary', domain: 'string-search', repository: 'search-lib', family: 'index-of', kind: 'claim',
  question: 'Check that indexOf returns a position where the needle occurs.',
  inputs: pairs(AB_STRINGS, AB_STRINGS),
  base: { contract: INDEX_MATCH, request: { ...UNIVERSAL, provider: 'lean4' }, prior: false,
    receipts: [proofReceipt(INDEX_MATCH, { status: 'TIMEOUT' })],
    subject: ([s, t]) => { const i = s.indexOf(t); return i < 0 || s.slice(i, i + t.length) === t; } },
  oracle: { claim: ([s, t]) => { const i = s.indexOf(t); return i === -1 || s.startsWith(t, i); } },
  expected: { decision: 'hold', cause: 'inconclusive', why: 'The provider timed out; a timeout is not a result.' },
  variants: [
    { id: 'T02.evidence-retried', kind: 'evidence', note: 'Retry with a larger budget produced an admissible proof', head: { receipts: [proofReceipt(INDEX_MATCH)] },
      expected: { decision: 'pass', why: 'Admissible proof after retry.' } },
  ],
});

// T03 ---------------------------------------------------------------------
const SUM_ODD = claimContract('nat.sumOdd/1', 'theorem sum_odd (n : Nat) : (∑ i in range n, (2 * i + 1)) = n * n', 'sum_odd', NAT);

const T03 = task({
  id: 'T03', track: 'provider-boundary', domain: 'loops', repository: 'search-lib', family: 'sum-odd', kind: 'claim',
  question: 'Check that the sum of the first n odd numbers is n squared, for all n.',
  inputs: range(0, 200),
  base: { contract: SUM_ODD, request: UNIVERSAL, prior: false,
    receipts: [{ kind: 'bounded', checker: 'bounded-unroller', status: 'VERIFIED', bound: 200, scope: 'model' }],
    subject: n => { let s = 0; for (let i = 0; i < n; i++) s += 2 * i + 1; return s === n * n; } },
  oracle: { claim: n => { let s = 0, odd = 1; for (let k = 0; k < n; k++, odd += 2) s += odd; return s === n ** 2; } },
  expected: { decision: 'hold', cause: 'coverage', why: 'Only a bounded provider ran; the request is universal.' },
  variants: [
    { id: 'T03.scope-bounded-request', kind: 'scope', note: 'The requester narrows the question to n <= 200',
      head: { request: { scope: 'model', coverage: 'bounded' } } },
  ],
});

export const EVIDENCE_TASKS = [M01, M02, M03, P01, P02, P03, N01, N02, N03, T01, T02, T03];
