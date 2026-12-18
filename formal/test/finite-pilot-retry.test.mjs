import test from 'node:test';
import assert from 'node:assert/strict';
import {
  checkSafety, checkLiveness, checkCertificate, replaySafetyTrace, replayLasso, validateModel, validateProperty,
  findFairComponent, fairSubsetSearch, enumerateIndependently,
} from '../src/experiments/finite/retry.mjs';
import { retryModel, safety, liveness } from '../src/experiments/finite/fixtures.mjs';

const WF = (action) => ({ action, kind: 'weak' });
const SF = (action) => ({ action, kind: 'strong' });
const S = (applied, seen) => ({ applied, seen });

test('durable deduplication visits two states and four transitions and is established', () => {
  const out = checkSafety(retryModel(), safety(1));
  assert.equal(out.result, 'established');
  assert.equal(out.basis, 'exhaustion');
  assert.equal(out.coverage, 'complete');
  assert.equal(out.scope, 'complete-instance');
  assert.deepEqual(out.counts, { states: 2, transitions: 4, filteredEdges: 0, deadlocks: 0 });
  assert.deepEqual(out.evidence.states, ['0:0', '1:1']);
  assert.deepEqual(out.evidence.transitions, [
    ['0:0', 'deliver', '1:1'], ['0:0', 'restart', '0:0'], ['1:1', 'deliver', '1:1'], ['1:1', 'restart', '1:1'],
  ]);
  assert.ok(out.checks.some(check => check.outcome === 'certificate-valid'));
  assert.equal(out.liveness, 'not-checked', 'a safety run never carries a liveness verdict');
  assert.match(out.assumptions.join('\n'), /durability is an assumption/);
});

test('volatile deduplication is refuted by deliver, restart, deliver and the trace replays', () => {
  const out = checkSafety(retryModel({ dedup: 'volatile' }), safety(1));
  assert.equal(out.result, 'refuted');
  assert.equal(out.basis, 'counterexample');
  assert.deepEqual(out.evidence.actions, ['deliver', 'restart', 'deliver']);
  assert.deepEqual(out.evidence.states, [S(0, false), S(1, true), S(1, false), S(2, true)]);
  assert.ok(out.checks.some(check => check.outcome === 'replayed'));
});

test('a state filter limits the claim to the filtered instance and is checked independently', () => {
  const model = retryModel({ dedup: 'volatile', filter: { maxApplied: 2 } });
  const out = checkSafety(model, safety(3));
  assert.equal(out.result, 'established');
  assert.equal(out.coverage, 'filtered');
  assert.equal(out.scope, 'filtered-instance');
  assert.deepEqual(out.counts, { states: 5, transitions: 9, filteredEdges: 1, deadlocks: 0 });
  assert.deepEqual(out.evidence.filteredEdges, [['2:0', 'deliver', '3:1']]);
  assert.match(out.assumptions.join('\n'), /applied > 2 are filtered/);
});

test('the filter never hides a violation one step outside it', () => {
  const out = checkSafety(retryModel({ dedup: 'volatile', filter: { maxApplied: 2 } }), safety(2));
  assert.equal(out.result, 'refuted');
  assert.deepEqual(out.evidence.actions, ['deliver', 'restart', 'deliver', 'restart', 'deliver']);
  assert.deepEqual(out.evidence.states.at(-1), S(3, true));
});

test('tampered certificates are rejected even when the edge count is unchanged', () => {
  const model = validateModel(retryModel());
  const property = validateProperty(safety(1));
  const good = checkSafety(model, property).evidence;
  assert.deepEqual(checkCertificate(model, property, good), { ok: true });

  const swapped = structuredClone(good);
  swapped.transitions[3] = ['1:1', 'restart', '0:0'];
  assert.equal(swapped.edgeCount, good.edgeCount);
  assert.match(checkCertificate(model, property, swapped).reason, /transition set differs/);

  const missingState = structuredClone(good);
  missingState.states = ['0:0'];
  assert.match(checkCertificate(model, property, missingState).reason, /state set differs/);

  const filteredModel = validateModel(retryModel({ dedup: 'volatile', filter: { maxApplied: 2 } }));
  const filteredProperty = validateProperty(safety(3));
  const relabeled = structuredClone(checkSafety(filteredModel, filteredProperty).evidence);
  relabeled.coverage = 'complete';
  assert.match(checkCertificate(filteredModel, filteredProperty, relabeled).reason, /coverage must be filtered/);

  const dropped = structuredClone(checkSafety(filteredModel, filteredProperty).evidence);
  dropped.filteredEdges = [];
  dropped.edgeCount -= 1;
  assert.match(checkCertificate(filteredModel, filteredProperty, dropped).reason, /filtered edge set differs/);
});

test('trace replay rejects wrong actions and expansion of filtered states', () => {
  const model = validateModel(retryModel({ dedup: 'volatile' }));
  const property = validateProperty(safety(1));
  const trace = structuredClone(checkSafety(model, property).evidence);
  trace.actions[1] = 'deliver';
  assert.match(replaySafetyTrace(model, property, trace).reason, /state mismatch after step 2/);

  const filtered = validateModel(retryModel({ dedup: 'volatile', filter: { maxApplied: 1 } }));
  const wide = validateProperty(safety(2));
  const through = {
    states: [S(0, false), S(1, true), S(1, false), S(2, true), S(2, false), S(3, true)],
    actions: ['deliver', 'restart', 'deliver', 'restart', 'deliver'],
  };
  assert.match(replaySafetyTrace(filtered, wide, through).reason, /expands a filtered state at step 4/);
  assert.equal(replaySafetyTrace(model, property, { states: [S(0, false)], actions: ['deliver'] }).ok, false);
});

test('exploration limits leave partial coverage inconclusive', () => {
  const out = checkSafety(retryModel({ dedup: 'volatile' }), safety(64), { maxStates: 10 });
  assert.equal(out.result, 'inconclusive');
  assert.equal(out.cause, 'PARTIAL_COVERAGE');
  assert.equal(out.coverage, 'not-exhausted');
});

test('progress fails without fairness because the initial state may stutter forever', () => {
  const out = checkLiveness(retryModel(), liveness(1));
  assert.equal(out.result, 'refuted');
  assert.deepEqual(out.evidence.prefix.actions, []);
  assert.deepEqual(out.evidence.cycle.actions, ['stutter']);
  assert.match(out.assumptions.join('\n'), /no fairness/);
  assert.ok(out.checks.some(check => check.mode === 'lasso-replay' && check.outcome === 'replayed'));
});

test('weak fairness on deliver establishes progress and both fairness algorithms agree', () => {
  const out = checkLiveness(retryModel({ fairness: [WF('deliver')] }), liveness(1));
  assert.equal(out.result, 'established');
  assert.deepEqual(out.evidence.nonGoalStates, ['0:0']);
  assert.ok(out.checks.some(check => check.engine === 'fva.pilot.fairness.subsets' && check.outcome === 'no-fair-cycle'));
});

test('fairness on a stuttering action does not help: restart never changes durable state', () => {
  const out = checkLiveness(retryModel({ fairness: [WF('restart')] }), liveness(1));
  assert.equal(out.result, 'refuted');
});

test('volatile memory under fair delivery can stall after one effect, and fair restarts force a duplicate', () => {
  const stall = checkLiveness(retryModel({ dedup: 'volatile', fairness: [WF('deliver')] }), liveness(2));
  assert.equal(stall.result, 'refuted');
  assert.deepEqual(stall.evidence.prefix.actions, ['deliver']);
  assert.deepEqual(stall.evidence.cycle.states[0], S(1, true));

  const duplicate = checkLiveness(retryModel({ dedup: 'volatile', fairness: [WF('deliver'), WF('restart')] }), liveness(2));
  assert.equal(duplicate.result, 'established');
});

test('liveness under a truncating filter is inconclusive rather than vacuously true', () => {
  const out = checkLiveness(retryModel({ dedup: 'volatile', filter: { maxApplied: 0 }, fairness: [WF('deliver')] }), liveness(1));
  assert.equal(out.result, 'inconclusive');
  assert.equal(out.cause, 'FILTER_TRUNCATES_BEHAVIORS');
});

test('lasso replay rejects an unfair or broken cycle', () => {
  const model = validateModel(retryModel({ fairness: [WF('deliver')] }));
  const property = validateProperty(liveness(1));
  const unfair = { prefix: { states: [S(0, false)], actions: [] }, cycle: { states: [S(0, false), S(0, false)], actions: ['restart'] } };
  assert.match(replayLasso(model, property, unfair).reason, /weak fairness of deliver/);
  const open = { prefix: { states: [S(0, false)], actions: [] }, cycle: { states: [S(0, false), S(1, true)], actions: ['deliver'] } };
  assert.equal(replayLasso(model, property, open).ok, false);
});

test('weak and strong fairness differ on an intermittently enabled action', () => {
  const nodes = ['a', 'b'];
  const edges = [['a', 'x', 'b'], ['b', 'y', 'a']];
  const enabled = { a: new Set(['x', 'z']), b: new Set(['y']) };
  const enabledAt = (node, action) => enabled[node].has(action);
  const weak = [WF('z'), WF('y')];
  const strong = [SF('z'), WF('y')];
  assert.deepEqual(findFairComponent(nodes, edges, weak, enabledAt), ['a', 'b']);
  assert.deepEqual(fairSubsetSearch(nodes, edges, weak, enabledAt).fair, ['a', 'b']);
  assert.equal(findFairComponent(nodes, edges, strong, enabledAt), null);
  assert.equal(fairSubsetSearch(nodes, edges, strong, enabledAt).fair, null);
});

test('SCC fairness search agrees with the exhaustive subset oracle on random graphs', () => {
  let seed = 0x5eed1234;
  const rand = () => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  let fairCount = 0;
  for (let round = 0; round < 400; round++) {
    const n = 1 + Math.floor(rand() * 6);
    const nodes = Array.from({ length: n }, (_, i) => `n${i}`);
    const edges = [];
    for (const from of nodes) for (const to of nodes) if (from !== to && rand() < 0.35) edges.push([from, rand() < 0.5 ? 'p' : 'q', to]);
    const table = new Map(nodes.map(node => [node, { p: rand() < 0.5, q: rand() < 0.5 }]));
    const enabledAt = (node, action) => table.get(node)[action];
    const fairness = [];
    if (rand() < 0.7) fairness.push({ action: 'p', kind: rand() < 0.5 ? 'weak' : 'strong' });
    if (rand() < 0.7) fairness.push({ action: 'q', kind: rand() < 0.5 ? 'weak' : 'strong' });
    const scc = findFairComponent(nodes, edges, fairness, enabledAt);
    const subsets = fairSubsetSearch(nodes, edges, fairness, enabledAt);
    assert.equal(Boolean(scc), Boolean(subsets.fair), `round ${round}`);
    if (scc) fairCount++;
  }
  assert.ok(fairCount > 0 && fairCount < 400, 'the corpus exercises both outcomes');
});

test('independent enumeration refuses an unfiltered model that reaches its universe bound', () => {
  const model = validateModel(retryModel({ dedup: 'volatile' }));
  assert.deepEqual(enumerateIndependently(model, validateProperty(safety(64))), { ok: false, reason: 'UNIVERSE_BOUND_REACHED' });
});

test('model and property readers are closed and typed', () => {
  assert.throws(() => validateModel({ ...retryModel(), symmetry: true }), { code: 'UNKNOWN_FIELD' });
  assert.throws(() => validateModel({ ...retryModel(), version: 'fva.pilot.retry/2' }), { code: 'UNSUPPORTED_VERSION' });
  assert.throws(() => validateModel(retryModel({ dedup: 'eventual' })), { code: 'UNSUPPORTED_VALUE' });
  assert.throws(() => validateModel(retryModel({ filter: { maxApplied: 65 } })), { code: 'OUT_OF_RANGE' });
  assert.throws(() => validateModel(retryModel({ fairness: [WF('deliver'), SF('deliver')] })), { code: 'DUPLICATE_FAIRNESS' });
  assert.throws(() => validateModel(retryModel({ fairness: [{ action: 'deliver', kind: 'weak', extra: 1 }] })), { code: 'UNKNOWN_FIELD' });
  assert.throws(() => validateProperty({ ...safety(1), minApplied: 1 }), { code: 'UNKNOWN_FIELD' });
  assert.throws(() => checkSafety(retryModel(), liveness(1)), { code: 'WRONG_PROPERTY_KIND' });
  assert.throws(() => checkSafety(retryModel(), safety(1), { maxStates: 0 }), { code: 'OUT_OF_RANGE' });
  const sorted = validateModel(retryModel({ fairness: [SF('restart'), WF('deliver')] }));
  assert.deepEqual(sorted.fairness, [WF('deliver'), SF('restart')], 'fairness is an unordered set in canonical order');
});
