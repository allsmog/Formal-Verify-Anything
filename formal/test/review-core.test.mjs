import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { canonicalBytes, canonicalize, digestObject, parseStrictJson, sha256Hex } from '../src/review/canonical.mjs';
import { decodeObject } from '../src/review/schema.mjs';
import { explore, replayTrace, checkCertificate, runFiniteCheck } from '../src/review/finite.mjs';
import { buildContract, buildRequest, buildSubject, compareContracts, compareInvariants, POLICY } from '../src/review/requests.mjs';
import { computeComparison, runClaim } from '../src/review/service.mjs';
import { evaluateClaim, combineDecisions } from '../src/review/policy.mjs';
import { resolveApproval, assertTrustOutside } from '../src/review/approvals.mjs';
import { safeText } from '../src/review/errors.mjs';

const fixture = JSON.parse(readFileSync(new URL('../../benchmarks/software/oracles/queue-vectors.json', import.meta.url), 'utf8'));
const vector = (id) => fixture.vectors.find(item => item.id === id);

function memTarget(model, invariant, { repository = 'test.repo', entry = 'queue', origin = 'local' } = {}) {
  const modelBytes = canonicalBytes(model), invariantBytes = canonicalBytes(invariant);
  return { kind: 'memory', origin, label: 'memory', repository, entry, propertyId: 'queue.capacity', question: null,
    model, modelSha256: digestObject(model), proposedInvariant: invariant,
    closure: { version: 'fva.review.closure/1', unresolved: [], excluded: [], entries: [
      { path: 'queue.invariant.json', role: 'invariant', executable: false, bytes: invariantBytes.length, sha256: sha256Hex(invariantBytes) },
      { path: 'queue.model.json', role: 'model', executable: false, bytes: modelBytes.length, sha256: sha256Hex(modelBytes) }] },
    files: new Map([['queue.invariant.json', invariantBytes], ['queue.model.json', modelBytes]]) };
}

const expectCode = (fn, code) => assert.throws(fn, error => error.code === code, `expected ${code}`);

test('canonical digests reproduce every design vector', () => {
  for (const item of fixture.vectors) {
    assert.equal(digestObject(item.model), item.modelSha256, `${item.id} model`);
    assert.equal(digestObject(item.invariant), item.invariantSha256, `${item.id} invariant`);
  }
  assert.equal(canonicalize({ b: 1, a: [true, null, 'x'] }), '{"a":[true,null,"x"],"b":1}');
});

test('strict JSON parser rejects ambiguous and unsafe input', () => {
  assert.deepEqual(parseStrictJson('{"a":{"b":[1,2]}}'), { a: { b: [1, 2] } });
  for (const text of ['{"a":1,"a":2}', '{"x":{"a":1,"a":1}}', '{"a":1.5}', '{"a":1e3}', '{"a":9007199254740993}', '{"a":-0}',
    '"\\ud800"', '{"a":1} x', '{"a":1,}', '[1,]', "{'a':1}", '{"__proto__":{}}', '\ufeff{}', '{"a":"\u0001"}', 'NaN', '']) {
    expectCode(() => parseStrictJson(text), 'INVALID_JSON');
  }
  expectCode(() => parseStrictJson(Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d])), 'INVALID_UTF8');
  expectCode(() => parseStrictJson(`${'['.repeat(65)}${']'.repeat(65)}`), 'INVALID_JSON');
  assert.doesNotThrow(() => parseStrictJson(`${'['.repeat(64)}${']'.repeat(64)}`));
});

test('closed schemas reject extra, missing and malformed fields', () => {
  const model = vector('base').model;
  assert.doesNotThrow(() => decodeObject(model, 'queue.model/1'));
  expectCode(() => decodeObject({ ...model, code: 'x' }, 'queue.model/1'), 'UNKNOWN_FIELD');
  const { guard: _guard, ...missing } = model;
  expectCode(() => decodeObject(missing, 'queue.model/1'), 'MISSING_FIELD');
  expectCode(() => decodeObject({ ...model, guard: 'ge' }, 'queue.model/1'), 'SCHEMA_VIOLATION');
  expectCode(() => decodeObject({ ...model, capacity: -1 }, 'queue.model/1'), 'SCHEMA_VIOLATION');
  expectCode(() => decodeObject({ ...model, version: 'queue.model/9' }), 'UNSUPPORTED_VERSION');
  expectCode(() => decodeObject({ ...vector('base').invariant, lower: 3, upper: 2 }), 'VACUOUS_INVARIANT');
});

test('finite exploration matches every vector exactly', () => {
  for (const item of fixture.vectors) {
    const outcome = explore(item.model, item.invariant);
    assert.equal(outcome.result, item.expected.result, item.id);
    if (item.expected.result === 'established') {
      assert.deepEqual([...outcome.states].sort((a, b) => a - b), item.expected.states, item.id);
      assert.deepEqual(outcome.transitions, item.expected.transitions, item.id);
      assert.equal(outcome.edgeCount, item.expected.edgeCount, item.id);
    } else {
      assert.deepEqual(outcome.trace.actions, item.expected.trace, item.id);
      assert.equal(outcome.trace.final, item.expected.final, item.id);
      assert.equal(replayTrace(item.model, item.invariant, outcome.trace).ok, true, item.id);
    }
    const full = runFiniteCheck(item.model, item.invariant);
    assert.equal(full.result, item.expected.result, `${item.id} with independent check`);
  }
});

test('exploration limits leave partial coverage explicit', () => {
  const outcome = runFiniteCheck(vector('base').model, vector('base').invariant, { maxStates: 3, maxEdges: 100 });
  assert.equal(outcome.result, 'inconclusive');
  assert.equal(outcome.native.cause, 'PARTIAL_COVERAGE');
});

test('certificate checker rejects missing, swapped, unreachable and violating states', () => {
  const { model, invariant } = vector('base');
  const good = runFiniteCheck(model, invariant).evidence;
  assert.equal(checkCertificate(model, invariant, good).ok, true);
  const dropped = { ...good, transitions: good.transitions.slice(1), edgeCount: good.edgeCount - 1 };
  assert.equal(checkCertificate(model, invariant, dropped).ok, false);
  const swapped = { ...good, transitions: [...good.transitions.slice(1), { from: 0, action: 'finish', to: 1 }] };
  assert.equal(checkCertificate(model, invariant, swapped).ok, false, 'same count, wrong edge');
  const wrongCount = { ...good, edgeCount: 11 };
  assert.equal(checkCertificate(model, invariant, wrongCount).ok, false);
  const extraState = { ...good, states: [...good.states, 9] };
  assert.equal(checkCertificate(model, invariant, extraState).ok, false);
  const stricter = { ...invariant, upper: 4 };
  assert.equal(checkCertificate(model, stricter, good).ok, false);
  const noInitial = { ...good, states: good.states.filter(state => state !== 0) };
  assert.equal(checkCertificate(model, invariant, noInitial).ok, false);
});

test('trace replay rejects tampered counterexamples', () => {
  const { model, invariant } = vector('guard-edit');
  const trace = explore(model, invariant).trace;
  assert.equal(replayTrace(model, invariant, trace).ok, true);
  assert.equal(replayTrace(vector('base').model, invariant, trace).ok, false, 'strict guard cannot admit at 5');
  assert.equal(replayTrace(model, invariant, { ...trace, final: 5 }).ok, false);
  assert.equal(replayTrace(model, invariant, { states: [0, 1], actions: ['admit'], final: 1 }).ok, false, 'final state must violate');
  assert.equal(replayTrace(model, invariant, { states: [0, 2], actions: ['admit'], final: 2 }).ok, false);
});

test('contract comparison distinguishes weaker, stronger and same promises', () => {
  const base = vector('base').invariant;
  assert.deepEqual(compareInvariants(base, vector('weakened').invariant), { relation: 'weaker', weakerAt: 6, strongerAt: null, satisfiable: true, positiveExample: 0 });
  assert.equal(compareInvariants(base, vector('stricter').invariant).relation, 'stronger');
  assert.equal(compareInvariants(base, vector('stricter').invariant).strongerAt, 5);
  assert.equal(compareInvariants(base, { ...base, lower: 1, upper: 6 }).relation, 'incomparable');
  const c = buildContract(base);
  assert.equal(compareContracts(c, base, buildContract(base), base).status, 'same');
  assert.equal(compareContracts(c, base, buildContract(base, { question: 'Reworded?' }), base).status, 'wording-changed');
  const weak = compareContracts(c, base, buildContract(vector('weakened').invariant), vector('weakened').invariant);
  assert.equal(weak.status, 'weaker');
  assert.ok(weak.changes.some(change => change.path === 'bounds.upper'));
});

test('FVA-004: a weaker bound yields a new contract and request that the old approval does not cover', () => {
  const base = buildContract(vector('base').invariant);
  const weak = buildContract(vector('weakened').invariant);
  assert.notEqual(digestObject(base), digestObject(weak));
  const subject = buildSubject({ repository: 'r', entry: 'e', modelSha256: vector('base').modelSha256, closureSha256: 'a'.repeat(64) });
  assert.notEqual(buildRequest(base, subject).requestSha256, buildRequest(weak, subject).requestSha256);
  assert.equal(buildRequest(base, subject).requestSha256, buildRequest(base, subject).requestSha256, 'identity is deterministic');
  const trust = { approvals: [{ version: 'fva.review.approval/1', approvalId: 'a1', repository: 'r', propertyId: 'queue.capacity', entry: 'e',
    contractSha256: digestObject(base), policySha256: digestObject(POLICY), scope: 'model', reviewer: 'alice', selfReview: false,
    issuedAt: '2026-01-01T00:00:00Z', expiresAt: null, revocationId: 'rev-1' }], revoked: new Set(), problems: [] };
  const now = new Date('2026-12-17T00:00:00Z');
  const query = (contract) => ({ repository: 'r', propertyId: 'queue.capacity', entry: 'e', contractSha256: digestObject(contract),
    policySha256: digestObject(POLICY), scope: 'model', now });
  assert.equal(resolveApproval(trust, query(base)).status, 'approved');
  assert.equal(resolveApproval(trust, query(weak)).status, 'pending');
});

test('approvals: revocation, expiry, clock and scope', () => {
  const base = buildContract(vector('base').invariant);
  const record = { version: 'fva.review.approval/1', approvalId: 'a1', repository: 'r', propertyId: 'queue.capacity', entry: 'e',
    contractSha256: digestObject(base), policySha256: digestObject(POLICY), scope: 'model', reviewer: 'alice', selfReview: true,
    issuedAt: '2026-01-01T00:00:00Z', expiresAt: '2026-06-01T00:00:00Z', revocationId: 'rev-1' };
  const query = { repository: 'r', propertyId: 'queue.capacity', entry: 'e', contractSha256: digestObject(base), policySha256: digestObject(POLICY), scope: 'model' };
  const trust = (revoked = []) => ({ approvals: [record], revoked: new Set(revoked), problems: [] });
  assert.deepEqual(resolveApproval(trust(), { ...query, now: new Date('2026-03-01T00:00:00Z') }).reasons, ['SELF_REVIEW']);
  assert.equal(resolveApproval(trust(), { ...query, now: new Date('2026-07-01T00:00:00Z') }).reasons[0], 'APPROVAL_EXPIRED');
  assert.equal(resolveApproval(trust(), { ...query, now: new Date('2025-07-01T00:00:00Z') }).status, 'pending');
  assert.equal(resolveApproval(trust(), { ...query, now: null }).reasons[0], 'CLOCK_UNAVAILABLE');
  assert.equal(resolveApproval(trust(['rev-1']), { ...query, now: new Date('2026-03-01T00:00:00Z') }).status, 'revoked');
  assert.equal(resolveApproval(trust(), { ...query, scope: 'program', now: new Date('2026-03-01T00:00:00Z') }).status, 'pending');
  assert.equal(resolveApproval(null, { ...query, now: new Date() }).status, 'pending');
  expectCode(() => assertTrustOutside('/work/repo/.trust', ['/work/repo']), 'TRUST_IN_CHECKOUT');
  expectCode(() => assertTrustOutside('/work', ['/work/repo']), 'TRUST_IN_CHECKOUT');
  assert.doesNotThrow(() => assertTrustOutside('/home/u/.local/share/fva/trust', ['/work/repo']));
});

test('compare vectors: changed guard vs weakened contract vs restored', () => {
  const baseVector = vector('base');
  const contract = buildContract(baseVector.invariant);
  const baseTarget = memTarget(baseVector.model, baseVector.invariant);
  const baseClaim = runClaim(baseTarget, contract, baseVector.invariant);
  const base = { contract, contractSha256: digestObject(contract), invariant: baseVector.invariant, subject: baseClaim.subject,
    request: baseClaim.request, requestSha256: baseClaim.requestSha256, closure: baseTarget.closure, model: baseVector.model };
  for (const expected of fixture.compare) {
    const candidate = vector(expected.candidate);
    const head = memTarget(candidate.model, candidate.invariant);
    const comparison = computeComparison(base, head);
    assert.equal(comparison.freshness, expected.freshness, expected.candidate);
    assert.equal(comparison.proposal.status === 'same' ? 'same' : 'pending', expected.contract, expected.candidate);
    const against = runClaim(head, contract, baseVector.invariant);
    assert.equal(against.receipt.result, expected.againstBase, expected.candidate);
    if (expected.proposed) {
      const proposed = runClaim(head, buildContract(candidate.invariant), candidate.invariant);
      assert.equal(proposed.receipt.result, expected.proposed);
      assert.equal(comparison.proposal.status, 'weaker');
      assert.equal(comparison.proposal.semantic.weakerAt, 6);
      assert.ok(comparison.reasons.includes('CONTRACT_WEAKENED'));
    }
    if (expected.candidate === 'guard-edit') {
      assert.deepEqual(comparison.modelChanges.map(change => change.text), ['guard changed from < to <=']);
      assert.ok(!comparison.reasons.includes('CONTRACT_WEAKENED'), 'a guard edit is not a contract change');
    }
    if (expected.candidate === 'restored') {
      assert.equal(against.requestSha256, baseClaim.requestSha256, 'identical input digests');
      assert.notEqual(against.receipt.runId, baseClaim.receipt.runId, 'distinct run ID');
    }
  }
});

const SHA = (c) => c.repeat(64);
const receipt = (result, extra = {}) => ({ requestSha256: SHA('a'), result, basis: result === 'refuted' ? 'counterexample' : 'exhaustion', gaps: [], ...extra });
const ev = (sha, result, extra = {}) => ({ receiptSha256: SHA(sha), receipt: receipt(result, extra.receipt), origin: 'local', checkedHere: true,
  artifactsVerified: true, coverage: 'finite-exhaustive', scope: 'model', replay: 'none', ...extra, ...(extra.receipt ? { receipt: receipt(result, extra.receipt) } : {}) });

test('policy follows the decision table', () => {
  const contract = buildContract(vector('base').invariant);
  const contractSha256 = digestObject(contract);
  const approved = { status: 'approved', reasons: [] };
  const pending = { status: 'pending', reasons: ['REVIEW_PENDING'] };
  const run = (evidence, extra = {}) => evaluateClaim({ contract, contractSha256, targetSha256: SHA('a'), approval: approved, evidence, ...extra }).view;

  assert.equal(run([ev('1', 'established')]).decision, 'pass');
  const scheduler = run([ev('1', 'established')], { requiredScope: 'program' });
  assert.equal(scheduler.decision, 'hold');
  assert.ok(scheduler.reasons.includes('SCOPE_MISMATCH'));
  assert.ok(scheduler.missing[0].startsWith('correspondence'));
  const stale = run([ev('1', 'established')], { targetSha256: SHA('b') });
  assert.equal(stale.decision, 'hold');
  assert.equal(stale.freshness, 'stale');
  assert.equal(run([ev('1', 'refuted')]).decision, 'fail');
  assert.equal(run([ev('1', 'refuted')], { approval: pending }).decision, 'hold', 'refutation of an unapproved draft does not fail the gate');
  assert.equal(run([ev('1', 'refuted')], { requiredScope: 'program' }).decision, 'hold', 'a model trace is not an implementation refutation');
  for (const result of ['inconclusive', 'unsupported']) assert.equal(run([ev('1', result)]).decision, 'hold');
  assert.equal(run([ev('1', 'established', { coverage: 'bounded' })]).decision, 'hold');
  assert.ok(run([ev('1', 'established', { coverage: 'bounded' })]).reasons.includes('PARTIAL_COVERAGE'));
  const imported = run([ev('1', 'established', { origin: 'external', checkedHere: false })]);
  assert.equal(imported.decision, 'hold');
  assert.ok(imported.reasons.includes('UNVERIFIED_IMPORT'));
  assert.equal(run([ev('1', 'established', { origin: 'fixture' })]).decision, 'hold');
  assert.equal(run([ev('1', 'established', { artifactsVerified: false })]).decision, 'hold');
  assert.equal(run([ev('1', 'established', { receipt: { gaps: ['closure unresolved'] } })]).decision, 'hold');
  assert.equal(run([ev('1', 'established')], { approval: pending }).decision, 'hold');
  assert.equal(run([]).decision, 'hold');
  const changed = run([ev('1', 'established')], { expectedContractSha256: SHA('c') });
  assert.equal(changed.decision, 'hold');
  assert.ok(changed.reasons.includes('CONTRACT_CHANGED'));
});

test('FVA-025: an exact-subject contradiction is disputed and retains both records', () => {
  const contract = buildContract(vector('base').invariant);
  const { view, details } = evaluateClaim({ contract, contractSha256: digestObject(contract), targetSha256: SHA('a'),
    approval: { status: 'approved', reasons: [] }, evidence: [ev('1', 'established'), ev('2', 'refuted')] });
  assert.equal(view.decision, 'disputed');
  assert.deepEqual(view.evidence, [SHA('1'), SHA('2')]);
  assert.deepEqual(details.find(item => item.code === 'EVIDENCE_CONFLICT').evidence, [SHA('1'), SHA('2')]);
  const order = evaluateClaim({ contract, contractSha256: digestObject(contract), targetSha256: SHA('a'),
    approval: { status: 'approved', reasons: [] }, evidence: [ev('2', 'refuted'), ev('1', 'established'), ev('3', 'established')] }).view;
  assert.equal(order.decision, 'disputed', 'counts and order never resolve a conflict');
  const unadmitted = evaluateClaim({ contract, contractSha256: digestObject(contract), targetSha256: SHA('a'),
    approval: { status: 'approved', reasons: [] }, evidence: [ev('1', 'established'), ev('2', 'refuted', { origin: 'external', checkedHere: false })] }).view;
  assert.equal(unadmitted.decision, 'pass', 'an unchecked import cannot create a dispute');
  const diverged = evaluateClaim({ contract, contractSha256: digestObject(contract), targetSha256: SHA('a'),
    approval: { status: 'approved', reasons: [] }, evidence: [ev('1', 'established', { replay: 'diverged' })] }).view;
  assert.equal(diverged.decision, 'disputed');
  assert.ok(diverged.reasons.includes('REPLAY_DIVERGED'));
});

test('combining decisions uses priority and never lets optional rows hide required ones', () => {
  const row = (decision, required = true) => ({ required, view: { decision, reasons: [decision.toUpperCase()] } });
  assert.equal(combineDecisions([]).decision, 'hold');
  assert.equal(combineDecisions([row('pass', false)]).decision, 'hold');
  assert.equal(combineDecisions([row('pass'), row('pass')]).decision, 'pass');
  assert.equal(combineDecisions([row('pass'), row('hold')]).decision, 'hold');
  assert.equal(combineDecisions([row('fail'), row('hold')]).decision, 'fail');
  assert.equal(combineDecisions([row('fail'), row('disputed')]).decision, 'disputed');
  assert.equal(combineDecisions([row('fail'), row('pass', false)]).decision, 'fail');
});

test('import boundaries: review modules never spawn, fetch or load Lean and provider code', () => {
  const dir = new URL('../src/review/', import.meta.url);
  const files = ['canonical', 'schema', 'errors', 'bundle', 'scope', 'requests', 'finite', 'policy', 'approvals', 'service', 'render', 'cli', 'demo-data', 'index'];
  for (const name of files) {
    const source = readFileSync(new URL(`${name}.mjs`, dir), 'utf8');
    for (const forbidden of ['child_process', 'compiler.mjs', 'lean-session', 'engine.mjs', 'mcp-server', 'node:http', 'node:https', 'node:net', 'fetch(', 'eval(', 'new Function', 'node:vm', 'worker_threads']) {
      assert.ok(!source.includes(forbidden), `${name}.mjs must not use ${forbidden}`);
    }
  }
  for (const name of ['bundle', 'canonical', 'schema', 'policy', 'render']) {
    const source = readFileSync(new URL(`${name}.mjs`, dir), 'utf8');
    assert.ok(!source.includes("from './finite.mjs'") && !source.includes("from './service.mjs'"), `${name}.mjs stays independent of providers`);
  }
  assert.ok(!readFileSync(new URL('policy.mjs', dir), 'utf8').includes('node:'), 'policy is pure');
});

test('a mocked provider claiming pass fails schema validation', () => {
  const sha = 'a'.repeat(64);
  const receipt = { version: 'fva.review.receipt/1', requestSha256: sha, runId: 'r1', parentReceiptSha256: null, providerId: 'mock',
    nativeStatus: 'ok', result: 'established', basis: 'exhaustion', artifacts: [], obligationsSha256: sha, assumptionsUsed: [], gaps: [],
    trustedComponents: [], checksSha256: sha, usageSha256: sha, provenanceSha256: sha };
  assert.doesNotThrow(() => decodeObject(receipt, 'fva.review.receipt/1'));
  expectCode(() => decodeObject({ ...receipt, result: 'pass' }, 'fva.review.receipt/1'), 'SCHEMA_VIOLATION');
  expectCode(() => decodeObject({ ...receipt, decision: 'pass' }, 'fva.review.receipt/1'), 'UNKNOWN_FIELD');
});

test('untrusted text is neutralized before display', () => {
  assert.equal(safeText('ok\u001b[31mred\u001b[0m'), 'okred');
  assert.equal(safeText('a\u202eb\u0007c'), 'a?b?c');
  assert.ok(safeText('x'.repeat(600)).endsWith('[truncated]'));
});
