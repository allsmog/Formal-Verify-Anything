// Isolated concrete evaluator for the fva.kani.arith/1 fragment, used for replay.
// It interprets the validated, typed AST only. It never loads, imports or runs the
// generated Rust, user code or any module named by input. Left-to-right
// evaluation, short-circuit && and ||, and lazy if-branches match Rust.

import { typeInfo, parseTypedLiteral } from './types.mjs';

class Panic {
  constructor(kind) { this.kind = kind; }
}

// Manual modular reduction. The finite oracle uses BigInt.asIntN/asUintN instead,
// so the two evaluators do not share wrap arithmetic.
function wrapTo(info, v) {
  let r = (v - info.min) % info.modulus;
  if (r < 0n) r += info.modulus;
  return r + info.min;
}

function arith(op, mode, info, x, y, overflow) {
  const exact = op === 'add' ? x + y : op === 'sub' ? x - y : x * y;
  if (exact >= info.min && exact <= info.max) return exact;
  if (mode === 'saturating') return exact < info.min ? info.min : info.max;
  if (mode === 'wrapping') return wrapTo(info, exact);
  if (overflow === 'panic') throw new Panic(`${op}-overflow`);
  return wrapTo(info, exact);
}

function divide(op, info, x, y) {
  if (y === 0n) throw new Panic(`${op}-zero`);
  // Rust panics on MIN / -1 and MIN % -1 regardless of overflow-checks.
  if (info.signed && x === info.min && y === -1n) throw new Panic(`${op}-overflow`);
  return op === 'div' ? x / y : x % y;
}

function evalNode(n, env, overflow) {
  if (Object.hasOwn(n, 'var')) {
    if (!env.has(n.var)) throw new Error(`unbound variable ${n.var}`);
    return env.get(n.var);
  }
  if (Object.hasOwn(n, 'lit')) return parseTypedLiteral(n.type, n.lit);
  const ev = (i) => evalNode(n.args[i], env, overflow);
  switch (n.op) {
    case 'add': case 'sub': case 'mul': {
      const x = ev(0); const y = ev(1);
      return arith(n.op, n.mode, typeInfo(n.type), x, y, overflow);
    }
    case 'div': case 'rem': {
      const x = ev(0); const y = ev(1);
      return divide(n.op, typeInfo(n.type), x, y);
    }
    case 'min': { const x = ev(0); const y = ev(1); return y < x ? y : x; }
    case 'max': { const x = ev(0); const y = ev(1); return y >= x ? y : x; }
    case 'cast': return wrapTo(typeInfo(n.to), ev(0));
    case 'lt': { const x = ev(0); return x < ev(1); }
    case 'le': { const x = ev(0); return x <= ev(1); }
    case 'gt': { const x = ev(0); return x > ev(1); }
    case 'ge': { const x = ev(0); return x >= ev(1); }
    case 'eq': { const x = ev(0); return x === ev(1); }
    case 'ne': { const x = ev(0); return x !== ev(1); }
    case 'and': return ev(0) ? ev(1) : false;
    case 'or': return ev(0) ? true : ev(1);
    case 'not': return !ev(0);
    case 'if': return ev(0) ? ev(1) : ev(2);
    default: throw new Error(`operator ${n.op} reached the evaluator unvalidated`);
  }
}

function guarded(fn) {
  try {
    return { ok: true, value: fn() };
  } catch (e) {
    if (e instanceof Panic) return { ok: false, panic: e.kind };
    throw e;
  }
}

/**
 * Run the recorded harness on one concrete assignment.
 * @param {object} typed typed AST from validateSpec
 * @param {Map<string, bigint|boolean>} assignment one value per parameter
 * @param {'panic'|'wrap'} overflow semantic setting from the recorded build
 * @returns {{outcome: 'pass'|'assert-failed'|'panic'|'assumption-violated', stage?: string,
 *   panic?: string, assumption?: number, result?: bigint|boolean, sides?: Array<bigint|boolean>}}
 */
export function runHarness(typed, assignment, overflow) {
  for (const p of typed.params) if (!assignment.has(p.name)) throw new Error(`missing value for ${p.name}`);
  for (let i = 0; i < typed.assume.length; i += 1) {
    const r = guarded(() => evalNode(typed.assume[i], assignment, overflow));
    if (!r.ok) return { outcome: 'panic', stage: 'assume', panic: r.panic, assumption: i };
    if (r.value !== true) return { outcome: 'assumption-violated', assumption: i };
  }
  const call = guarded(() => evalNode(typed.body, assignment, overflow));
  if (!call.ok) return { outcome: 'panic', stage: 'function', panic: call.panic };
  const env = new Map([...assignment, ['result', call.value]]);
  const prop = guarded(() => evalNode(typed.property, env, overflow));
  if (!prop.ok) return { outcome: 'panic', stage: 'property', panic: prop.panic, result: call.value };
  const out = { outcome: prop.value ? 'pass' : 'assert-failed', result: call.value };
  if (!prop.value && (typed.property.op === 'eq' || typed.property.op === 'ne')) {
    const sides = guarded(() => typed.property.args.map((a) => evalNode(a, env, overflow)));
    if (sides.ok) out.sides = sides.value;
  }
  return out;
}
