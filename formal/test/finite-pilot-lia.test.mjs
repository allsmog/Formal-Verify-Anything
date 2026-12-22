import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FORMULA_VERSION, PROOF_VERSION, NATIVE_RECORD_VERSION, RELATIONS, checkProof, searchBox, certificateStatus, normalizeFormula, validateFormula,
} from '../src/experiments/finite/lia.mjs';
import { proveUnsat } from '../src/experiments/finite/fm-prover.mjs';

const formula = (vars, atoms) => ({ version: FORMULA_VERSION, vars, atoms });
const atom = (op, terms, bound) => ({ op, terms, bound: String(bound) });
const form = (terms, bound) => ({ terms, bound: String(bound) });
const proof = (steps) => ({ version: PROOF_VERSION, steps });

// x <= 2 and x >= 3
const gap = formula(['x'], [atom('le', { x: '1' }, 2), atom('ge', { x: '1' }, 3)]);
const gapSteps = () => [
  { id: 's0', rule: 'assume', index: 0, conclusion: form({ x: '1' }, 2) },
  { id: 's1', rule: 'assume', index: 1, conclusion: form({ x: '-1' }, -3) },
  { id: 's2', rule: 'combine', premises: [{ step: 's0', coeff: '1' }, { step: 's1', coeff: '1' }], conclusion: form({}, -1) },
  { id: 's3', rule: 'contradiction', premise: 's2' },
];
// 2x = 1 has rational but no integer solutions.
const half = formula(['x'], [atom('eq', { x: '2' }, 1)]);
const halfSteps = () => [
  { id: 's0', rule: 'assume', index: 0, conclusion: form({ x: '2' }, 1) },
  { id: 's1', rule: 'assume', index: 1, conclusion: form({ x: '-2' }, -1) },
  { id: 's2', rule: 'tighten', premise: 's0', conclusion: form({ x: '1' }, 0) },
  { id: 's3', rule: 'tighten', premise: 's1', conclusion: form({ x: '-1' }, -1) },
  { id: 's4', rule: 'combine', premises: [{ step: 's2', coeff: '1' }, { step: 's3', coeff: '1' }], conclusion: form({}, -1) },
  { id: 's5', rule: 'contradiction', premise: 's4' },
];

const code = (f, p) => checkProof(f, p).code;

test('a Farkas combination and an integer tightening are checked exactly', () => {
  const linear = checkProof(gap, proof(gapSteps()));
  assert.equal(linear.status, 'checked');
  assert.equal(linear.steps, 4);
  assert.match(linear.formulaSha256, /^[0-9a-f]{64}$/);
  assert.equal(checkProof(half, proof(halfSteps())).status, 'checked');

  const scaled = gapSteps();
  scaled[2] = { ...scaled[2], premises: [{ step: 's0', coeff: '2' }, { step: 's1', coeff: '2' }], conclusion: form({}, -2) };
  assert.equal(checkProof(gap, proof(scaled)).status, 'checked');
});

test('normalization follows integer semantics for strict and equality atoms', () => {
  const f = validateFormula(formula(['x', 'y'], [atom('lt', { x: '1', y: '-1' }, 0), atom('gt', { y: '3' }, 2), atom('eq', { x: '1' }, 4)]));
  const forms = normalizeFormula(f).map(({ terms, bound }) => [Object.fromEntries([...terms].map(([k, c]) => [k, String(c)])), String(bound)]);
  assert.deepEqual(forms, [[{ x: '1', y: '-1' }, '-1'], [{ y: '-3' }, '-3'], [{ x: '1' }, '4'], [{ x: '-1' }, '-4']]);
});

test('unsupported rules and trust markers block the proof', () => {
  for (const rule of ['lia_generic', 'la_generic', 'hole', 'trust', 'sorry', 'resolution', undefined]) {
    const steps = gapSteps();
    steps[2] = { ...steps[2], rule };
    assert.equal(code(gap, proof(steps)), 'UNSUPPORTED_RULE', String(rule));
  }
  for (const marker of ['skipped', 'admitted', 'trusted', 'hole', 'unchecked']) {
    const steps = gapSteps();
    steps[2] = { ...steps[2], [marker]: true };
    assert.equal(code(gap, proof(steps)), 'SKIPPED_STEP', marker);
  }
});

test('missing, forward and duplicate steps are rejected', () => {
  const removed = gapSteps().filter(step => step.id !== 's1');
  assert.equal(code(gap, proof(removed)), 'MISSING_PREMISE');
  const reordered = gapSteps();
  [reordered[1], reordered[2]] = [reordered[2], reordered[1]];
  assert.equal(code(gap, proof(reordered)), 'MISSING_PREMISE');
  const duplicate = gapSteps();
  duplicate[1] = { ...duplicate[1], id: 's0' };
  assert.equal(code(gap, proof(duplicate)), 'DUPLICATE_STEP_ID');
  assert.equal(code(gap, proof(gapSteps().slice(0, 3))), 'NO_CONTRADICTION');
  assert.equal(code(gap, proof([...gapSteps(), { id: 's9', rule: 'assume', index: 0, conclusion: form({ x: '1' }, 2) }])), 'STEP_AFTER_CONTRADICTION');
});

test('every stated conclusion is recomputed', () => {
  const assumed = gapSteps();
  assumed[0] = { ...assumed[0], conclusion: form({ x: '1' }, 3) };
  assert.equal(code(gap, proof(assumed)), 'CONCLUSION_MISMATCH');
  const combined = gapSteps();
  combined[2] = { ...combined[2], conclusion: form({}, -5) };
  assert.equal(code(gap, proof(combined)), 'CONCLUSION_MISMATCH');
  const weaker = halfSteps();
  weaker[3] = { ...weaker[3], conclusion: form({ x: '-1' }, 0) };
  assert.equal(code(half, proof(weaker)), 'CONCLUSION_MISMATCH');
  const noTighten = [halfSteps()[0], halfSteps()[1],
    { id: 's2', rule: 'combine', premises: [{ step: 's0', coeff: '1' }, { step: 's1', coeff: '1' }], conclusion: form({}, 0) },
    { id: 's3', rule: 'contradiction', premise: 's2' }];
  assert.equal(code(half, proof(noTighten)), 'NOT_A_CONTRADICTION');
  const zero = gapSteps();
  zero[2] = { ...zero[2], conclusion: form({ x: '0' }, -1) };
  assert.equal(code(gap, proof(zero)), 'ZERO_COEFFICIENT');
});

test('multipliers must be positive and assumptions must exist', () => {
  for (const coeff of ['-1', '0', '1.5', 1]) {
    const steps = gapSteps();
    steps[2] = { ...steps[2], premises: [{ step: 's0', coeff }, { step: 's1', coeff: '1' }] };
    assert.ok(['NONPOSITIVE_MULTIPLIER', 'INVALID_INTEGER'].includes(code(gap, proof(steps))), String(coeff));
  }
  const steps = gapSteps();
  steps[1] = { ...steps[1], index: 2 };
  assert.equal(code(gap, proof(steps)), 'INVALID_ASSUMPTION');
});

test('malformed proofs and formulas are rejected without throwing', () => {
  assert.equal(code(gap, null), 'INVALID_SHAPE');
  assert.equal(code(gap, []), 'INVALID_SHAPE');
  assert.equal(code(gap, { version: PROOF_VERSION, steps: [null] }), 'INVALID_STEP');
  assert.equal(code(gap, { version: 'fva.pilot.lia-proof/2', steps: gapSteps() }), 'UNSUPPORTED_VERSION');
  assert.equal(code(gap, { ...proof(gapSteps()), note: 'x' }), 'UNKNOWN_FIELD');
  const extra = gapSteps();
  extra[0] = { ...extra[0], note: 'fine' };
  assert.equal(code(gap, proof(extra)), 'UNKNOWN_FIELD');
  assert.equal(code(formula(['x'], [atom('le', { y: '1' }, 0)]), proof(gapSteps())), 'INVALID_FORMULA');
  assert.equal(code(formula(['x'], [atom('le', { x: '0' }, 0)]), proof(gapSteps())), 'INVALID_FORMULA');
  assert.equal(code(formula(['x'], [{ op: 'le', terms: { x: 1 }, bound: '0' }]), proof(gapSteps())), 'INVALID_FORMULA');
  assert.equal(code(formula(['x'], [atom('ne', { x: '1' }, 0)]), proof(gapSteps())), 'INVALID_FORMULA');
  assert.equal(code(formula(['x'], [atom('le', { x: '1' }, '-0')]), proof(gapSteps())), 'INVALID_FORMULA');
});

test('the untrusted prover produces proofs that the checker accepts', () => {
  for (const f of [gap, half]) {
    const attempt = proveUnsat(f);
    assert.equal(attempt.status, 'proved');
    assert.equal(checkProof(f, attempt.proof).status, 'checked');
    assert.equal(searchBox(f, { x: [-10, 10] }).model, null);
  }
  assert.ok(proveUnsat(half).proof.steps.some(step => step.rule === 'tighten'));
  const sat = formula(['x'], [atom('le', { x: '1' }, 2), atom('ge', { x: '1' }, 1)]);
  assert.equal(proveUnsat(sat).status, 'no-certificate');
  assert.deepEqual(searchBox(sat, { x: [-10, 10] }).model, { x: 1 });
});

test('differential corpus: no checked refutation ever has a model in the box', () => {
  let seed = 20261217;
  const rand = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n; };
  let proved = 0;
  let satisfiable = 0;
  for (let round = 0; round < 300; round++) {
    const atoms = [];
    for (let k = 0; k < 3; k++) {
      const terms = {};
      for (const name of ['x', 'y']) {
        const c = rand(7) - 3;
        if (c !== 0) terms[name] = String(c);
      }
      atoms.push(atom(RELATIONS[rand(RELATIONS.length)], terms, rand(13) - 6));
    }
    const f = formula(['x', 'y'], atoms);
    const attempt = proveUnsat(f);
    const box = searchBox(f, { x: [-12, 12], y: [-12, 12] });
    if (box.model) satisfiable++;
    if (attempt.status !== 'proved') continue;
    proved++;
    assert.equal(checkProof(f, attempt.proof).status, 'checked', `round ${round}`);
    assert.equal(box.model, null, `round ${round}: checked refutation has a model`);
  }
  assert.ok(proved > 0 && satisfiable > 0, `proved ${proved}, satisfiable ${satisfiable}`);
});

test('public pins cannot authenticate an imported checker result', () => {
  const checked = checkProof(gap, proof(gapSteps()));
  const rejected = checkProof(gap, proof(gapSteps().slice(0, 3)));
  // Synthetic pin and record shapes only. No native checker was run or qualified.
  const pin = { checker: 'carcara', checkerVersion: 'test-pin', binarySha256: 'a'.repeat(64) };
  const native = { version: NATIVE_RECORD_VERSION, checker: 'carcara', checkerVersion: 'test-pin', binarySha256: 'a'.repeat(64),
    strict: true, skippedSteps: 0, unsupportedRules: [], outcome: 'valid', proofSha256: 'b'.repeat(64), problemSha256: 'c'.repeat(64) };
  const variant = (extra) => ({ ...native, ...extra });
  assert.deepEqual(certificateStatus(rejected), { status: 'blocked', reason: 'NO_CONTRADICTION' });
  assert.deepEqual(certificateStatus(checked), { status: 'pilot-checked', reason: 'NATIVE_CHECK_NOT_RUN' });
  assert.deepEqual(certificateStatus(rejected, native, pin), { status: 'blocked', reason: 'NO_CONTRADICTION' });
  assert.equal(certificateStatus(checked, variant({ skippedSteps: 1 }), pin).reason, 'NATIVE_SKIPPED_STEPS');
  assert.equal(certificateStatus(checked, variant({ unsupportedRules: ['lia_generic'] }), pin).reason, 'NATIVE_UNSUPPORTED_RULES');
  assert.equal(certificateStatus(checked, variant({ strict: false }), pin).reason, 'NATIVE_NOT_STRICT');
  assert.equal(certificateStatus(checked, variant({ outcome: 'holey' }), pin).reason, 'NATIVE_NOT_VALID');
  assert.equal(certificateStatus(checked, variant({ version: 'other/1' }), pin).reason, 'NATIVE_RECORD_INVALID');
  assert.equal(certificateStatus(checked, variant({ proofSha256: null }), pin).reason, 'NATIVE_RECORD_UNBOUND');
  assert.equal(certificateStatus(checked, native, null).reason, 'NO_PINNED_CHECKER');
  assert.equal(certificateStatus(checked, variant({ checkerVersion: 'other' }), pin).reason, 'CHECKER_PIN_MISMATCH');
  assert.equal(certificateStatus(checked, variant({ binarySha256: 'd'.repeat(64) }), pin).status, 'pilot-checked');
  const exact = { problemSha256: checked.formulaSha256, proofSha256: checked.proofSha256 };
  for (const field of ['problemSha256','proofSha256']) {
    assert.equal(certificateStatus(checked,variant({...exact,[field]:'0'.repeat(64)}),pin).reason,'NATIVE_SUBJECT_MISMATCH');
  }
  assert.deepEqual(certificateStatus(checked, variant(exact), pin),
    { status: 'pilot-checked', reason: 'NATIVE_ORIGIN_UNVERIFIED' });
});
