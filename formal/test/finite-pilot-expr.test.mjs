import test from 'node:test';
import assert from 'node:assert/strict';
import { checkClaim, lowerComparison, buildObligations, validateClaim, domainSize } from '../src/experiments/finite/expr.mjs';
import { PROOF_VERSION } from '../src/experiments/finite/lia.mjs';
import { build, claim, exprCorpus } from '../src/experiments/finite/fixtures.mjs';

const { v, c, cmp, add } = build;
const corpus = exprCorpus();
const results = new Map(Object.entries(corpus).map(([name, entry]) => [name, checkClaim(entry.claim)]));

test('every corpus claim reaches its expected status', () => {
  for (const [name, { expected }] of Object.entries(corpus)) {
    assert.equal(results.get(name).status, expected, name);
  }
});

test('every admitted case checks against the oracle and the box search', () => {
  let admitted = 0;
  for (const [name, { claim: input }] of Object.entries(corpus)) {
    const out = results.get(name);
    if (out.status !== 'admitted') continue;
    admitted++;
    const declared = validateClaim(input);
    assert.equal(out.oracle.tested, domainSize(declared.vars), name);
    assert.equal(out.oracle.violations, 0, name);
    assert.equal(out.oracle.translatorMismatches, 0, name);
    assert.ok(out.oracle.preHolds > 0, `${name} is not vacuous`);
    assert.ok(out.obligations.length > 0, name);
    for (const obligation of out.obligations) {
      assert.equal(obligation.checker, 'checked', name);
      assert.equal(obligation.boxModel, null, name);
      assert.equal(obligation.boxTested, domainSize(declared.vars), name);
    }
    assert.deepEqual(out.certificate, { status: 'pilot-checked', reason: 'NATIVE_CHECK_NOT_RUN' });
    assert.match(out.scope, /no source-to-program transfer/);
  }
  assert.equal(admitted, 4);
});

test('the byte-order claim enumerates all 65,536 pairs', () => {
  assert.equal(results.get('midpointOrder').oracle.tested, 65536);
  assert.equal(results.get('midpointOrder').oracle.preHolds, 32896);
});

test('the integer cut claim needs the tighten rule', () => {
  const out = results.get('integerCut');
  assert.ok(out.obligations[0].proof.steps.some(step => step.rule === 'tighten'));
});

test('a false claim is refuted with the first witness and no certificate', () => {
  const out = results.get('offByOne');
  assert.deepEqual(out.witness, { x: 10 });
  assert.equal(out.certificate.status, 'blocked');
  assert.equal(out.obligations[0].checker, 'not-run');
  assert.deepEqual(out.obligations[0].boxModel, { x: 10 });
});

test('a postcondition with nothing to prove is not reported as checked', () => {
  for (const post of [{ op: 'true' }, { op: 'and', args: [{ op: 'true' }, { op: 'true' }] }]) {
    const out = checkClaim(claim([{ name: 'x', lo: 0, hi: 3 }], { op: 'true' }, post));
    assert.equal(out.obligations.length, 0);
    assert.equal(out.status, 'vacuous');
    assert.equal(out.cause, 'NO_OBLIGATIONS');
    assert.equal(out.certificate.status, 'blocked');
  }
});

test('a vacuous precondition is not admitted', () => {
  const out = results.get('vacuous');
  assert.equal(out.cause, 'PRECONDITION_UNSATISFIABLE_IN_DOMAIN');
  assert.equal(out.certificate.status, 'blocked');
});

test('unsupported operators fail closed with a stable path', () => {
  assert.deepEqual([results.get('nonlinear').code, results.get('nonlinear').path], ['UNSUPPORTED_OPERATOR', '$.post.args[0]']);
  assert.deepEqual([results.get('wrapping').code, results.get('wrapping').path], ['UNSUPPORTED_OPERATOR', '$.post.args[0]']);
  const vars = [{ name: 'x', lo: 0, hi: 9 }, { name: 'y', lo: 1, hi: 9 }];
  const cases = [
    [{ op: 'or', args: [cmp('le', v('x'), c(1)), cmp('ge', v('x'), c(2))] }, '$.post'],
    [{ op: 'not', arg: cmp('le', v('x'), c(1)) }, '$.post'],
    [{ op: 'ite', args: [] }, '$.post'],
    [cmp('le', { op: 'div', args: [v('x'), v('y')] }, c(9)), '$.post.args[0]'],
    [cmp('le', { op: 'mod', args: [v('x'), v('y')] }, c(9)), '$.post.args[0]'],
    [cmp('le', add(v('x'), { op: 'shl', args: [v('x'), c(1)] }), c(9)), '$.post.args[0].args[1]'],
    [cmp('le', { op: 'call', name: 'abs', args: [v('x')] }, c(9)), '$.post.args[0]'],
  ];
  for (const [post, path] of cases) {
    const out = checkClaim(claim(vars, { op: 'true' }, post));
    assert.equal(out.status, 'unsupported', post.op);
    assert.equal(out.code, 'UNSUPPORTED_OPERATOR', post.op);
    assert.equal(out.path, path, post.op);
    assert.equal(out.certificate.status, 'blocked');
  }
});

test('type errors, reserved names, bad constants and large domains are refused', () => {
  const vars = [{ name: 'x', lo: 0, hi: 9 }];
  const typeError = checkClaim(claim(vars, { op: 'true' }, cmp('le', cmp('le', v('x'), c(1)), c(1))));
  assert.deepEqual([typeError.status, typeError.code, typeError.path], ['unsupported', 'TYPE_ERROR', '$.post.args[0]']);
  const intAsBool = checkClaim(claim(vars, v('x'), { op: 'true' }));
  assert.equal(intAsBool.code, 'TYPE_ERROR');
  assert.equal(checkClaim(claim([{ name: 'result', lo: 0, hi: 1 }], { op: 'true' }, { op: 'true' })).code, 'INVALID_IDENTIFIER');
  assert.equal(checkClaim(claim(vars, { op: 'true' }, cmp('le', v('x'), { op: 'const', value: 9 }))).code, 'INVALID_CONSTANT');
  assert.equal(checkClaim(claim(vars, { op: 'true' }, cmp('le', v('z'), c(1)))).code, 'UNDECLARED_VARIABLE');
  const big = [{ name: 'x', lo: 0, hi: 1000 }, { name: 'y', lo: 0, hi: 1000 }];
  assert.equal(checkClaim(claim(big, { op: 'true' }, cmp('le', v('x'), c(1000)))).code, 'DOMAIN_TOO_LARGE');
  assert.equal(checkClaim({ ...claim(vars, { op: 'true' }, { op: 'true' }), semantics: 'wrapping-u8/1' }).code, 'UNSUPPORTED_SEMANTICS');
  let deep = cmp('le', v('x'), c(1));
  for (let i = 0; i < 40; i++) deep = { op: 'and', args: [deep] };
  assert.equal(checkClaim(claim(vars, { op: 'true' }, deep)).code, 'EXPRESSION_TOO_DEEP');
});

test('lowering moves every term left and every constant right', () => {
  const node = cmp('le', add(v('x'), c(3)), { op: 'scale', factor: '2', arg: v('y') });
  assert.deepEqual(lowerComparison(node), { op: 'le', terms: { x: '1', y: '-2' }, bound: '-3' });
  const obligations = buildObligations(validateClaim(corpus.cancellation.claim));
  assert.deepEqual(obligations.map(o => o.negatedAs), ['lt', 'gt']);
  assert.deepEqual(obligations[0].formula.atoms.at(-1), { op: 'lt', terms: {}, bound: '0' });
});

test('a bogus or failing prover cannot admit a true claim', () => {
  const input = corpus.integerCut.claim;
  const bogus = () => ({ status: 'proved', proof: { version: PROOF_VERSION, steps: [
    { id: 's0', rule: 'assume', index: 0, conclusion: { terms: { x: '-1' }, bound: '20' } },
    { id: 's1', rule: 'contradiction', premise: 's0' },
  ] } });
  const out = checkClaim(input, { prover: bogus });
  assert.equal(out.status, 'inconclusive');
  assert.equal(out.cause, 'NO_CHECKED_CERTIFICATE');
  assert.equal(out.obligations[0].checkerCode, 'NOT_A_CONTRADICTION');
  assert.equal(out.certificate.status, 'blocked');

  const holey = () => ({ status: 'proved', proof: { version: PROOF_VERSION, steps: [{ id: 's0', rule: 'hole', premise: 's0' }] } });
  assert.equal(checkClaim(input, { prover: holey }).obligations[0].checkerCode, 'UNSUPPORTED_RULE');

  const throwing = () => { throw new Error('prover crashed'); };
  const crashed = checkClaim(input, { prover: throwing });
  assert.equal(crashed.status, 'inconclusive');
  assert.equal(crashed.obligations[0].prover, 'gave-up');
});
