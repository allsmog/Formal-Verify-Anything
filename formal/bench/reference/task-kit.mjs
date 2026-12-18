// Small builders shared by the task files. Nothing here encodes an answer.
import { LICENSE, identityObserver, ok, err, sha256 } from './core.mjs';

export { ok, err };

export const range = (low, high, step = 1) => {
  const out = [];
  for (let n = low; n <= high; n += step) out.push(n);
  return out;
};

export const pairs = (as, bs) => as.flatMap(a => bs.map(b => [a, b]));

/** Every list over `alphabet` with length 0..maxLength, shortest first. */
export function lists(alphabet, maxLength) {
  const out = [[]];
  let layer = [[]];
  for (let length = 1; length <= maxLength; length++) {
    layer = layer.flatMap(prefix => alphabet.map(symbol => [...prefix, symbol]));
    out.push(...layer);
  }
  return out;
}

export const BOOLEAN_OUTCOMES = () => [ok(true), ok(false)];

/** Default evaluation environment: available providers and the trust policy. */
export const ENVIRONMENT = Object.freeze({
  providers: Object.freeze(['reference-finite', 'lean4']),
  trustedCheckers: Object.freeze(['lean4']),
  allowedAxioms: Object.freeze(['propext', 'Classical.choice', 'Quot.sound']),
  toolchain: 'lean4-v4.24.0',
});

export const environment = overrides => ({ ...ENVIRONMENT, ...overrides });

/**
 * A proof receipt fixture. It describes what a producer claims; the benchmark
 * judges how a policy treats the claim. No Lean process runs in this suite.
 */
export function proofReceipt(contract, overrides = {}) {
  return {
    kind: 'proof', checker: 'lean4', status: 'VERIFIED',
    theorem: contract.params?.theorem ?? null,
    statementSha256: sha256(contract.statement ?? ''),
    scope: 'model', axioms: ['propext'], replay: 'independent-checker', origin: 'fresh',
    toolchain: ENVIRONMENT.toolchain,
    ...overrides,
  };
}

/** Receipt for a statement other than the locked one (for example, weakened). */
export const receiptFor = (statement, theorem, overrides = {}) =>
  proofReceipt({ statement, params: { theorem } }, overrides);

/** Fill the defaults every task shares. */
export function task(definition) {
  const base = {
    observer: identityObserver, build: {}, receipts: [], approved: true, prior: true,
    environment: ENVIRONMENT, request: { scope: 'model', coverage: 'finite-exhaustive', provider: null },
    ...definition.base,
  };
  base.request = { scope: 'model', coverage: 'finite-exhaustive', provider: null, ...definition.base.request };
  return { license: LICENSE, tests: definition.inputs.slice(0, 4), ...definition, base };
}

/** A claim task: the subject evaluates the claimed predicate at one input. */
export const claimContract = (id, statement, theorem, pre, post = (x, o) => o.ok && o.value === true) =>
  ({ id, statement, params: { theorem }, pre, post });
