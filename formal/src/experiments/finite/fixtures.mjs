// Benign offline fixtures for the finite pilot. Each call returns fresh objects
// so tests may mutate them freely.

import { MODEL_VERSION, PROPERTY_VERSION } from './retry.mjs';
import { CLAIM_VERSION, SEMANTICS } from './expr.mjs';
import { CONTRACT_VERSION, OBSERVER } from './contract-diff.mjs';

const v = (name) => ({ op: 'var', name });
const c = (value) => ({ op: 'const', value: String(value) });
const cmp = (op, a, b) => ({ op, args: [a, b] });
const and = (...args) => ({ op: 'and', args });
const add = (a, b) => ({ op: 'add', args: [a, b] });
const sub = (a, b) => ({ op: 'sub', args: [a, b] });

export const build = Object.freeze({ v, c, cmp, and, add, sub });

export function retryModel(overrides = {}) {
  return { version: MODEL_VERSION, dedup: 'durable', filter: null, fairness: [], checkDeadlock: false, ...overrides };
}
export const safety = (maxApplied) => ({ version: PROPERTY_VERSION, kind: 'safety', maxApplied });
export const liveness = (minApplied) => ({ version: PROPERTY_VERSION, kind: 'liveness', minApplied });

export function claim(vars, pre, post) {
  return { version: CLAIM_VERSION, semantics: SEMANTICS, vars, pre, post };
}

/** Named expression claims with their expected status. */
export function exprCorpus() {
  return {
    // 2a <= a + b <= 2b whenever a <= b, over unsigned bytes. Mirrors the midpoint fixture domain.
    midpointOrder: { expected: 'admitted', claim: claim(
      [{ name: 'a', lo: 0, hi: 255 }, { name: 'b', lo: 0, hi: 255 }],
      cmp('le', v('a'), v('b')),
      and(cmp('le', add(v('a'), v('a')), add(v('a'), v('b'))), cmp('le', add(v('a'), v('b')), add(v('b'), v('b'))))) },
    // Needs the integer tightening rule: 2x >= 3 implies x >= 2.
    integerCut: { expected: 'admitted', claim: claim(
      [{ name: 'x', lo: -20, hi: 20 }],
      cmp('ge', { op: 'scale', factor: '2', arg: v('x') }, c(3)),
      cmp('ge', v('x'), c(2))) },
    // Equality with cancellation: (x + x) - x = x.
    cancellation: { expected: 'admitted', claim: claim(
      [{ name: 'x', lo: -50, hi: 50 }],
      { op: 'true' },
      cmp('eq', sub(add(v('x'), v('x')), v('x')), v('x'))) },
    // Clamp bound: lo <= x <= hi and lo <= hi keeps x - lo within hi - lo.
    clampRange: { expected: 'admitted', claim: claim(
      [{ name: 'x', lo: -30, hi: 30 }, { name: 'lo', lo: -10, hi: 10 }, { name: 'hi', lo: -10, hi: 10 }],
      and(cmp('le', v('lo'), v('x')), cmp('le', v('x'), v('hi'))),
      and(cmp('ge', sub(v('x'), v('lo')), c(0)), cmp('le', sub(v('x'), v('lo')), sub(v('hi'), v('lo'))))) },
    // False at the top of the range: first witness x = 10.
    offByOne: { expected: 'refuted', claim: claim(
      [{ name: 'x', lo: 0, hi: 10 }], { op: 'true' }, cmp('le', add(v('x'), c(1)), c(10))) },
    // Precondition cannot hold inside the domain.
    vacuous: { expected: 'vacuous', claim: claim(
      [{ name: 'x', lo: 0, hi: 10 }], cmp('le', v('x'), c(-1)), cmp('eq', v('x'), c(99))) },
    // Product of two inputs is nonlinear and outside the fragment.
    nonlinear: { expected: 'unsupported', claim: claim(
      [{ name: 'x', lo: 0, hi: 15 }, { name: 'y', lo: 0, hi: 15 }], { op: 'true' },
      cmp('ge', { op: 'mul', args: [v('x'), v('y')] }, c(0))) },
    // Wrapping byte addition is not part of integer-exact/1.
    wrapping: { expected: 'unsupported', claim: claim(
      [{ name: 'a', lo: 0, hi: 255 }, { name: 'b', lo: 0, hi: 255 }], { op: 'true' },
      cmp('le', { op: 'addWrap8', args: [v('a'), v('b')] }, c(255))) },
  };
}

export function contract(overrides = {}) {
  return {
    version: CONTRACT_VERSION,
    question: 'Does double return twice its input?',
    semantics: SEMANTICS,
    observer: OBSERVER,
    vars: [{ name: 'x', lo: 0, hi: 10 }],
    pre: { op: 'true' },
    result: { lo: 0, hi: 20 },
    ok: cmp('eq', v('result'), { op: 'scale', factor: '2', arg: v('x') }),
    errors: [],
    assumptions: [],
    ...overrides,
  };
}

/** Queue admission: the base forbids active = 6, the proposal allows it. */
export function queueContracts() {
  const base = {
    version: CONTRACT_VERSION,
    question: 'Does admit keep the active count within capacity five?',
    semantics: SEMANTICS,
    observer: OBSERVER,
    vars: [{ name: 'active', lo: 0, hi: 5 }],
    pre: { op: 'true' },
    result: { lo: 0, hi: 5 },
    ok: and(cmp('ge', v('result'), v('active')), cmp('le', v('result'), c(5))),
    errors: [{ code: 'FULL', when: cmp('ge', v('active'), c(5)) }],
    assumptions: [],
  };
  const proposal = { ...structuredClone(base), result: { lo: 0, hi: 6 },
    ok: and(cmp('ge', v('result'), v('active')), cmp('le', v('result'), c(6))) };
  return { base, proposal };
}
