// Untrusted proof generator for the LIA pilot (FVA-051). Experimental only.
//
// Fourier-Motzkin elimination over normalized forms, with a gcd tightening cut
// after every derived row. Each derived row records the rule that produced it,
// so a successful run emits a fva.pilot.lia-proof/1 refutation for the strict
// checker in lia.mjs. Nothing here is trusted: every proof must pass
// checkProof before it counts.
//
// 'no-certificate' means elimination ended without a contradiction. It is not a
// satisfiability result: tightening alone is incomplete for integers.

import { validateFormula, normalizeFormula, formToJson, PROOF_VERSION } from './lia.mjs';

const abs = (n) => (n < 0n ? -n : n);
function gcd(a, b) {
  let x = abs(a);
  let y = abs(b);
  while (y !== 0n) { const t = x % y; x = y; y = t; }
  return x;
}
function floorDiv(a, b) {
  const q = a / b;
  return a % b !== 0n && (a < 0n) !== (b < 0n) ? q - 1n : q;
}

export const PROVER = Object.freeze({ id: 'fva.pilot.fm-prover', version: '1', trusted: false });

/**
 * Try to refute a conjunction of linear atoms.
 * @returns {{status: 'proved', proof: object} | {status: 'no-certificate'|'gave-up', reason: string}}
 */
export function proveUnsat(formulaInput, { maxRows = 4000, maxSteps = 20000 } = {}) {
  const formula = validateFormula(formulaInput);
  const steps = [];
  const emit = (fields) => {
    const id = `s${steps.length}`;
    steps.push({ id, ...fields });
    return id;
  };
  const keyOf = (form) => JSON.stringify(formToJson(form));
  const tighten = (row) => {
    if (row.form.terms.size === 0) return row;
    let g = 0n;
    for (const c of row.form.terms.values()) g = gcd(g, c);
    if (g <= 1n) return row;
    const form = { terms: new Map([...row.form.terms].map(([name, c]) => [name, c / g])), bound: floorDiv(row.form.bound, g) };
    return { form, id: emit({ rule: 'tighten', premise: row.id, conclusion: formToJson(form) }) };
  };
  const finish = (row) => {
    const last = emit({ rule: 'contradiction', premise: row.id });
    const byId = new Map(steps.map(entry => [entry.id, entry]));
    const needed = new Set();
    const stack = [last];
    while (stack.length) {
      const id = stack.pop();
      if (needed.has(id)) continue;
      needed.add(id);
      const entry = byId.get(id);
      if (entry.premise) stack.push(entry.premise);
      if (entry.premises) for (const p of entry.premises) stack.push(p.step);
    }
    return { status: 'proved', proof: { version: PROOF_VERSION, steps: steps.filter(entry => needed.has(entry.id)) } };
  };
  const isContradiction = (row) => row.form.terms.size === 0 && row.form.bound < 0n;

  let rows = normalizeFormula(formula).map((form, index) => tighten({ form, id: emit({ rule: 'assume', index, conclusion: formToJson(form) }) }));
  for (const name of formula.vars) {
    const hit = rows.find(isContradiction);
    if (hit) return finish(hit);
    const positive = [];
    const negative = [];
    const keep = [];
    for (const row of rows) {
      const c = row.form.terms.get(name);
      if (c === undefined) {
        if (row.form.terms.size > 0 || row.form.bound < 0n) keep.push(row);
      } else (c > 0n ? positive : negative).push(row);
    }
    const seen = new Set(keep.map(row => keyOf(row.form)));
    for (const p of positive) {
      for (const n of negative) {
        const a = p.form.terms.get(name);
        const b = -n.form.terms.get(name);
        const g = gcd(a, b);
        const kp = b / g;
        const kn = a / g;
        const terms = new Map();
        for (const [v, c] of p.form.terms) terms.set(v, c * kp);
        for (const [v, c] of n.form.terms) terms.set(v, (terms.get(v) ?? 0n) + c * kn);
        for (const [v, c] of [...terms]) if (c === 0n) terms.delete(v);
        const form = { terms, bound: p.form.bound * kp + n.form.bound * kn };
        if (form.terms.size === 0 && form.bound >= 0n) continue;
        const key = keyOf(form);
        if (seen.has(key)) continue;
        seen.add(key);
        const id = emit({ rule: 'combine', premises: [{ step: p.id, coeff: kp.toString() }, { step: n.id, coeff: kn.toString() }], conclusion: formToJson(form) });
        keep.push(tighten({ form, id }));
        if (keep.length > maxRows || steps.length > maxSteps) return { status: 'gave-up', reason: 'ROW_LIMIT' };
      }
    }
    rows = keep;
  }
  const hit = rows.find(isContradiction);
  return hit ? finish(hit) : { status: 'no-certificate', reason: 'NO_CONTRADICTION_DERIVED' };
}
