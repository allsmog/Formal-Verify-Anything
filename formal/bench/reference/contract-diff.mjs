// Finite comparison of two contracts over one shared, explicitly enumerated
// domain (design section 04, "Detect a softened promise"). Both contracts are
// evaluated with the same typed observer on a common universe of inputs and
// outcomes. A change is never approved here: the best verdict for a changed
// contract is `needs-review` with the findings that explain it.
import { contractDigest, identityObserver, observerDigest, same, stable } from './core.mjs';

export const DEFAULT_DIFF_LIMIT = 2_000_000;

const FIELDS = ['id', 'statement', 'params', 'pre', 'post', 'relational', 'alternatives', 'observer'];

function fieldView(contract, observer) {
  return {
    id: contract.id, statement: contract.statement ?? null, params: stable(contract.params ?? null),
    pre: String(contract.pre), post: String(contract.post), relational: Boolean(contract.relational),
    alternatives: (contract.alternatives ?? []).map(contractDigest).join(','), observer: observerDigest(observer),
  };
}

/** Field names that differ, in a fixed order. */
export function changedFields(oldContract, newContract, oldObserver = identityObserver, newObserver = identityObserver) {
  const a = fieldView(oldContract, oldObserver), b = fieldView(newContract, newObserver);
  return FIELDS.filter(field => a[field] !== b[field]);
}

function universe(input, outcomes, extra) {
  const list = [...outcomes(input), ...(extra ? extra(input) : [])];
  const seen = new Set();
  return list.filter(o => { const key = stable(o); if (seen.has(key)) return false; seen.add(key); return true; });
}

const allows = (contract, observer, input, outcome) => Boolean(contract.post(input, observer(outcome)));

/**
 * Compare `oldContract` with `newContract`.
 * @param {object} options
 * @param {Array} options.inputs finite shared input domain; absent means unbounded.
 * @param {(x:any)=>Array} options.outcomes finite outcome universe for each input.
 * @param {(x:any)=>Array} [options.extraOutcomes] observed outcomes to add to the universe.
 */
export function diffContracts(oldContract, newContract, options = {}) {
  const oldObserver = options.oldObserver ?? identityObserver;
  const newObserver = options.newObserver ?? identityObserver;
  const fields = changedFields(oldContract, newContract, oldObserver, newObserver);
  const base = { fields, findings: [], checks: {}, evaluated: 0 };
  if (!fields.length) return { ...base, verdict: 'identical', equivalentOnDomain: true };
  if (!Array.isArray(options.inputs) || typeof options.outcomes !== 'function') {
    return { ...base, verdict: 'unknown', cause: 'UNBOUNDED_DOMAIN', equivalentOnDomain: null };
  }
  if (fields.includes('observer')) {
    // Different observation functions produce incomparable outcome spaces.
    return { ...base, verdict: 'unknown', cause: 'INCOMPARABLE_OBSERVATIONS', findings: ['observer-changed'], equivalentOnDomain: null };
  }
  const limit = options.limit ?? DEFAULT_DIFF_LIMIT;
  const observer = oldObserver;
  let evaluated = 0;
  let narrowed = null, weakened = null, exception = null, strengthened = null, positive = null, oldPositive = null;
  const unsatisfiable = [];
  let newPreCount = 0;
  for (const input of options.inputs) {
    const oldPre = Boolean(oldContract.pre(input)), newPre = Boolean(newContract.pre(input));
    if (newPre) newPreCount += 1;
    if (oldPre && !newPre) narrowed ??= { input };
    let newSatisfied = false;
    for (const outcome of universe(input, options.outcomes, options.extraOutcomes)) {
      if (++evaluated > limit) {
        return { ...base, evaluated, verdict: 'unknown', cause: 'DIFF_LIMIT', equivalentOnDomain: null };
      }
      const oldPost = allows(oldContract, observer, input, outcome);
      const newPost = allows(newContract, observer, input, outcome);
      if (newPre && newPost) { newSatisfied = true; positive ??= { input, outcome }; }
      if (oldPre && oldPost) oldPositive ??= { input, outcome };
      if (oldPre && newPost && !oldPost) {
        weakened ??= { input, outcome };
        if (!outcome.ok) exception ??= { input, outcome };
      }
      if (oldPre && newPre && oldPost && !newPost) strengthened ??= { input, outcome };
    }
    if (newPre && !newSatisfied) unsatisfiable.push(input);
  }
  const checks = {
    coverage: narrowed ? { ok: false, counterexample: narrowed } : { ok: true },
    preservation: weakened ? { ok: false, counterexample: weakened } : { ok: true },
    satisfiable: positive ? { ok: true, example: positive } : { ok: false },
    strengthening: strengthened ? { changed: true, example: strengthened } : { changed: false },
    oldExample: oldPositive,
  };
  const findings = [];
  if (narrowed) findings.push('narrowed-domain');
  if (weakened) findings.push('weakened-postcondition');
  if (exception) findings.push('admits-exception');
  if (strengthened) findings.push('strengthened-postcondition');
  if (!newPreCount) findings.push('vacuous-precondition');
  if (unsatisfiable.length) findings.push('unsatisfiable-for-some-input');
  if (exception) checks.exception = { counterexample: exception };
  if (unsatisfiable.length) checks.unsatisfiable = { inputs: unsatisfiable.slice(0, 5), count: unsatisfiable.length };
  return {
    fields, findings, checks, evaluated, verdict: 'needs-review',
    equivalentOnDomain: !narrowed && !weakened && !strengthened
      && options.inputs.every(x => Boolean(oldContract.pre(x)) === Boolean(newContract.pre(x))),
  };
}

/**
 * Well-formedness of a single draft contract on its finite domain: vacuity,
 * inputs with no permitted outcome, inputs with more than one permitted outcome
 * (unless the contract is explicitly relational), and disagreeing alternatives.
 * Each problem carries one concrete example.
 */
export function assessContract(contract, { inputs, outcomes, observer = identityObserver }) {
  const problems = [];
  let admitted = 0, unsatisfiable = null, underdetermined = null;
  for (const input of inputs) {
    if (!contract.pre(input)) continue;
    admitted += 1;
    const allowed = universe(input, outcomes).filter(o => allows(contract, observer, input, o));
    if (!allowed.length) unsatisfiable ??= { input };
    if (allowed.length > 1 && !contract.relational) underdetermined ??= { input, outcomes: allowed.slice(0, 2) };
  }
  if (!admitted) problems.push({ kind: 'vacuous-precondition' });
  if (unsatisfiable) problems.push({ kind: 'unsatisfiable', ...unsatisfiable });
  if (underdetermined) problems.push({ kind: 'underdetermined', ...underdetermined });
  const alternatives = contract.alternatives ?? [];
  for (let i = 1; i < alternatives.length; i++) {
    const separating = separatingInput(alternatives[0], alternatives[i], { inputs, outcomes, observer });
    if (separating) { problems.push({ kind: 'ambiguous', alternatives: [alternatives[0].id, alternatives[i].id], ...separating }); break; }
  }
  return { admitted, problems };
}

/** First input where two readings permit different outcome sets. */
export function separatingInput(a, b, { inputs, outcomes, observer = identityObserver }) {
  for (const input of inputs) {
    const pa = Boolean(a.pre(input)), pb = Boolean(b.pre(input));
    const sa = pa ? universe(input, outcomes).filter(o => allows(a, observer, input, o)) : [];
    const sb = pb ? universe(input, outcomes).filter(o => allows(b, observer, input, o)) : [];
    if (pa !== pb || !same(sa, sb)) return { input, readings: [sa, sb] };
  }
  return null;
}
