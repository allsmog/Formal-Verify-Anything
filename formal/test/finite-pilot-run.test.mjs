import test from 'node:test';
import assert from 'node:assert/strict';
import { runPilot } from '../src/experiments/finite/run.mjs';

test('the runnable pilot reproduces the documented outcomes offline', () => {
  const summary = runPilot();
  assert.deepEqual(summary.native, { tlc: 'not-run', quint: 'not-run', cvc5: 'not-run', carcara: 'not-run' });
  const retry = Object.fromEntries(summary.retry.map(entry => [entry.name, entry]));
  assert.equal(retry['durable-at-most-once'].result, 'established');
  assert.deepEqual(retry['durable-at-most-once'].counts, { states: 2, transitions: 4, filteredEdges: 0, deadlocks: 0 });
  assert.deepEqual(retry['volatile-at-most-once'].trace, ['deliver', 'restart', 'deliver']);
  assert.equal(retry['volatile-filtered-at-most-three'].scope, 'filtered-instance');
  assert.equal(retry['durable-progress-no-fairness'].result, 'refuted');
  assert.equal(retry['durable-progress-wf-deliver'].result, 'established');
  for (const entry of summary.retry) assert.equal(entry.export.survived, true, entry.name);
  for (const entry of summary.claims) assert.equal(entry.matchesExpectation, true, entry.name);
  assert.ok(summary.claims.every(entry => entry.certificate !== 'certificate'), 'no native qualification is claimed');
  for (const entry of summary.diffs) {
    assert.equal(entry.autoApprove, false);
    assert.equal(entry.decision, 'review-required');
    assert.ok(entry.findings.some(f => f.severity === 'blocking'), entry.name);
  }
  assert.equal(summary.exports.length, summary.retry.length);
});
