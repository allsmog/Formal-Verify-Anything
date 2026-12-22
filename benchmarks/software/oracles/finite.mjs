// Fixed in-repository controls. Nothing submitted by a user is evaluated.
import { clamp } from '../../../examples/refactor/clamp.mjs';
import { difference, widened, wrapped } from '../../../examples/midpoint/unsigned.mjs';

export function* bytes(start = 0) {
  for (let n = start; n < start + 256; n++) yield [n];
}

export function* orderedPairs() {
  for (let a = 0; a <= 255; a++) {
    for (let b = a; b <= 255; b++) yield [a, b];
  }
}

export function compare(domain, expected, observe) {
  let tested = 0, failures = 0, first = null;
  for (const inputs of domain) {
    const wanted = expected(...inputs), actual = observe(...inputs);
    ++tested;
    if (actual !== wanted) {
      ++failures;
      first ??= { inputs, expected: wanted, actual };
    }
  }
  if (!tested) throw new RangeError('The input domain is empty');
  return { tested, failures, first };
}

export function finiteControls() {
  const midpoint = (a, b) => Number((BigInt(a) + BigInt(b)) / 2n);
  const clip = x => Math.min(100, Math.max(x, 0));
  const accepted = new Set(Array.from({ length: 99 }, (_, i) => i + 1));
  const quantity = x => accepted.has(x);
  return {
    scope: 'In-process finite examples over the stated byte domains',
    E01: {
      original: compare(bytes(-128), clip, clamp),
      edited: compare(bytes(-128), clip, x => clamp(x, 99)),
    },
    S01: {
      original: compare(bytes(), quantity, x => x > 0 && x < 100),
      edited: compare(bytes(), quantity, x => x > 0 && x <= 100),
    },
    midpoint: Object.fromEntries(Object.entries({ wrapped, widened, difference })
      .map(([key, run]) => [key, compare(orderedPairs(), midpoint, run)])),
  };
}
