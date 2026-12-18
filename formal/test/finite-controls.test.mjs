import test from 'node:test';
import assert from 'node:assert/strict';
import { compare, finiteControls } from '../../benchmarks/software/oracles/finite.mjs';

test('independent signed and unsigned byte domains retain their boundary witnesses', () => {
  const { E01, S01, midpoint } = finiteControls();
  const clean = tested => ({ tested, failures: 0, first: null });
  assert.deepEqual(E01.original, clean(256));
  assert.deepEqual(E01.edited, { tested: 256, failures: 28, first: { inputs: [100], expected: 100, actual: 99 } });
  assert.deepEqual(S01.original, clean(256));
  assert.deepEqual(S01.edited, { tested: 256, failures: 1, first: { inputs: [100], expected: false, actual: true } });
  assert.deepEqual(midpoint.wrapped, { tested: 32896, failures: 16384,
    first: { inputs: [1, 255], expected: 128, actual: 0 } });
  assert.deepEqual(midpoint.widened, clean(32896));
  assert.deepEqual(midpoint.difference, clean(32896));
  assert.throws(() => compare([], () => 1, () => 1), /empty/);
});
