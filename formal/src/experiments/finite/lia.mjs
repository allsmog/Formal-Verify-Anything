// Strict checker for tiny linear integer arithmetic refutations (FVA-051).
// Experimental only.
//
// A formula is a conjunction of linear atoms over declared integer variables.
// A proof derives the contradiction 0 <= c with c < 0 using four rules:
//   assume         restate one normalized input atom, by index
//   combine        positive integer combination of earlier steps (Farkas)
//   tighten        divide by the coefficient gcd and floor the bound (integer cut)
//   contradiction  close the proof from a variable-free step with negative bound
// Every derived step states its conclusion and the checker recomputes it
// exactly with BigInt. Any other rule, a skip or trust marker, a missing or
// forward premise, a mismatched conclusion or a missing contradiction rejects
// the proof. The checker never throws for a malformed proof.
//
// This is a pilot-internal checker. It is not cvc5, Alethe or Carcara and does
// not qualify them. A native check is recorded separately and only a matching,
// strict, pinned result can be compared. A caller-supplied record cannot certify anything.

import { ReviewError, inputError, safeText } from '../../review/errors.mjs';
import { deepFreeze, digestObject, SHA_PATTERN } from '../../review/canonical.mjs';
import { isPlain, requireClosed, requireArray } from './shape.mjs';

export const FORMULA_VERSION = 'fva.pilot.lia-formula/1';
export const PROOF_VERSION = 'fva.pilot.lia-proof/1';
export const NATIVE_RECORD_VERSION = 'fva.pilot.native-check/1';
export const CHECKER = Object.freeze({ id: 'fva.pilot.lia-farkas', version: '1' });
export const SUPPORTED_RULES = Object.freeze(['assume', 'combine', 'tighten', 'contradiction']);
export const RELATIONS = Object.freeze(['le', 'lt', 'ge', 'gt', 'eq']);
export const LIMITS = Object.freeze({ maxVars: 16, maxAtoms: 128, maxSteps: 4096, maxPremises: 64, maxBits: 256, maxBoxPoints: 250000 });
export const IDENTIFIER = /^[a-z][a-z0-9_]{0,31}$/;
const INTEGER = /^-?(?:0|[1-9][0-9]*)$/;
const STEP_ID = /^s(?:0|[1-9][0-9]{0,5})$/;
const MARKERS = new Set(['skipped', 'skip', 'admitted', 'trusted', 'trust', 'sorry', 'hole', 'unchecked']);
const RULE_FIELDS = Object.freeze({
  assume: ['id', 'rule', 'index', 'conclusion'],
  combine: ['id', 'rule', 'premises', 'conclusion'],
  tighten: ['id', 'rule', 'premise', 'conclusion'],
  contradiction: ['id', 'rule', 'premise'],
});

const abs = (n) => (n < 0n ? -n : n);
const bitLength = (n) => abs(n).toString(2).length;
function gcd(a, b) {
  let x = abs(a);
  let y = abs(b);
  while (y !== 0n) [x, y] = [y, x % y];
  return x;
}
function floorDiv(a, b) {
  const q = a / b;
  return a % b !== 0n && (a < 0n) !== (b < 0n) ? q - 1n : q;
}

export function parseInteger(text, path, { nonzero = false } = {}) {
  if (typeof text !== 'string' || text.length > 100 || !INTEGER.test(text) || text === '-0') {
    throw inputError('INVALID_INTEGER', 'Expected a decimal integer string', { path });
  }
  const value = BigInt(text);
  if (bitLength(value) > LIMITS.maxBits) throw inputError('COEFFICIENT_LIMIT', `Integer wider than ${LIMITS.maxBits} bits`, { path });
  if (nonzero && value === 0n) throw inputError('ZERO_COEFFICIENT', 'Zero coefficients must be omitted', { path });
  return value;
}

function parseTerms(value, declared, path) {
  if (!isPlain(value)) throw inputError('INVALID_SHAPE', 'Expected a term map', { path });
  const terms = new Map();
  for (const name of Object.keys(value)) {
    if (!declared.has(name)) throw inputError('UNDECLARED_VARIABLE', `Variable ${JSON.stringify(name.slice(0, 40))} is not declared`, { path });
    terms.set(name, parseInteger(value[name], `${path}.${name}`, { nonzero: true }));
  }
  return terms;
}

/** Serialize a linear form {terms: Map, bound} as JSON with sorted keys and decimal strings. */
export function formToJson(form) {
  const terms = {};
  for (const name of [...form.terms.keys()].sort()) terms[name] = form.terms.get(name).toString();
  return { terms, bound: form.bound.toString() };
}

export function validateFormula(input) {
  requireClosed(input, ['version', 'vars', 'atoms'], '$');
  if (input.version !== FORMULA_VERSION) throw inputError('UNSUPPORTED_VERSION', `Expected ${FORMULA_VERSION}`, { path: '$.version' });
  requireArray(input.vars, '$.vars', { max: LIMITS.maxVars });
  const declared = new Set();
  input.vars.forEach((name, index) => {
    if (typeof name !== 'string' || !IDENTIFIER.test(name)) throw inputError('INVALID_IDENTIFIER', 'Invalid variable name', { path: `$.vars[${index}]` });
    if (declared.has(name)) throw inputError('DUPLICATE_VARIABLE', 'Duplicate variable', { path: `$.vars[${index}]` });
    declared.add(name);
  });
  requireArray(input.atoms, '$.atoms', { min: 1, max: LIMITS.maxAtoms });
  const atoms = input.atoms.map((atom, index) => {
    const path = `$.atoms[${index}]`;
    requireClosed(atom, ['op', 'terms', 'bound'], path);
    if (!RELATIONS.includes(atom.op)) throw inputError('UNSUPPORTED_RELATION', 'Unsupported relation', { path: `${path}.op` });
    const terms = parseTerms(atom.terms, declared, `${path}.terms`);
    const bound = parseInteger(atom.bound, `${path}.bound`);
    return { op: atom.op, ...formToJson({ terms, bound }) };
  });
  return deepFreeze({ version: FORMULA_VERSION, vars: [...input.vars], atoms });
}

const negate = (terms) => new Map([...terms].map(([name, c]) => [name, -c]));

/** Normalize to forms sum(c*x) <= bound. eq yields its le side then its ge side. */
export function normalizeFormula(formula) {
  const declared = new Set(formula.vars);
  const out = [];
  formula.atoms.forEach((atom, index) => {
    const terms = parseTerms(atom.terms, declared, `$.atoms[${index}].terms`);
    const bound = BigInt(atom.bound);
    switch (atom.op) {
      case 'le': out.push({ terms, bound }); break;
      case 'lt': out.push({ terms, bound: bound - 1n }); break;
      case 'ge': out.push({ terms: negate(terms), bound: -bound }); break;
      case 'gt': out.push({ terms: negate(terms), bound: -bound - 1n }); break;
      case 'eq': out.push({ terms, bound }, { terms: negate(terms), bound: -bound }); break;
      default: throw inputError('UNSUPPORTED_RELATION', 'Unsupported relation', { path: `$.atoms[${index}].op` });
    }
  });
  return out;
}

function sameForm(a, b) {
  if (a.bound !== b.bound || a.terms.size !== b.terms.size) return false;
  for (const [name, c] of a.terms) if (b.terms.get(name) !== c) return false;
  return true;
}

function stepFail(code, message, path) {
  return inputError(code, message, { path });
}

function checkSteps(formula, normalized, proof) {
  requireClosed(proof, ['version', 'steps'], '$');
  if (proof.version !== PROOF_VERSION) throw stepFail('UNSUPPORTED_VERSION', `Expected ${PROOF_VERSION}`, '$.version');
  requireArray(proof.steps, '$.steps', { min: 1, max: LIMITS.maxSteps });
  const declared = new Set(formula.vars);
  const derived = new Map();
  let closed = false;
  for (let i = 0; i < proof.steps.length; i++) {
    const step = proof.steps[i];
    const path = `$.steps[${i}]`;
    if (closed) throw stepFail('STEP_AFTER_CONTRADICTION', 'No step may follow the contradiction', path);
    if (!isPlain(step)) throw stepFail('INVALID_STEP', 'Expected a step object', path);
    for (const key of Object.keys(step)) {
      if (MARKERS.has(key)) throw stepFail('SKIPPED_STEP', `Step carries a ${key.slice(0, 20)} marker`, path);
    }
    if (!SUPPORTED_RULES.includes(step.rule)) {
      throw stepFail('UNSUPPORTED_RULE', `Rule ${safeText(JSON.stringify(step.rule ?? null), 60)} is not supported`, `${path}.rule`);
    }
    requireClosed(step, RULE_FIELDS[step.rule], path);
    if (typeof step.id !== 'string' || !STEP_ID.test(step.id)) throw stepFail('INVALID_STEP_ID', 'Invalid step id', `${path}.id`);
    if (derived.has(step.id)) throw stepFail('DUPLICATE_STEP_ID', 'Duplicate step id', `${path}.id`);
    const premise = (ref, at) => {
      if (typeof ref !== 'string' || !derived.has(ref)) throw stepFail('MISSING_PREMISE', 'Premise is not an earlier step', at);
      return derived.get(ref);
    };
    let form;
    if (step.rule === 'assume') {
      if (!Number.isSafeInteger(step.index) || step.index < 0 || step.index >= normalized.length) {
        throw stepFail('INVALID_ASSUMPTION', 'Assumption index is outside the formula', `${path}.index`);
      }
      form = normalized[step.index];
    } else if (step.rule === 'combine') {
      requireArray(step.premises, `${path}.premises`, { min: 1, max: LIMITS.maxPremises });
      const terms = new Map();
      let bound = 0n;
      step.premises.forEach((entry, j) => {
        const at = `${path}.premises[${j}]`;
        requireClosed(entry, ['step', 'coeff'], at);
        const k = parseInteger(entry.coeff, `${at}.coeff`);
        if (k <= 0n) throw stepFail('NONPOSITIVE_MULTIPLIER', 'Multipliers must be positive', `${at}.coeff`);
        const source = premise(entry.step, `${at}.step`);
        for (const [name, c] of source.terms) terms.set(name, (terms.get(name) ?? 0n) + k * c);
        bound += k * source.bound;
      });
      for (const [name, c] of [...terms]) if (c === 0n) terms.delete(name);
      form = { terms, bound };
    } else if (step.rule === 'tighten') {
      const source = premise(step.premise, `${path}.premise`);
      if (source.terms.size === 0) throw stepFail('TIGHTEN_WITHOUT_VARIABLES', 'Tighten needs at least one variable', path);
      let g = 0n;
      for (const c of source.terms.values()) g = gcd(g, c);
      form = { terms: new Map([...source.terms].map(([name, c]) => [name, c / g])), bound: floorDiv(source.bound, g) };
    } else {
      const source = premise(step.premise, `${path}.premise`);
      if (source.terms.size !== 0 || source.bound >= 0n) throw stepFail('NOT_A_CONTRADICTION', 'Premise is not 0 <= negative', path);
      derived.set(step.id, source);
      closed = true;
      continue;
    }
    requireClosed(step.conclusion, ['terms', 'bound'], `${path}.conclusion`);
    const claimed = {
      terms: parseTerms(step.conclusion.terms, declared, `${path}.conclusion.terms`),
      bound: parseInteger(step.conclusion.bound, `${path}.conclusion.bound`),
    };
    for (const c of form.terms.values()) {
      if (bitLength(c) > LIMITS.maxBits) throw stepFail('COEFFICIENT_LIMIT', `Derived coefficient wider than ${LIMITS.maxBits} bits`, path);
    }
    if (!sameForm(claimed, form)) throw stepFail('CONCLUSION_MISMATCH', 'Stated conclusion differs from the recomputed one', `${path}.conclusion`);
    derived.set(step.id, form);
  }
  if (!closed) throw stepFail('NO_CONTRADICTION', 'Proof does not end in a contradiction', '$.steps');
  return proof.steps.length;
}

/** Check a refutation proof. Returns {status: 'checked'|'rejected', ...}; never throws. */
export function checkProof(formulaInput, proofInput) {
  let formula;
  let normalized;
  try {
    formula = validateFormula(formulaInput);
    normalized = normalizeFormula(formula);
  } catch (error) {
    return { status: 'rejected', code: 'INVALID_FORMULA', path: error?.path ?? null, message: safeText(error?.message ?? error, 200), checker: CHECKER };
  }
  try {
    const steps = checkSteps(formula, normalized, proofInput);
    return { status: 'checked', code: null, checker: CHECKER, steps,
      formulaSha256: digestObject(formula), proofSha256: digestObject(proofInput) };
  } catch (error) {
    const typed = error instanceof ReviewError;
    return { status: 'rejected', code: typed ? error.code : 'CHECKER_ERROR', path: typed ? error.path : null,
      message: safeText(error?.message ?? error, 200), checker: CHECKER };
  }
}

/**
 * Independent oracle: enumerate an integer box and return the first
 * assignment satisfying every atom. A checked refutation must find none.
 */
export function searchBox(formulaInput, box) {
  const formula = validateFormula(formulaInput);
  const forms = normalizeFormula(formula);
  if (!isPlain(box)) throw inputError('INVALID_SHAPE', 'Expected a box', { path: '$.box' });
  let points = 1;
  const ranges = formula.vars.map((name) => {
    const range = box[name];
    if (!Array.isArray(range) || range.length !== 2 || !range.every(Number.isSafeInteger) || range[0] > range[1]) {
      throw inputError('INVALID_BOX', 'Each variable needs an integer [lo, hi] range', { path: `$.box.${name}` });
    }
    points *= range[1] - range[0] + 1;
    return range;
  });
  if (points > LIMITS.maxBoxPoints) throw inputError('BOX_TOO_LARGE', `Box exceeds ${LIMITS.maxBoxPoints} points`, { path: '$.box' });
  const values = ranges.map(([lo]) => lo);
  const rows = forms.map(({ terms, bound }) => ({ bound, terms: [...terms].map(([name, c]) => [formula.vars.indexOf(name), c]) }));
  const holds = () => rows.every(({ terms, bound }) => {
    let sum = 0n;
    for (const [index, c] of terms) sum += c * BigInt(values[index]);
    return sum <= bound;
  });
  for (let tested = 1; ; tested++) {
    if (holds()) return { tested, model: Object.fromEntries(formula.vars.map((name, i) => [name, values[i]])) };
    let i = values.length - 1;
    while (i >= 0 && values[i] === ranges[i][1]) { values[i] = ranges[i][0]; i--; }
    if (i < 0) return { tested, model: null };
    values[i]++;
  }
}

// The pilot accepts data only. A checker name and digest are public values.
// Authenticating the process that issued the record is a separate step.
export function certificateStatus(internal, native = null, pin = null) {
  if (!internal || internal.status !== 'checked') return { status: 'blocked', reason: internal?.code ?? 'NOT_CHECKED' };
  if (native === null) return { status: 'pilot-checked', reason: 'NATIVE_CHECK_NOT_RUN' };
  if (!isPlain(native) || native.version !== NATIVE_RECORD_VERSION) return { status: 'blocked', reason: 'NATIVE_RECORD_INVALID' };
  const unsupported = Array.isArray(native.unsupportedRules) ? native.unsupportedRules : null;
  if (unsupported === null || unsupported.length > 0) return { status: 'blocked', reason: 'NATIVE_UNSUPPORTED_RULES' };
  if (native.skippedSteps !== 0) return { status: 'blocked', reason: 'NATIVE_SKIPPED_STEPS' };
  if (native.strict !== true) return { status: 'blocked', reason: 'NATIVE_NOT_STRICT' };
  if (native.outcome !== 'valid') return { status: 'blocked', reason: 'NATIVE_NOT_VALID' };
  if (!isPlain(pin) || typeof pin.checker !== 'string' || typeof pin.checkerVersion !== 'string' || !SHA_PATTERN.test(pin.binarySha256 ?? '')) {
    return { status: 'pilot-checked', reason: 'NO_PINNED_CHECKER' };
  }
  if (native.checker !== pin.checker || native.checkerVersion !== pin.checkerVersion || native.binarySha256 !== pin.binarySha256) {
    return { status: 'pilot-checked', reason: 'CHECKER_PIN_MISMATCH' };
  }
  if (!SHA_PATTERN.test(native.proofSha256 ?? '') || !SHA_PATTERN.test(native.problemSha256 ?? '')) {
    return { status: 'blocked', reason: 'NATIVE_RECORD_UNBOUND' };
  }
  if (internal.proofSha256 !== native.proofSha256 || internal.formulaSha256 !== native.problemSha256) {
    return { status: 'blocked', reason: 'NATIVE_SUBJECT_MISMATCH' };
  }
  return { status: 'pilot-checked', reason: 'NATIVE_ORIGIN_UNVERIFIED' };
}
