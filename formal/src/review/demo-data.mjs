// Named built-in fixtures for the offline queue demo. These are fixture inputs,
// never production receipts. They mirror examples/queue/ and the design vectors.

const model = (guard, capacity = 5, initial = 0) =>
  ({ version: 'queue.model/1', initial, capacity, guard, finish: 'decrement-positive' });
const invariant = (upper, lower = 0) =>
  ({ version: 'queue.invariant/1', lower, upper, observation: 'active', atomic: true });

export const BUILTIN_REPOSITORY = 'builtin.fva-demo';

export const BUILTINS = Object.freeze({
  'queue.base': { model: model('lt'), invariant: invariant(5), note: 'atomic admission with a strict guard' },
  'queue.edited': { model: model('le'), invariant: invariant(5), note: 'guard changed from < to <=' },
  'queue.weakened': { model: model('le'), invariant: invariant(6), note: 'guard edit plus a widened invariant' },
  'queue.restored': { model: model('lt'), invariant: invariant(5), note: 'strict guard restored' },
  'queue.zero': { model: model('lt', 0), invariant: invariant(0), note: 'zero capacity' },
  'queue.stricter': { model: model('lt'), invariant: invariant(4), note: 'stricter proposed invariant' },
});

/** Resolve "builtin:queue.base" always, and a bare "queue.base" only when explicitly allowed. */
export function builtinName(spec) {
  if (typeof spec !== 'string') return null;
  const name = spec.startsWith('builtin:') ? spec.slice('builtin:'.length) : spec;
  return Object.hasOwn(BUILTINS, name) ? name : null;
}
