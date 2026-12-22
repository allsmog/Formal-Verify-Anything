import test from 'node:test';
import assert from 'node:assert/strict';
import { compareContracts, validateContract } from '../src/experiments/finite/contract-diff.mjs';
import { build, contract, queueContracts } from '../src/experiments/finite/fixtures.mjs';

const { v, c, cmp } = build;
const kinds = (out) => out.findings.map(f => f.kind);
const twice = (name) => cmp('eq', v('result'), { op: 'scale', factor: '2', arg: v(name) });

test('an identical contract is unchanged and still never auto-approved', () => {
  const out = compareContracts(contract(), contract());
  assert.equal(out.status, 'unchanged');
  assert.equal(out.decision, 'no-change');
  assert.equal(out.autoApprove, false);
  assert.deepEqual(out.fieldDiff, []);
  const reordered = compareContracts(contract({ assumptions: ['b', 'a'] }), contract({ assumptions: ['a', 'b'] }));
  assert.equal(reordered.status, 'unchanged', 'assumptions are an unordered set');
});

test('a narrowed domain is a blocking finding with the first dropped input', () => {
  const out = compareContracts(contract(), contract({ vars: [{ name: 'x', lo: 0, hi: 5 }] }));
  assert.equal(out.status, 'changed');
  assert.equal(out.decision, 'review-required');
  assert.equal(out.blocking, true);
  assert.deepEqual(out.findings, [{ kind: 'NARROWED_DOMAIN', severity: 'blocking', count: 5, example: { inputs: { x: 6 } } }]);
  assert.deepEqual(out.fieldDiff, [{ path: '$.vars[0].hi', change: 'modified' }]);
});

test('a hidden exception is a blocking finding with a concrete error outcome', () => {
  const out = compareContracts(contract(), contract({ errors: [{ code: 'OVERFLOW', when: cmp('ge', v('x'), c(8)) }] }));
  assert.deepEqual(out.findings, [{ kind: 'HIDDEN_EXCEPTION', severity: 'blocking', count: 3,
    example: { inputs: { x: 8 }, outcome: { tag: 'error', code: 'OVERFLOW' } } }]);
  assert.equal(out.autoApprove, false);
});

test('the queue proposal allows active = 6, which the base forbids', () => {
  const { base, proposal } = queueContracts();
  const out = compareContracts(base, proposal);
  assert.deepEqual(kinds(out), ['WEAKER_RESULT']);
  assert.deepEqual(out.findings[0].example, { inputs: { active: 0 }, outcome: { tag: 'ok', value: 6 } });
  assert.equal(out.findings[0].count, 6);
  assert.deepEqual(out.fieldDiff.map(d => d.path), ['$.ok.args[1].args[1].value', '$.result.hi']);
  assert.deepEqual(out.positiveExample, { inputs: { active: 0 }, outcome: { tag: 'ok', value: 0 } });
});

test('a stronger contract has no blocking finding but still needs review', () => {
  const { base } = queueContracts();
  const stronger = { ...structuredClone(base), ok: { op: 'and', args: [cmp('ge', v('result'), v('active')), cmp('le', v('result'), c(4))] } };
  const out = compareContracts(base, stronger);
  assert.equal(out.status, 'changed');
  assert.equal(out.decision, 'review-required');
  assert.equal(out.blocking, false);
  assert.deepEqual(out.findings, []);
});

test('removing an error case and adding an assumption prompt review', () => {
  const { base } = queueContracts();
  const removed = compareContracts(base, { ...structuredClone(base), errors: [] });
  assert.deepEqual(removed.findings, [{ kind: 'ERROR_CASE_REMOVED', severity: 'review', count: 1,
    example: { inputs: { active: 5 }, outcome: { tag: 'error', code: 'FULL' } } }]);
  assert.equal(removed.blocking, false);
  const assumed = compareContracts(contract(), contract({ assumptions: ['Callers never pass values above eight'] }));
  assert.deepEqual(kinds(assumed), ['ASSUMPTION_ADDED']);
  assert.equal(assumed.decision, 'review-required');
});

test('a vacuous or unrealizable replacement is flagged', () => {
  const vacuous = compareContracts(contract(), contract({ pre: cmp('le', v('x'), c(-1)) }));
  assert.deepEqual(kinds(vacuous), ['STRONGER_PRECONDITION', 'VACUOUS']);
  assert.equal(vacuous.findings[0].count, 11);
  assert.equal(vacuous.positiveExample, null);
  const impossible = compareContracts(contract(), contract({ ok: null }));
  assert.deepEqual(kinds(impossible), ['VACUOUS', 'UNREALIZABLE_POSTCONDITION']);
});

test('a wording edit creates a new identity without semantic findings', () => {
  const out = compareContracts(contract(), contract({ question: 'Is doubling exact on 0..10?' }));
  assert.equal(out.status, 'changed');
  assert.notEqual(out.oldSha256, out.newSha256);
  assert.deepEqual(out.fieldDiff, [{ path: '$.question', change: 'modified' }]);
  assert.deepEqual(out.findings, []);
  assert.equal(out.decision, 'review-required');
});

test('incomparable inputs or observers are unknown and block reuse', () => {
  const renamed = compareContracts(contract(), contract({ vars: [{ name: 'y', lo: 0, hi: 10 }], ok: twice('y') }));
  assert.deepEqual([renamed.status, renamed.reason, renamed.blocking], ['unknown', 'INCOMPARABLE_INPUTS', true]);
  const observer = compareContracts(contract(), contract({ observer: 'bytes/1' }));
  assert.equal(observer.reason, 'INCOMPARABLE_OBSERVERS');
  const wide = compareContracts(contract(), contract({ vars: [{ name: 'x', lo: 0, hi: 200000 }], result: { lo: 0, hi: 400000 } }));
  assert.equal(wide.reason, 'DOMAIN_TOO_LARGE');
});

test('contract readers are closed and validate every expression', () => {
  assert.throws(() => validateContract({ ...contract(), extra: 1 }), { code: 'UNKNOWN_FIELD' });
  assert.throws(() => validateContract(contract({ pre: cmp('le', v('result'), c(1)) })), { code: 'UNDECLARED_VARIABLE' });
  assert.throws(() => validateContract(contract({ errors: [{ code: 'bad', when: { op: 'true' } }] })), { code: 'INVALID_SHAPE' });
  assert.throws(() => validateContract(contract({ errors: [{ code: 'E', when: { op: 'true' } }, { code: 'E', when: { op: 'true' } }] })), { code: 'DUPLICATE_ERROR_CODE' });
  assert.throws(() => validateContract(contract({ assumptions: ['a', 'a'] })), { code: 'DUPLICATE_SET_MEMBER' });
  assert.throws(() => validateContract(contract({ ok: cmp('le', { op: 'mul', args: [v('x'), v('result')] }, c(1)) })), { code: 'UNSUPPORTED_OPERATOR' });
  assert.throws(() => compareContracts(contract(), { ...contract(), version: 'fva.pilot.finite-contract/2' }), { code: 'UNSUPPORTED_VERSION' });
});
