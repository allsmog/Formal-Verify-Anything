import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { digestObject } from '../src/review/canonical.mjs';
import { runFiniteCheck, checkCertificate, replayTrace } from '../src/review/finite.mjs';

const { vectors } = JSON.parse(readFileSync(new URL('../../benchmarks/software/oracles/queue-vectors.json', import.meta.url)));
test('published queue vectors reproduce the exact traces, graphs and typed input digests', () => {
  for (const { id, model, invariant, modelSha256, invariantSha256, expected } of vectors) {
    assert.equal(digestObject(model), modelSha256, id);
    assert.equal(digestObject(invariant), invariantSha256, id);
    const { native, result } = runFiniteCheck(model, invariant);
    assert.equal(result, expected.result, id);
    if (result === 'established') {
      assert.deepEqual(native.states, expected.states, id);
      assert.deepEqual(native.transitions, expected.transitions, id);
      assert.equal(native.edgeCount, expected.edgeCount, id);
    } else {
      assert.deepEqual(native.trace.actions, expected.trace, id);
      assert.equal(native.trace.final, expected.final, id);
    }
  }
});

test('closed-form reachability and distance agree with the checker across 12,600 cases', () => {
  const base = vectors[0];
  // Reachable counts form a contiguous interval from zero to max(initial, last admission).
  // From a valid initial state, either boundary can be the closer violation.
  for (const guard of ['lt','le']) for (let capacity = 0; capacity < 10; capacity++) {
    for (let initial = 0; initial < 10; initial++) for (let lower = 0; lower < 9; lower++) {
      for (let upper = lower; upper < lower + 7; upper++) {
        const model = { ...base.model, initial, capacity, guard };
        const inv = { ...base.invariant, lower, upper };
        const max = Math.max(initial, capacity + Number(guard === 'le'));
        const up = max > upper ? Math.max(0, upper + 1 - initial) : Infinity;
        const down = lower > 0 ? Math.max(0, initial - lower + 1) : Infinity;
        const distance = Math.min(up, down);
        const { evidence, result } = runFiniteCheck(model, inv);
        if (distance === Infinity) {
          assert.equal(result, 'established');
          assert.equal(evidence.states.length, max + 1);
          assert.equal(evidence.edgeCount, max + capacity + Number(guard === 'le'));
        } else {
          assert.equal(result, 'refuted');
          assert.equal(evidence.actions.length, distance);
        }
      }
    }
  }
});

test('a same-size corrupted certificate or edited witness is rejected', () => {
  const { model, invariant } = vectors[0];
  const { evidence } = runFiniteCheck(model, invariant);
  evidence.transitions[0] = evidence.transitions[1];
  assert.equal(checkCertificate(model, invariant, evidence).ok, false);
  const next = { ...model, guard: 'le' };
  const trace = runFiniteCheck(next, invariant).evidence;
  trace.states[4] = 3;
  assert.equal(replayTrace(next, invariant, trace).ok, false);
  assert.equal(runFiniteCheck(model, invariant, {maxStates: 3, maxEdges: 4}).result, 'inconclusive');
});
