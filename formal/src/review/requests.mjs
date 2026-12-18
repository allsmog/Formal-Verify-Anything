// Contract, subject, binding and request identities for queue reviews.
// The contract is owned independently of the program: it depends only on the
// approved invariant and fixed meaning objects, never on the model under review.

import { digestObject } from './canonical.mjs';
import { decodeObject } from './schema.mjs';
import { ACTION_ORDER, DEFAULT_LIMITS, PROVIDER_ID, PROVIDER_VERSION } from './finite.mjs';

const NUMBER_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
  'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty'];
export const words = (n) => NUMBER_WORDS[n] ?? String(n);

export const MEANING = Object.freeze({ version: 'fva.review.meaning/1', nativeSchema: 'queue.invariant/1',
  predicate: 'lower-le-active-le-upper', observer: 'active' });
export const OBSERVER = Object.freeze({ version: 'fva.review.observer/1', observation: 'active', type: 'nonnegative-safe-integer' });
export const BUILD_POLICY = Object.freeze({ version: 'fva.review.build-policy/1', checkers: [PROVIDER_ID], semantics: 'atomic-step' });
export const BUILD = Object.freeze({ version: 'fva.review.build/1', checker: PROVIDER_ID, checkerVersion: PROVIDER_VERSION,
  semantics: 'atomic-step', actionOrder: [...ACTION_ORDER] });
export const POLICY = Object.freeze({ version: 'fva.review.policy/1', requiredScope: 'model', requiredCoverage: 'finite-exhaustive',
  requireApproval: true, admit: ['local-fresh'] });
export const PROVIDER_LOCK = Object.freeze({ version: 'fva.review.provider-lock/1', providerId: PROVIDER_ID,
  providerVersion: PROVIDER_VERSION, certificateChecker: 'fva.finite.adjacency' });
export const BUDGET = Object.freeze({ version: 'fva.review.budget/1', ...DEFAULT_LIMITS });

export const DEFAULT_PROPERTY = 'queue.capacity';

export function defaultQuestion(invariant) {
  return `Can job ${words(invariant.upper + 1)} start while the first ${words(invariant.upper)} are still running?`;
}

/** Build the reviewed contract from an approved invariant. */
export function buildContract(invariant, { propertyId = DEFAULT_PROPERTY, question } = {}) {
  decodeObject(invariant, 'queue.invariant/1', '$.invariant');
  const contract = {
    version: 'fva.review.contract/1', propertyId, question: question ?? defaultQuestion(invariant),
    scope: 'model', coverage: 'finite-exhaustive', semantics: 'atomic-step',
    quantifier: 'every reachable state', domain: 'states reachable from initial by admit and finish',
    pre: 'state is reachable', post: `${invariant.lower} <= active <= ${invariant.upper}`,
    observations: ['active'], outcomes: ['holds', 'violated'],
    assumptions: ['A single atomic check and increment', 'finish decrements only a positive count'],
    exclusions: ['No production scheduler checked', 'Liveness and fairness are not claimed'],
    bounds: { lower: invariant.lower, upper: invariant.upper },
    nativeSpecSha256: digestObject(invariant), meaningClosureSha256: digestObject(MEANING),
    observerSha256: digestObject(OBSERVER), buildPolicySha256: digestObject(BUILD_POLICY),
  };
  return decodeObject(contract, 'fva.review.contract/1', '$.contract');
}

export function buildSubject({ repository, entry, modelSha256, closureSha256 }) {
  return decodeObject({ version: 'fva.review.subject/1', repository, entry, programSourceSha256: null,
    modelSha256, closureSha256, buildSha256: digestObject(BUILD) }, 'fva.review.subject/1', '$.subject');
}

export function buildBinding(contract, subject) {
  return { version: 'fva.review.binding/1', propertyId: contract.propertyId, entry: subject.entry,
    native: 'queue.model/1', observation: 'active', outcomes: ['holds', 'violated'] };
}

export function buildPlan(contract) {
  return { version: 'fva.review.plan/1', obligations: [{ id: `${contract.propertyId}/invariant`, evidence: 'exhaustion' }],
    steps: ['explore-fifo', 'replay-or-certificate'], fallbacks: [] };
}

/** Freeze every input identity. Run IDs and timings are never part of the request. */
export function buildRequest(contract, subject) {
  const objects = {
    binding: buildBinding(contract, subject), policy: POLICY, providerLock: PROVIDER_LOCK, budget: BUDGET, plan: buildPlan(contract),
  };
  const request = decodeObject({
    version: 'fva.review.request/1', contractSha256: digestObject(contract), subjectSha256: digestObject(subject),
    bindingSha256: digestObject(objects.binding), proofPackageSha256: null, policySha256: digestObject(POLICY),
    providerLockSha256: digestObject(PROVIDER_LOCK), budgetSha256: digestObject(BUDGET), planSha256: digestObject(objects.plan),
  }, 'fva.review.request/1', '$.request');
  return { request, requestSha256: digestObject(request), objects };
}

/** Stable field-level diff of two flat-ish objects. Values are shown, not interpreted. */
export function fieldDiff(base, head, prefix = '') {
  const keys = [...new Set([...Object.keys(base ?? {}), ...Object.keys(head ?? {})])].sort();
  const changes = [];
  for (const key of keys) {
    const a = base?.[key], b = head?.[key];
    const path = prefix ? `${prefix}.${key}` : key;
    if (a && b && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
      changes.push(...fieldDiff(a, b, path));
    } else if (JSON.stringify(a) !== JSON.stringify(b)) {
      changes.push({ path, base: a ?? null, head: b ?? null });
    }
  }
  return changes;
}

/**
 * Compare a proposed invariant to the base over a common finite universe.
 * Both share the same precondition (reachable state) and observer, so coverage
 * holds trivially; preservation needs newPost(x) => oldPost(x) for every x.
 * Returns a classification with a concrete witness for each failed direction.
 */
export function compareInvariants(base, proposed) {
  const top = Math.max(base.upper, proposed.upper) + 1;
  let weakerAt = null, strongerAt = null;
  for (let x = 0; x <= top; x++) {
    const oldOk = x >= base.lower && x <= base.upper;
    const newOk = x >= proposed.lower && x <= proposed.upper;
    if (newOk && !oldOk && weakerAt === null) weakerAt = x;
    if (oldOk && !newOk && strongerAt === null) strongerAt = x;
  }
  const satisfiable = proposed.lower <= proposed.upper;
  const relation = weakerAt === null && strongerAt === null ? 'equivalent'
    : weakerAt !== null && strongerAt !== null ? 'incomparable'
      : weakerAt !== null ? 'weaker' : 'stronger';
  return { relation, weakerAt, strongerAt, satisfiable,
    positiveExample: satisfiable ? proposed.lower : null };
}

/** Contract diff: exact digest, field-level changes and the semantic relation. */
export function compareContracts(baseContract, baseInvariant, proposedContract, proposedInvariant) {
  const baseSha = digestObject(baseContract), headSha = digestObject(proposedContract);
  if (baseSha === headSha) return { status: 'same', baseSha256: baseSha, headSha256: headSha, changes: [], semantic: null };
  const changes = fieldDiff(baseContract, proposedContract).filter(change => change.path !== 'version');
  const semantic = compareInvariants(baseInvariant, proposedInvariant);
  const status = semantic.relation === 'equivalent' ? 'wording-changed' : semantic.relation;
  return { status, baseSha256: baseSha, headSha256: headSha, changes, semantic };
}
