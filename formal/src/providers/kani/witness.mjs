// FVA-052 width-correct decoding of a satisfying assignment into a validated observation.
// Two sources are accepted: Kani concrete-playback byte vectors and SMT-LIB style
// bit-vector constants. A value becomes an observation only when its encoded width
// equals the declared width, its signedness is applied from the declared type (never
// from the producer's rendering) and it re-encodes to the identical bytes. A value
// becomes a witness only when the original predicate (assumptions hold, property
// fails) is re-evaluated on it by the isolated evaluator.

import { fromLeBytes, parseTypedLiteral, renderValue, toLeBytes, typeInfo } from './types.mjs';
import { runHarness } from './evaluate.mjs';

const fail = (reasons) => ({ ok: false, assignment: null, observations: [], reasons });

function finishObservations(params, raw) {
  const reasons = [];
  const assignment = new Map();
  const observations = [];
  params.forEach((p, i) => {
    const { value, bytes, source } = raw[i];
    // Round trip: the declared type must reproduce the exact producer bytes.
    const again = toLeBytes(p.type, value);
    if (bytes && (again.length !== bytes.length || again.some((b, k) => b !== bytes[k]))) {
      reasons.push(`round-trip-mismatch:${p.name}`);
      return;
    }
    assignment.set(p.name, value);
    observations.push({ name: p.name, type: p.type, value: renderValue(value), bytes: again, source });
  });
  return reasons.length ? fail(reasons) : { ok: true, assignment, observations, reasons };
}

/**
 * Decode Kani concrete-playback values in nondeterministic-call order.
 * A producer comment that is a literal must equal the value under the declared type.
 */
export function decodePlaybackValues(params, playback) {
  if (playback?.status !== 'decoded') return fail([`playback-${playback?.status ?? 'absent'}`]);
  if (playback.values.length !== params.length) return fail(['value-count-mismatch']);
  const reasons = [];
  const raw = [];
  params.forEach((p, i) => {
    const { bytes, comment } = playback.values[i];
    const d = fromLeBytes(p.type, bytes);
    if (!d.ok) { reasons.push(`${d.reason}:${p.name}`); return; }
    if (comment !== null && comment !== undefined) {
      const hinted = parseTypedLiteral(p.type, comment.trim());
      if (hinted === null && /^-?\d+$/.test(comment.trim())) reasons.push(`interpretation-mismatch:${p.name}`);
      else if (hinted === null) reasons.push(`unrecognized-value-comment:${p.name}`);
      else if (hinted !== d.value) reasons.push(`interpretation-mismatch:${p.name}`);
    }
    raw.push({ value: d.value, bytes, source: 'kani-concrete-playback' });
  });
  return reasons.length ? fail(reasons) : finishObservations(params, raw);
}

const BV_HEX = /^#x([0-9a-fA-F]{1,32})$/;
const BV_BIN = /^#b([01]{1,128})$/;
const BV_IDX = /^\(_ bv(0|[1-9]\d{0,38}) (\d{1,3})\)$/;

function decodeBitVector(type, text) {
  const info = typeInfo(type);
  if (info.kind === 'bool') {
    if (text === 'true' || text === 'false') return { ok: true, value: text === 'true' };
    return { ok: false, reason: 'not-a-bool' };
  }
  let raw;
  let width;
  let m;
  if ((m = BV_HEX.exec(text))) { raw = BigInt(`0x${m[1]}`); width = m[1].length * 4; }
  else if ((m = BV_BIN.exec(text))) { raw = BigInt(`0b${m[1]}`); width = m[1].length; }
  else if ((m = BV_IDX.exec(text))) { raw = BigInt(m[1]); width = Number(m[2]); }
  else return { ok: false, reason: /^-?\d+$/.test(text) ? 'unsized-value' : 'unrecognized-value' };
  if (width !== info.bits) return { ok: false, reason: 'width-mismatch' };
  if (raw >= info.modulus) return { ok: false, reason: 'value-exceeds-width' };
  return { ok: true, value: info.signed && raw > info.max ? raw - info.modulus : raw };
}

/**
 * Decode an SMT-style model { name: '#xff' | '#b..' | '(_ bvN W)' | 'true' | 'false' }.
 * Decimal integers without a width are refused: they cannot fix signedness.
 */
export function decodeBitVectorAssignment(params, model) {
  if (model === null || typeof model !== 'object' || Array.isArray(model)) return fail(['model-not-object']);
  const names = new Set(params.map((p) => p.name));
  const reasons = Object.keys(model).filter((k) => !names.has(k)).map((k) => `unexpected-variable:${String(k).slice(0, 40)}`);
  const raw = [];
  for (const p of params) {
    if (!Object.hasOwn(model, p.name) || typeof model[p.name] !== 'string') { reasons.push(`missing-value:${p.name}`); continue; }
    const d = decodeBitVector(p.type, model[p.name].trim());
    if (!d.ok) { reasons.push(`${d.reason}:${p.name}`); continue; }
    raw.push({ value: d.value, bytes: null, source: 'smt-bitvector' });
  }
  return reasons.length ? fail(reasons) : finishObservations(params, raw);
}

/**
 * Re-evaluate the original predicate on a decoded assignment.
 * status 'witness' only when every assumption holds and the property fails or panics.
 */
export function validateObservation(typed, decoded, overflow) {
  if (!decoded.ok) return { status: 'rejected', reasons: decoded.reasons, observations: [] };
  const run = runHarness(typed, decoded.assignment, overflow);
  const observed = {
    outcome: run.outcome,
    ...(run.stage ? { stage: run.stage } : {}),
    ...(run.panic ? { panic: run.panic } : {}),
    ...(run.result !== undefined ? { result: renderValue(run.result) } : {}),
    ...(run.sides ? { sides: run.sides.map(renderValue) } : {}),
  };
  if (run.outcome === 'assumption-violated') {
    return { status: 'rejected', reasons: [`assumption-violated:${run.assumption}`], observations: decoded.observations, observed };
  }
  if (run.outcome === 'pass') return { status: 'rejected', reasons: ['property-holds'], observations: decoded.observations, observed };
  return { status: 'witness', reasons: [], observations: decoded.observations, observed };
}
