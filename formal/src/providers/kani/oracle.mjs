// Finite oracle for the fva.kani.arith/1 fragment.
// A second evaluator, written apart from evaluate.mjs: the AST is compiled once
// into plain closures (no eval, no Function constructor) and wrapping uses
// BigInt.asIntN/asUintN. Diversity reduces shared mistakes but this is not an
// independent verification of the fragment semantics.
// Enumeration is exhaustive over a bounded domain in a fixed lexicographic order
// (first parameter outermost, ascending), so the first witness is stable.

import { renderValue, typeInfo } from './types.mjs';

export const ORACLE_ID = 'fva.kani.finite-oracle';
export const ORACLE_VERSION = '1';
export const DEFAULT_MAX_POINTS = 1 << 20;
export const HARD_MAX_POINTS = 1 << 22;

const PANIC = Symbol('panic');
const panic = (kind) => { const e = new Error(kind); e[PANIC] = kind; throw e; };
const wrapper = (info) => (info.signed ? (v) => BigInt.asIntN(info.bits, v) : (v) => BigInt.asUintN(info.bits, v));

function compile(n, slots, overflow) {
  // Typed nodes carry .type; bool comparisons and logic do not need width.
  if (Object.hasOwn(n, 'var')) {
    const i = slots.get(n.var);
    return (vals) => vals[i];
  }
  if (Object.hasOwn(n, 'lit')) {
    const v = n.type === 'bool' ? n.lit === 'true' : BigInt(n.lit);
    return () => v;
  }
  const [a, b, c] = n.args.map((x) => compile(x, slots, overflow));
  const info = n.type ? typeInfo(n.type) : null;
  const sameWidth = (x) => (info.signed ? BigInt.asIntN(info.bits, x) === x : BigInt.asUintN(info.bits, x) === x);
  switch (n.op) {
    case 'add': case 'sub': case 'mul': {
      const f = n.op === 'add' ? (x, y) => x + y : n.op === 'sub' ? (x, y) => x - y : (x, y) => x * y;
      const wrap = wrapper(info);
      if (n.mode === 'wrapping') return (v) => wrap(f(a(v), b(v)));
      if (n.mode === 'saturating') {
        return (v) => {
          const r = f(a(v), b(v));
          if (sameWidth(r)) return r;
          return r < 0n ? (info.signed ? -(1n << BigInt(info.bits - 1)) : 0n) : (info.signed ? (1n << BigInt(info.bits - 1)) - 1n : (1n << BigInt(info.bits)) - 1n);
        };
      }
      return (v) => {
        const r = f(a(v), b(v));
        if (sameWidth(r)) return r;
        return overflow === 'panic' ? panic(`${n.op}-overflow`) : wrap(r);
      };
    }
    case 'div': case 'rem': return (v) => {
      const x = a(v); const y = b(v);
      if (y === 0n) return panic(`${n.op}-zero`);
      const q = n.op === 'div' ? x / y : x % y;
      // MIN / -1 is the only quotient that leaves the width; Rust panics for both / and %.
      if (n.op === 'div' ? !sameWidth(q) : (info.signed && y === -1n && !sameWidth(-x))) return panic(`${n.op}-overflow`);
      return q;
    };
    case 'min': return (v) => { const x = a(v); const y = b(v); return x <= y ? x : y; };
    case 'max': return (v) => { const x = a(v); const y = b(v); return x > y ? x : y; };
    case 'cast': { const w = wrapper(typeInfo(n.to)); return (v) => w(a(v)); }
    case 'lt': return (v) => a(v) < b(v);
    case 'le': return (v) => a(v) <= b(v);
    case 'gt': return (v) => a(v) > b(v);
    case 'ge': return (v) => a(v) >= b(v);
    case 'eq': return (v) => a(v) === b(v);
    case 'ne': return (v) => a(v) !== b(v);
    case 'and': return (v) => a(v) && b(v);
    case 'or': return (v) => a(v) || b(v);
    case 'not': return (v) => !a(v);
    case 'if': return (v) => (a(v) ? b(v) : c(v));
    default: throw new Error(`operator ${n.op} reached the oracle unvalidated`);
  }
}

function attempt(f, vals) {
  try {
    return { value: f(vals) };
  } catch (e) {
    if (e && e[PANIC]) return { panic: e[PANIC] };
    throw e;
  }
}

/** Resolve a per-parameter domain. Omitted parameters use their full type range. */
export function resolveDomain(params, restrict = {}) {
  const reasons = [];
  const axes = params.map((p) => {
    const info = typeInfo(p.type);
    if (info.kind === 'bool') {
      if (Object.hasOwn(restrict, p.name)) reasons.push(`bool-restriction-unsupported:${p.name}`);
      return { name: p.name, type: p.type, values: [false, true], full: true };
    }
    const r = restrict[p.name];
    let lo = info.min; let hi = info.max;
    if (r !== undefined) {
      const bound = (x) => (typeof x === 'string' && /^-?(0|[1-9]\d{0,39})$/.test(x) ? BigInt(x) : Number.isSafeInteger(x) ? BigInt(x) : null);
      const min = bound(r?.min); const max = bound(r?.max);
      if (min === null || max === null) reasons.push(`invalid-range:${p.name}`);
      else {
        lo = min; hi = max;
        if (lo < info.min || hi > info.max || lo > hi) reasons.push(`range-outside-type:${p.name}`);
      }
    }
    return { name: p.name, type: p.type, lo, hi, full: lo === info.min && hi === info.max };
  });
  for (const k of Object.keys(restrict)) if (!params.some((p) => p.name === k)) reasons.push(`unknown-parameter:${k.slice(0, 40)}`);
  const size = axes.reduce((acc, ax) => acc * (ax.values ? BigInt(ax.values.length) : ax.hi - ax.lo + 1n), 1n);
  return { axes, size, full: axes.every((a) => a.full), reasons };
}

// Callers must check the domain size first. The point array is reused.
export function forEachPoint(axes, visit) {
  const vals = new Array(axes.length);
  const walk = (k) => {
    if (k === axes.length) { visit(vals); return; }
    const ax = axes[k];
    if (ax.values) { for (const v of ax.values) { vals[k] = v; walk(k + 1); } return; }
    for (let v = ax.lo; v <= ax.hi; v += 1n) { vals[k] = v; walk(k + 1); }
  };
  walk(0);
}

/**
 * Exhaustively evaluate the harness on a bounded domain.
 * Returns denominators, failure counts by kind and the first failure in order.
 */
export function runFiniteOracle(typed, overflow, { restrict = {}, maxPoints = DEFAULT_MAX_POINTS } = {}) {
  const limit = Math.min(maxPoints, HARD_MAX_POINTS);
  const domain = resolveDomain(typed.params, restrict);
  const base = {
    engine: ORACLE_ID, version: ORACLE_VERSION, overflow,
    domain: {
      coverage: domain.full ? 'full-type-domain' : 'restricted',
      points: domain.size.toString(),
      axes: domain.axes.map((a) => ({ name: a.name, type: a.type, ...(a.values ? { values: a.values.map(String) } : { min: renderValue(a.lo), max: renderValue(a.hi) }) })),
    },
  };
  if (domain.reasons.length) return { ...base, status: 'refused', reasons: domain.reasons };
  if (domain.size > BigInt(limit)) return { ...base, status: 'refused', reasons: [`domain-too-large:${domain.size}>${limit}`] };

  const point = compileHarness(typed, overflow);
  const counts = { tested: 0, excluded: 0, passed: 0, failures: 0 };
  const kinds = {};
  let first = null;
  const visit = (vals) => {
    const r = point(vals, first === null);
    if (r.outcome === 'excluded') { counts.excluded += 1; return; }
    counts.tested += 1;
    if (r.outcome === 'pass') { counts.passed += 1; return; }
    counts.failures += 1;
    kinds[r.outcome] = (kinds[r.outcome] ?? 0) + 1;
    if (!first) first = { inputs: Object.fromEntries(typed.params.map((p, i) => [p.name, renderValue(vals[i])])), ...r };
  };
  forEachPoint(domain.axes, visit);
  return {
    ...base, status: 'completed',
    verdict: counts.failures ? 'failure-found' : counts.tested ? 'no-failure-on-domain' : 'vacuous-domain',
    ...counts, kinds, first, reasons: [],
  };
}

/**
 * Compile the harness into one point evaluator. Outcomes: excluded (an assumption
 * is false), pass, assert-failed or a panic kind such as add-overflow.
 */
export function compileHarness(typed, overflow) {
  const n = typed.params.length;
  const slots = new Map([...typed.params.map((p, i) => [p.name, i]), ['result', n]]);
  const assumes = typed.assume.map((a) => compile(a, slots, overflow));
  const body = compile(typed.body, slots, overflow);
  const prop = compile(typed.property, slots, overflow);
  const sideFns = typed.property.op === 'eq' || typed.property.op === 'ne' ? typed.property.args.map((x) => compile(x, slots, overflow)) : null;
  return (inputs, withSides = true) => {
    const vals = [...inputs.slice(0, n), undefined];
    for (const as of assumes) {
      const r = attempt(as, vals);
      if (r.panic) return { outcome: r.panic, stage: 'assume' };
      if (!r.value) return { outcome: 'excluded' };
    }
    const call = attempt(body, vals);
    if (call.panic) return { outcome: call.panic, stage: 'function' };
    vals[n] = call.value;
    const p = attempt(prop, vals);
    if (p.panic) return { outcome: p.panic, stage: 'property', result: renderValue(call.value) };
    if (p.value) return { outcome: 'pass', result: renderValue(call.value) };
    const out = { outcome: 'assert-failed', stage: 'property', result: renderValue(call.value) };
    if (sideFns && withSides) {
      const s = sideFns.map((f) => attempt(f, vals));
      if (s.every((x) => !x.panic)) out.sides = s.map((x) => renderValue(x.value));
    }
    return out;
  };
}

/** Evaluate the oracle at exactly one decoded point (values as decimal strings or booleans). */
export function oracleAt(typed, overflow, inputs) {
  const vals = typed.params.map((p) => {
    const v = inputs?.[p.name];
    if (p.type === 'bool') return v === true || v === 'true' ? true : v === false || v === 'false' ? false : null;
    return typeof v === 'string' && /^-?\d{1,40}$/.test(v) ? BigInt(v) : null;
  });
  const inDomain = typed.params.every((p, i) => {
    const info = typeInfo(p.type);
    return info.kind === 'bool' ? typeof vals[i] === 'boolean'
      : typeof vals[i] === 'bigint' && vals[i] >= info.min && vals[i] <= info.max;
  });
  if (!inDomain) return { outcome: 'out-of-type-range' };
  return compileHarness(typed, overflow)(vals);
}
