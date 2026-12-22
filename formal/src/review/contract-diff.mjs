// Compare two contracts against the SAME candidate implementation. This
// measures observable differences on its outputs, never logical implication.
import { isDeepStrictEqual as equal } from 'node:util';
import path from 'node:path';
import { validateSpec } from '../providers/kani/harness.mjs';
import { compileHarness, DEFAULT_MAX_POINTS, forEachPoint, resolveDomain } from '../providers/kani/oracle.mjs';
import { renderValue } from '../providers/kani/types.mjs';
import { digestObject, parseStrictJson } from './canonical.mjs';
import { readRegularFile } from './scope.mjs';
import { EXIT, inputError } from './errors.mjs';

function checked(input, label) {
  const result = validateSpec(input);
  if (!result.ok) throw inputError('INVALID_HARNESS', `Invalid ${label} harness (${result.error.code})`, { path: result.error.path });
  return result;
}

export function compareContracts(baseline, candidate) {
  const a = checked(baseline, 'baseline');
  const b = checked(candidate, 'candidate');
  const meta = { schema: 'fva.contract-diff/1', implementation: 'candidate',
    baselineSha256: digestObject(a.spec), candidateSha256: digestObject(b.spec) };
  const hold = reason => ({ ...meta, status: 'HOLD', exitCode: EXIT.HOLD, reasons: [reason], counts: null });
  if (a.spec.function.name !== b.spec.function.name || !equal(a.typed.params, b.typed.params) ||
      a.typed.returns !== b.typed.returns) return hold('signature_changed');
  if (!equal(a.spec.settings, b.spec.settings)) return hold('settings_changed');
  const { axes, size, reasons: domainErrors } = resolveDomain(b.typed.params, Object.create(null));
  if (domainErrors.length) return hold('unsupported_domain');
  if (size > BigInt(DEFAULT_MAX_POINTS)) return hold('domain_too_large');

  const overflow = b.spec.settings.overflow;
  const before = compileHarness({ ...a.typed, body: b.typed.body }, overflow);
  const after = compileHarness(b.typed, overflow);
  const counts = { points: Number(size), baselineAdmitted: 0, candidateAdmitted: 0, removed: 0, added: 0,
    baselineFailures: 0, candidateFailures: 0, hiddenFailures: 0, relaxedFailures: 0, assumptionPanics: 0 };
  const witnesses = {};
  forEachPoint(axes, vals => {
    const old = before(vals), next = after(vals);
    function record(key) {
      counts[key]++;
      witnesses[key] ??= { inputs: Object.fromEntries(axes.map((ax, i) => [ax.name, renderValue(vals[i])])), before: old, after: next };
    }
    const left = old.outcome !== 'excluded' && old.stage !== 'assume';
    const right = next.outcome !== 'excluded' && next.stage !== 'assume';
    const failed = left && old.outcome !== 'pass';
    if (left) counts.baselineAdmitted++;
    if (right) counts.candidateAdmitted++;
    if (failed) record('baselineFailures');
    if (right && next.outcome !== 'pass') record('candidateFailures');
    if (old.stage === 'assume' || next.stage === 'assume') return record('assumptionPanics');
    if (left && !right) record('removed');
    if (!left && right) record('added');
    if (failed && !right) record('hiddenFailures');
    if (failed && next.outcome === 'pass') record('relaxedFailures');
  });

  const reasons = [];
  if (counts.assumptionPanics) reasons.push('assumption_panic');
  if (!counts.baselineAdmitted || !counts.candidateAdmitted) reasons.push('empty_domain');
  if (counts.hiddenFailures) reasons.push('failures_excluded');
  if (counts.relaxedFailures) reasons.push('failures_now_pass');
  if (counts.removed) reasons.push('domain_narrowed');
  if (counts.added) reasons.push('domain_expanded');
  for (const key of ['assume', 'property', 'name', 'unwind']) {
    if (!equal(a.spec.harness[key], b.spec.harness[key])) reasons.push(`${key}_changed`);
  }
  if (counts.candidateFailures) reasons.push('candidate_fails');
  return { ...meta, counts, witnesses, reasons, status: reasons.length ? 'HOLD' : 'UNCHANGED',
    exitCode: reasons.length ? EXIT.HOLD : EXIT.OK };
}

export async function contractDiff({ base, against, cwd = process.cwd() }) {
  async function load(file) {
    const label = path.basename(file);
    const { bytes } = await readRegularFile(path.resolve(cwd, file), 128 * 1024, label);
    return parseStrictJson(bytes, { path: label });
  }
  return compareContracts(await load(base), await load(against));
}

export function renderContractDiff({ status, reasons, counts, witnesses }) {
  const lines = [`${status}  ${reasons.join(', ')}`.trim(), 'Both contracts use the candidate implementation. Review only.'];
  if (counts) {
    lines.push(`Admitted ${counts.baselineAdmitted} -> ${counts.candidateAdmitted} of ${counts.points} inputs`,
      `Failures ${counts.baselineFailures} -> ${counts.candidateFailures}. Excluded ${counts.hiddenFailures}. Now passing ${counts.relaxedFailures}.`);
    for (const [key, witness] of Object.entries(witnesses)) lines.push(`${key}  ${JSON.stringify(witness)}`);
  }
  return lines.join('\n');
}
