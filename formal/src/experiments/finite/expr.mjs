// Certificate prototype for one pure expression fragment (FVA-055).
// Experimental only.
//
// Fragment 'integer-exact/1':
//   inputs    named integers, each in a declared closed range [lo, hi]
//   integer   const, var, add, sub, neg, scale (constant factor only)
//   boolean   true, and, le, lt, ge, gt, eq
// Operators are total over mathematical integers: no widths, no wrapping, no
// division. Any other node, including mul of two expressions, div, mod, or,
// not, ite and wrapping arithmetic, is refused with UNSUPPORTED_OPERATOR.
//
// A claim says: for every input in the domain, pre implies post. The claim is
// lowered to linear refutation obligations, one per negated post conjunct.
// Each obligation needs a proof from the untrusted generator that passes the
// strict checker. Independently, the source expression is evaluated directly
// over the whole finite domain, the lowered atoms are compared with the source
// comparisons at every point, and every obligation is searched in the domain
// box. A claim is admitted only when all of these agree.

import { ReviewError, inputError } from '../../review/errors.mjs';
import { deepFreeze, digestObject } from '../../review/canonical.mjs';
import { isPlain, requireClosed, requireArray, requireSafeInt } from './shape.mjs';
import { FORMULA_VERSION, IDENTIFIER, checkProof, searchBox, certificateStatus } from './lia.mjs';
import { proveUnsat } from './fm-prover.mjs';

export const CLAIM_VERSION = 'fva.pilot.expr-claim/1';
export const RESULT_VERSION = 'fva.pilot.expr-result/1';
export const SEMANTICS = 'integer-exact/1';
export const INT_OPS = Object.freeze(['const', 'var', 'add', 'sub', 'neg', 'scale']);
export const CMP_OPS = Object.freeze(['le', 'lt', 'ge', 'gt', 'eq']);
export const BOOL_OPS = Object.freeze(['true', 'and', ...CMP_OPS]);
export const EXPR_LIMITS = Object.freeze({ maxNodes: 256, maxDepth: 32, maxMagnitude: 1_048_576, maxAnd: 16, maxVars: 4, maxDomainPoints: 200_000 });
const CONSTANT = /^-?(?:0|[1-9][0-9]{0,8})$/;

const opLabel = (op) => JSON.stringify(String(op).slice(0, 30));

function parseConstant(value, path) {
  if (typeof value !== 'string' || !CONSTANT.test(value) || value === '-0') {
    throw inputError('INVALID_CONSTANT', 'Constants are decimal strings of at most nine digits', { path });
  }
  return BigInt(value);
}

function enter(ctx, path, depth) {
  ctx.nodes += 1;
  if (ctx.nodes > EXPR_LIMITS.maxNodes) throw inputError('EXPRESSION_TOO_LARGE', `More than ${EXPR_LIMITS.maxNodes} nodes`, { path });
  if (depth > EXPR_LIMITS.maxDepth) throw inputError('EXPRESSION_TOO_DEEP', `Deeper than ${EXPR_LIMITS.maxDepth}`, { path });
}

function nodeOp(node, path) {
  if (!isPlain(node) || typeof node.op !== 'string') throw inputError('INVALID_EXPRESSION', 'Expected an expression node', { path });
  return node.op;
}

export function validateIntExpr(node, ctx, path, depth = 0) {
  enter(ctx, path, depth);
  const op = nodeOp(node, path);
  switch (op) {
    case 'const':
      requireClosed(node, ['op', 'value'], path);
      parseConstant(node.value, `${path}.value`);
      return;
    case 'var':
      requireClosed(node, ['op', 'name'], path);
      if (typeof node.name !== 'string' || !ctx.vars.has(node.name)) throw inputError('UNDECLARED_VARIABLE', 'Variable is not in scope', { path: `${path}.name` });
      return;
    case 'add':
    case 'sub':
      requireClosed(node, ['op', 'args'], path);
      requireArray(node.args, `${path}.args`, { min: 2, max: 2 });
      node.args.forEach((arg, i) => validateIntExpr(arg, ctx, `${path}.args[${i}]`, depth + 1));
      return;
    case 'neg':
      requireClosed(node, ['op', 'arg'], path);
      validateIntExpr(node.arg, ctx, `${path}.arg`, depth + 1);
      return;
    case 'scale':
      requireClosed(node, ['op', 'factor', 'arg'], path);
      parseConstant(node.factor, `${path}.factor`);
      validateIntExpr(node.arg, ctx, `${path}.arg`, depth + 1);
      return;
    default:
      if (BOOL_OPS.includes(op)) throw inputError('TYPE_ERROR', `Boolean operator ${opLabel(op)} used as an integer`, { path });
      throw inputError('UNSUPPORTED_OPERATOR', `Operator ${opLabel(op)} is outside the fragment`, { path });
  }
}

export function validateBoolExpr(node, ctx, path, depth = 0) {
  enter(ctx, path, depth);
  const op = nodeOp(node, path);
  if (op === 'true') { requireClosed(node, ['op'], path); return; }
  if (op === 'and') {
    requireClosed(node, ['op', 'args'], path);
    requireArray(node.args, `${path}.args`, { min: 1, max: EXPR_LIMITS.maxAnd });
    node.args.forEach((arg, i) => validateBoolExpr(arg, ctx, `${path}.args[${i}]`, depth + 1));
    return;
  }
  if (CMP_OPS.includes(op)) {
    requireClosed(node, ['op', 'args'], path);
    requireArray(node.args, `${path}.args`, { min: 2, max: 2 });
    node.args.forEach((arg, i) => validateIntExpr(arg, ctx, `${path}.args[${i}]`, depth + 1));
    return;
  }
  if (INT_OPS.includes(op)) throw inputError('TYPE_ERROR', `Integer operator ${opLabel(op)} used as a boolean`, { path });
  throw inputError('UNSUPPORTED_OPERATOR', `Operator ${opLabel(op)} is outside the fragment`, { path });
}

/** Validate input declarations: [{name, lo, hi}] with distinct identifiers. */
export function validateVars(value, path, { reserved = [] } = {}) {
  requireArray(value, path, { min: 1, max: EXPR_LIMITS.maxVars });
  const names = new Set();
  return value.map((entry, i) => {
    const at = `${path}[${i}]`;
    requireClosed(entry, ['name', 'lo', 'hi'], at);
    if (typeof entry.name !== 'string' || !IDENTIFIER.test(entry.name) || reserved.includes(entry.name)) {
      throw inputError('INVALID_IDENTIFIER', 'Invalid or reserved variable name', { path: `${at}.name` });
    }
    if (names.has(entry.name)) throw inputError('DUPLICATE_VARIABLE', 'Duplicate variable', { path: `${at}.name` });
    names.add(entry.name);
    const m = EXPR_LIMITS.maxMagnitude;
    const lo = requireSafeInt(entry.lo, `${at}.lo`, -m, m);
    const hi = requireSafeInt(entry.hi, `${at}.hi`, -m, m);
    if (lo > hi) throw inputError('EMPTY_RANGE', 'lo must not exceed hi', { path: at });
    return { name: entry.name, lo, hi };
  });
}

export function domainSize(vars) {
  return vars.reduce((product, v) => product * (v.hi - v.lo + 1), 1);
}

export function validateClaim(input) {
  requireClosed(input, ['version', 'semantics', 'vars', 'pre', 'post'], '$');
  if (input.version !== CLAIM_VERSION) throw inputError('UNSUPPORTED_VERSION', `Expected ${CLAIM_VERSION}`, { path: '$.version' });
  if (input.semantics !== SEMANTICS) throw inputError('UNSUPPORTED_SEMANTICS', `Only ${SEMANTICS} is supported`, { path: '$.semantics' });
  const vars = validateVars(input.vars, '$.vars', { reserved: ['result'] });
  const ctx = { vars: new Set(vars.map(v => v.name)), nodes: 0 };
  validateBoolExpr(input.pre, ctx, '$.pre');
  validateBoolExpr(input.post, ctx, '$.post');
  if (domainSize(vars) > EXPR_LIMITS.maxDomainPoints) {
    throw inputError('DOMAIN_TOO_LARGE', `The oracle enumerates at most ${EXPR_LIMITS.maxDomainPoints} points`, { path: '$.vars' });
  }
  return deepFreeze({ version: CLAIM_VERSION, semantics: SEMANTICS, vars, pre: structuredClone(input.pre), post: structuredClone(input.post) });
}

// ---------------------------------------------------------------------------
// Oracle: direct evaluation of the source tree with exact integers.

export function evalInt(node, env) {
  switch (node.op) {
    case 'const': return BigInt(node.value);
    case 'var': {
      const value = env.get(node.name);
      if (value === undefined) throw new Error('unbound variable');
      return value;
    }
    case 'add': return evalInt(node.args[0], env) + evalInt(node.args[1], env);
    case 'sub': return evalInt(node.args[0], env) - evalInt(node.args[1], env);
    case 'neg': return -evalInt(node.arg, env);
    case 'scale': return BigInt(node.factor) * evalInt(node.arg, env);
    default: throw new Error('unvalidated integer node');
  }
}

export function evalBool(node, env) {
  switch (node.op) {
    case 'true': return true;
    case 'and': return node.args.every(arg => evalBool(arg, env));
    case 'le': return evalInt(node.args[0], env) <= evalInt(node.args[1], env);
    case 'lt': return evalInt(node.args[0], env) < evalInt(node.args[1], env);
    case 'ge': return evalInt(node.args[0], env) >= evalInt(node.args[1], env);
    case 'gt': return evalInt(node.args[0], env) > evalInt(node.args[1], env);
    case 'eq': return evalInt(node.args[0], env) === evalInt(node.args[1], env);
    default: throw new Error('unvalidated boolean node');
  }
}

// ---------------------------------------------------------------------------
// Translator: source comparison to linear atom.

function lowerInt(node) {
  switch (node.op) {
    case 'const': return { terms: new Map(), constant: BigInt(node.value) };
    case 'var': return { terms: new Map([[node.name, 1n]]), constant: 0n };
    case 'neg': return scaleLinear(lowerInt(node.arg), -1n);
    case 'scale': return scaleLinear(lowerInt(node.arg), BigInt(node.factor));
    case 'add': return addLinear(lowerInt(node.args[0]), lowerInt(node.args[1]));
    case 'sub': return addLinear(lowerInt(node.args[0]), scaleLinear(lowerInt(node.args[1]), -1n));
    default: throw inputError('UNSUPPORTED_OPERATOR', 'Operator is outside the fragment', { path: '$' });
  }
}
function scaleLinear(linear, k) {
  return { terms: new Map([...linear.terms].map(([name, c]) => [name, c * k])), constant: linear.constant * k };
}
function addLinear(a, b) {
  const terms = new Map(a.terms);
  for (const [name, c] of b.terms) terms.set(name, (terms.get(name) ?? 0n) + c);
  return { terms, constant: a.constant + b.constant };
}

/** Lower `left op right` to `sum(c*x) op bound` with nonzero coefficients. */
export function lowerComparison(node) {
  if (!CMP_OPS.includes(node.op)) throw inputError('UNSUPPORTED_OPERATOR', 'Expected a comparison', { path: '$' });
  const diff = addLinear(lowerInt(node.args[0]), scaleLinear(lowerInt(node.args[1]), -1n));
  const terms = {};
  for (const name of [...diff.terms.keys()].sort()) {
    const c = diff.terms.get(name);
    if (c !== 0n) terms[name] = c.toString();
  }
  return { op: node.op, terms, bound: (-diff.constant).toString() };
}

function atomHolds(atom, env) {
  let sum = 0n;
  for (const [name, c] of Object.entries(atom.terms)) sum += BigInt(c) * env.get(name);
  const bound = BigInt(atom.bound);
  switch (atom.op) {
    case 'le': return sum <= bound;
    case 'lt': return sum < bound;
    case 'ge': return sum >= bound;
    case 'gt': return sum > bound;
    case 'eq': return sum === bound;
    default: throw new Error('unknown relation');
  }
}

const conjuncts = (node) => (node.op === 'and' ? node.args.flatMap(conjuncts) : node.op === 'true' ? [] : [node]);
const NEGATION = Object.freeze({ le: ['gt'], lt: ['ge'], ge: ['lt'], gt: ['le'], eq: ['lt', 'gt'] });

/** One refutation obligation per negated post conjunct (two for eq). */
export function buildObligations(claim) {
  const domain = claim.vars.flatMap(v => [
    { op: 'ge', terms: { [v.name]: '1' }, bound: String(v.lo) },
    { op: 'le', terms: { [v.name]: '1' }, bound: String(v.hi) },
  ]);
  const pre = conjuncts(claim.pre).map(lowerComparison);
  const out = [];
  conjuncts(claim.post).forEach((node, conjunct) => {
    const atom = lowerComparison(node);
    for (const op of NEGATION[atom.op]) {
      out.push({ conjunct, negatedAs: op,
        formula: { version: FORMULA_VERSION, vars: claim.vars.map(v => v.name), atoms: [...domain, ...pre, { ...atom, op }] } });
    }
  });
  return out;
}

function* points(vars) {
  const values = vars.map(v => v.lo);
  for (;;) {
    yield values;
    let i = values.length - 1;
    while (i >= 0 && values[i] === vars[i].hi) { values[i] = vars[i].lo; i--; }
    if (i < 0) return;
    values[i]++;
  }
}

/** Enumerate the whole domain: claim truth and translator agreement at every point. */
export function enumerateClaim(claim) {
  const comparisons = [...conjuncts(claim.pre), ...conjuncts(claim.post)].map(node => ({ node, atom: lowerComparison(node) }));
  const out = { tested: 0, preHolds: 0, violations: 0, firstViolation: null, translatorMismatches: 0, firstMismatch: null };
  const env = new Map();
  for (const values of points(claim.vars)) {
    out.tested++;
    claim.vars.forEach((v, i) => env.set(v.name, BigInt(values[i])));
    const inputs = () => Object.fromEntries(claim.vars.map((v, i) => [v.name, values[i]]));
    for (const { node, atom } of comparisons) {
      if (evalBool(node, env) !== atomHolds(atom, env)) {
        out.translatorMismatches++;
        out.firstMismatch ??= inputs();
      }
    }
    if (!evalBool(claim.pre, env)) continue;
    out.preHolds++;
    if (!evalBool(claim.post, env)) {
      out.violations++;
      out.firstViolation ??= inputs();
    }
  }
  return out;
}

function confirmWitness(claim, inputs) {
  const env = new Map();
  for (const v of claim.vars) {
    const value = inputs[v.name];
    if (!Number.isSafeInteger(value) || value < v.lo || value > v.hi) return false;
    env.set(v.name, BigInt(value));
  }
  return evalBool(claim.pre, env) && !evalBool(claim.post, env);
}

/**
 * Check one claim. Never admits without a checked proof for every obligation
 * and a clean oracle. options.prover replaces the untrusted generator (tests).
 */
export function checkClaim(input, options = {}) {
  const prover = options.prover ?? proveUnsat;
  let claim;
  try {
    claim = validateClaim(input);
  } catch (error) {
    if (!(error instanceof ReviewError)) throw error;
    return { version: RESULT_VERSION, status: 'unsupported', code: error.code, path: error.path, message: error.message,
      certificate: { status: 'blocked', reason: error.code }, obligations: [], oracle: null };
  }
  const box = Object.fromEntries(claim.vars.map(v => [v.name, [v.lo, v.hi]]));
  const oracle = enumerateClaim(claim);
  const obligations = buildObligations(claim).map((obligation, index) => {
    let attempt;
    try { attempt = prover(obligation.formula); } catch { attempt = { status: 'gave-up', reason: 'PROVER_ERROR' }; }
    const verdict = attempt?.status === 'proved' ? checkProof(obligation.formula, attempt.proof) : null;
    const search = searchBox(obligation.formula, box);
    return { index, conjunct: obligation.conjunct, negatedAs: obligation.negatedAs, formulaSha256: digestObject(obligation.formula),
      formula: obligation.formula, prover: attempt?.status ?? 'gave-up', checker: verdict?.status ?? 'not-run',
      checkerCode: verdict?.code ?? null, boxTested: search.tested, boxModel: search.model,
      proof: verdict?.status === 'checked' ? attempt.proof : null };
  });
  const allChecked = obligations.every(o => o.checker === 'checked');
  const checkedButSatisfiable = obligations.some(o => o.checker === 'checked' && o.boxModel !== null);
  let status;
  let cause = null;
  let witness = null;
  if (oracle.translatorMismatches > 0) { status = 'disputed'; cause = 'TRANSLATOR_MISMATCH'; }
  else if (checkedButSatisfiable) { status = 'disputed'; cause = 'CHECKED_OBLIGATION_HAS_MODEL'; }
  else if (oracle.violations > 0) {
    if (allChecked) { status = 'disputed'; cause = 'CHECKED_CLAIM_HAS_VIOLATION'; }
    else if (confirmWitness(claim, oracle.firstViolation)) { status = 'refuted'; witness = oracle.firstViolation; }
    else { status = 'inconclusive'; cause = 'WITNESS_NOT_CONFIRMED'; }
  } else if (oracle.preHolds === 0) { status = 'vacuous'; cause = 'PRECONDITION_UNSATISFIABLE_IN_DOMAIN'; }
  else if (!obligations.length) { status = 'vacuous'; cause = 'NO_OBLIGATIONS'; }
  else if (allChecked) status = 'admitted';
  else { status = 'inconclusive'; cause = 'NO_CHECKED_CERTIFICATE'; }
  const internal = status === 'admitted' ? { status: 'checked' } : { status: 'rejected', code: cause ?? status.toUpperCase() };
  return {
    version: RESULT_VERSION, status, cause, witness, claimSha256: digestObject(claim), semantics: SEMANTICS,
    // Native qualification is a separate step; this pipeline can reach at most 'pilot-checked'.
    certificate: certificateStatus(internal),
    oracle, obligations,
    scope: status === 'admitted' ? 'stated fragment and declared domain only; no source-to-program transfer' : null,
  };
}
