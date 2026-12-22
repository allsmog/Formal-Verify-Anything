// Compare preconditions and postconditions over a finite shared domain (FVA-054).
//
// Both contracts use the integer-exact/1 expression fragment and the
// int-or-error/1 observer: an outcome is either {tag: 'ok', value} or
// {tag: 'error', code}. The common universe is the union of both input boxes
// and both outcome sets, so the same typed observer judges both sides.
//
// Effective precondition: the input lies in the contract's own domain and pre
// holds. Effective postcondition for an outcome: ok values must lie in the
// result range and satisfy ok; an error code must be listed and its 'when'
// must hold.
//
// Checks (first concrete example kept for each finding kind):
//   coverage      oldPre(x) => newPre(x)                 NARROWED_DOMAIN / STRONGER_PRECONDITION
//   preservation  oldPre(x) & newPre(x) & newPost(x,y)
//                   => oldPost(x,y)                      HIDDEN_EXCEPTION / WEAKER_RESULT
//   vacuity       some x, y with newPre(x) & newPost(x,y) VACUOUS
//   realizability every newPre(x) has some permitted y   UNREALIZABLE_POSTCONDITION
//   removed error old permits an error the new forbids    ERROR_CASE_REMOVED
//   assumptions   new free-text assumptions               ASSUMPTION_ADDED
// A changed contract is never auto-approved. Termination is not compared.

import { inputError } from '../../review/errors.mjs';
import { canonicalize, canonicalSet, deepFreeze, digestObject } from '../../review/canonical.mjs';
import { isPlain, requireClosed, requireArray, requireSafeInt } from './shape.mjs';
import { EXPR_LIMITS, SEMANTICS, evalBool, validateBoolExpr, validateVars } from './expr.mjs';

export const CONTRACT_VERSION = 'fva.pilot.finite-contract/1';
export const DIFF_VERSION = 'fva.pilot.contract-diff/1';
export const OBSERVER = 'int-or-error/1';
export const DIFF_LIMITS = Object.freeze({ maxPairs: 2_000_000, maxErrors: 16, maxAssumptions: 32 });
const ERROR_CODE = /^[A-Z][A-Z0-9_]{0,31}$/;
const SEVERITY = Object.freeze({
  NARROWED_DOMAIN: 'blocking', STRONGER_PRECONDITION: 'blocking', HIDDEN_EXCEPTION: 'blocking',
  WEAKER_RESULT: 'blocking', VACUOUS: 'blocking', UNREALIZABLE_POSTCONDITION: 'review',
  ERROR_CASE_REMOVED: 'review', ASSUMPTION_ADDED: 'review',
});
const KIND_ORDER = Object.keys(SEVERITY);

export function validateContract(input, path = '$') {
  requireClosed(input, ['version', 'question', 'semantics', 'observer', 'vars', 'pre', 'result', 'ok', 'errors', 'assumptions'], path);
  if (input.version !== CONTRACT_VERSION) throw inputError('UNSUPPORTED_VERSION', `Expected ${CONTRACT_VERSION}`, { path: `${path}.version` });
  if (typeof input.question !== 'string' || input.question.length < 1 || input.question.length > 500) {
    throw inputError('INVALID_SHAPE', 'question must be 1 to 500 characters', { path: `${path}.question` });
  }
  if (input.semantics !== SEMANTICS) throw inputError('UNSUPPORTED_SEMANTICS', `Only ${SEMANTICS} is supported`, { path: `${path}.semantics` });
  if (typeof input.observer !== 'string' || !/^[a-z0-9.-]{1,40}\/[0-9]{1,4}$/.test(input.observer)) {
    throw inputError('INVALID_SHAPE', 'observer must be a versioned identifier', { path: `${path}.observer` });
  }
  const vars = validateVars(input.vars, `${path}.vars`, { reserved: ['result'] });
  const names = vars.map(v => v.name);
  const ctx = { vars: new Set(names), nodes: 0 };
  validateBoolExpr(input.pre, ctx, `${path}.pre`);
  requireClosed(input.result, ['lo', 'hi'], `${path}.result`);
  const m = EXPR_LIMITS.maxMagnitude;
  const result = { lo: requireSafeInt(input.result.lo, `${path}.result.lo`, -m, m), hi: requireSafeInt(input.result.hi, `${path}.result.hi`, -m, m) };
  if (result.lo > result.hi) throw inputError('EMPTY_RANGE', 'lo must not exceed hi', { path: `${path}.result` });
  if (input.ok !== null) validateBoolExpr(input.ok, { vars: new Set([...names, 'result']), nodes: 0 }, `${path}.ok`);
  requireArray(input.errors, `${path}.errors`, { max: DIFF_LIMITS.maxErrors });
  const codes = new Set();
  input.errors.forEach((entry, i) => {
    const at = `${path}.errors[${i}]`;
    requireClosed(entry, ['code', 'when'], at);
    if (typeof entry.code !== 'string' || !ERROR_CODE.test(entry.code)) throw inputError('INVALID_SHAPE', 'Invalid error code', { path: `${at}.code` });
    if (codes.has(entry.code)) throw inputError('DUPLICATE_ERROR_CODE', 'Duplicate error code', { path: `${at}.code` });
    codes.add(entry.code);
    validateBoolExpr(entry.when, { vars: new Set(names), nodes: 0 }, `${at}.when`);
  });
  requireArray(input.assumptions, `${path}.assumptions`, { max: DIFF_LIMITS.maxAssumptions });
  input.assumptions.forEach((text, i) => {
    if (typeof text !== 'string' || text.length < 1 || text.length > 300) throw inputError('INVALID_SHAPE', 'Assumptions are 1 to 300 characters', { path: `${path}.assumptions[${i}]` });
  });
  const assumptions = canonicalSet(input.assumptions, `${path}.assumptions`);
  return deepFreeze({ ...structuredClone(input), vars, result, assumptions });
}

/** Field-level differences in stable path order. */
export function fieldDiff(before, after, path = '$', out = []) {
  if (canonicalize(before) === canonicalize(after)) return out;
  if (isPlain(before) && isPlain(after)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
    for (const key of keys) {
      if (!Object.hasOwn(before, key)) out.push({ path: `${path}.${key}`, change: 'added' });
      else if (!Object.hasOwn(after, key)) out.push({ path: `${path}.${key}`, change: 'removed' });
      else fieldDiff(before[key], after[key], `${path}.${key}`, out);
    }
    return out;
  }
  if (Array.isArray(before) && Array.isArray(after) && before.length === after.length) {
    before.forEach((item, i) => fieldDiff(item, after[i], `${path}[${i}]`, out));
    return out;
  }
  out.push({ path, change: 'modified' });
  return out;
}

function inDomain(contract, values) {
  return contract.vars.every((v, i) => values[i] >= v.lo && values[i] <= v.hi);
}

function permits(contract, env, outcome) {
  if (outcome.tag === 'ok') {
    if (contract.ok === null || outcome.value < contract.result.lo || outcome.value > contract.result.hi) return false;
    env.set('result', BigInt(outcome.value));
    const verdict = evalBool(contract.ok, env);
    env.delete('result');
    return verdict;
  }
  const entry = contract.errors.find(e => e.code === outcome.code);
  return entry ? evalBool(entry.when, env) : false;
}

/**
 * Compare two finite contracts. Always returns autoApprove: false. A change
 * yields decision 'review-required' even when no finding is blocking.
 */
export function compareContracts(oldInput, newInput) {
  const before = validateContract(oldInput, '$.old');
  const after = validateContract(newInput, '$.new');
  const oldSha256 = digestObject(before);
  const newSha256 = digestObject(after);
  const base = { version: DIFF_VERSION, oldSha256, newSha256, fieldDiff: fieldDiff(before, after), autoApprove: false };
  if (oldSha256 === newSha256) {
    return { ...base, status: 'unchanged', decision: 'no-change', reason: null, blocking: false, findings: [], positiveExample: null, counts: null };
  }
  // Unknown comparisons block reuse until an admitted proof relates the two contracts.
  const unknown = (reason) => ({ ...base, status: 'unknown', decision: 'review-required', reason, blocking: true,
    findings: [], positiveExample: null, counts: null });
  if (before.observer !== OBSERVER || after.observer !== OBSERVER) return unknown('INCOMPARABLE_OBSERVERS');
  const names = before.vars.map(v => v.name);
  if (canonicalize(names) !== canonicalize(after.vars.map(v => v.name))) return unknown('INCOMPARABLE_INPUTS');

  const universe = before.vars.map((v, i) => ({ name: v.name, lo: Math.min(v.lo, after.vars[i].lo), hi: Math.max(v.hi, after.vars[i].hi) }));
  const resultLo = Math.min(before.result.lo, after.result.lo);
  const resultHi = Math.max(before.result.hi, after.result.hi);
  const errorCodes = canonicalSet([...new Set([...before.errors, ...after.errors].map(e => e.code))]);
  const outcomeCount = resultHi - resultLo + 1 + errorCodes.length;
  const inputCount = universe.reduce((product, v) => product * (v.hi - v.lo + 1), 1);
  if (inputCount * outcomeCount > DIFF_LIMITS.maxPairs) return unknown('DOMAIN_TOO_LARGE');
  const outcomes = [];
  for (let value = resultLo; value <= resultHi; value++) outcomes.push({ tag: 'ok', value });
  for (const code of errorCodes) outcomes.push({ tag: 'error', code });

  const findings = new Map();
  const record = (kind, example) => {
    const entry = findings.get(kind);
    if (entry) entry.count++;
    else findings.set(kind, { kind, severity: SEVERITY[kind], count: 1, example });
  };
  let positiveExample = null;
  const values = universe.map(v => v.lo);
  const env = new Map();
  for (;;) {
    universe.forEach((v, i) => env.set(v.name, BigInt(values[i])));
    const inputs = Object.fromEntries(universe.map((v, i) => [v.name, values[i]]));
    const oldInDomain = inDomain(before, values);
    const newInDomain = inDomain(after, values);
    const oldPre = oldInDomain && evalBool(before.pre, env);
    const newPre = newInDomain && evalBool(after.pre, env);
    if (oldPre && !newPre) record(newInDomain ? 'STRONGER_PRECONDITION' : 'NARROWED_DOMAIN', { inputs });
    if (newPre) {
      let realizable = false;
      for (const outcome of outcomes) {
        const newPost = permits(after, env, outcome);
        if (!newPost) {
          if (oldPre && outcome.tag === 'error' && permits(before, env, outcome)) record('ERROR_CASE_REMOVED', { inputs, outcome });
          continue;
        }
        realizable = true;
        positiveExample ??= { inputs, outcome };
        if (oldPre && !permits(before, env, outcome)) record(outcome.tag === 'error' ? 'HIDDEN_EXCEPTION' : 'WEAKER_RESULT', { inputs, outcome });
      }
      if (!realizable) record('UNREALIZABLE_POSTCONDITION', { inputs });
    }
    let i = values.length - 1;
    while (i >= 0 && values[i] === universe[i].hi) { values[i] = universe[i].lo; i--; }
    if (i < 0) break;
    values[i]++;
  }
  if (positiveExample === null) record('VACUOUS', null);
  const oldAssumptions = new Set(before.assumptions);
  for (const text of after.assumptions) if (!oldAssumptions.has(text)) record('ASSUMPTION_ADDED', { assumption: text });
  const ordered = KIND_ORDER.filter(kind => findings.has(kind)).map(kind => findings.get(kind));
  return {
    ...base, status: 'changed', decision: 'review-required', reason: null,
    blocking: ordered.some(f => f.severity === 'blocking'), findings: ordered, positiveExample,
    counts: { inputs: inputCount, outcomes: outcomeCount },
  };
}
