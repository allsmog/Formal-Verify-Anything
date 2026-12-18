// FVA-042 concrete replay of a Kani-derived finite counterexample, and the
// classification of one captured run against its recorded harness.
// Replay re-evaluates the recorded fragment in the isolated evaluator. It never
// compiles or executes the generated Rust or any imported code, so a reproduced
// counterexample shows agreement with the recorded semantic profile, not with a
// compiled binary.

import { canonicalize } from '../../review/canonical.mjs';
import { decodeKaniOutput } from './decode.mjs';
import { generateHarness, harnessPath, SETTINGS_KEYS } from './harness.mjs';
import { SEMANTIC_PROFILE } from './types.mjs';
import { decodePlaybackValues, validateObservation } from './witness.mjs';

export const ASSESSMENT_KIND = 'fva.kani.assessment/1';

const canonicalOrNull = (v) => {
  try { return canonicalize(v); } catch { return null; }
};

/** Exact comparison of the recorded settings with the settings a run reports. Never throws. */
export function compareSettings(recorded, used) {
  const differences = [];
  const usable = used !== null && typeof used === 'object' && !Array.isArray(used);
  for (const k of SETTINGS_KEYS) {
    if (!usable || !Object.hasOwn(used, k)) differences.push({ field: k, kind: 'missing' });
    else {
      const got = canonicalOrNull(used[k]);
      if (got === null || got !== canonicalize(recorded[k])) differences.push({ field: k, kind: 'differs' });
    }
  }
  if (usable) for (const k of Object.keys(used)) if (!SETTINGS_KEYS.includes(k)) differences.push({ field: k.slice(0, 64), kind: 'extra' });
  return { match: differences.length === 0, differences };
}

/**
 * Replay a decoded failure on the recorded harness.
 * reproduced only when the decoded inputs are width-correct, satisfy every
 * assumption and produce a failure that Kani also reported for this harness.
 */
export function replayCounterexample(generated, decoded) {
  const base = { performed: true, method: 'isolated-fragment-evaluation', profile: SEMANTIC_PROFILE, executedImports: false };
  if (decoded.outcome !== 'failure-reported') return { ...base, performed: false, status: 'not-applicable', reasons: [`decoder-outcome-${decoded.outcome}`] };
  const values = decodePlaybackValues(generated.typed.params, decoded.playback);
  if (!values.ok) return { ...base, status: 'not-reproduced', reasons: [...decoded.playback.reasons, ...values.reasons], observations: [] };
  const verdict = validateObservation(generated.typed, values, generated.spec.settings.overflow);
  if (verdict.status !== 'witness') {
    return { ...base, status: 'not-reproduced', reasons: verdict.reasons, observations: verdict.observations, observed: verdict.observed };
  }
  const o = verdict.observed;
  const matches = decoded.failures.filter((f) => (o.outcome === 'assert-failed' ? f.category === 'fva-property' : f.panic === o.panic));
  if (!matches.length) {
    return { ...base, status: 'not-reproduced', reasons: ['failure-kind-not-reported-by-kani'], observations: verdict.observations, observed: o };
  }
  return { ...base, status: 'reproduced', reasons: [], observations: verdict.observations, observed: o, matchedChecks: matches.map((m) => m.number) };
}

/**
 * Classify one captured Kani run. Inputs are data only:
 * { spec, run: { settings, exitCode, output } }. Never promotable.
 */
export function assessKaniRun({ spec, run }) {
  const generated = generateHarness(spec);
  const out = {
    kind: ASSESSMENT_KIND, specSha256: generated.specSha256, harness: harnessPath(generated.spec),
    profile: SEMANTIC_PROFILE, status: 'unknown', reasons: [], decoded: null, replay: null,
    claim: null, promotable: false, qualification: 'experimental-unqualified',
  };
  const settings = compareSettings(generated.spec.settings, run?.settings);
  out.settings = settings;
  if (!settings.match) {
    out.status = 'settings-mismatch';
    out.reasons.push(...settings.differences.map((d) => `setting-${d.kind}:${d.field}`));
    return out;
  }
  const decoded = decodeKaniOutput(run?.output ?? '', { harness: out.harness, kaniVersion: generated.spec.settings.kaniVersion });
  out.decoded = decoded;
  if (!Number.isInteger(run?.exitCode)) out.reasons.push('exit-code-missing');
  else if (decoded.outcome === 'bounded-success' && run.exitCode !== 0) out.reasons.push('exit-code-contradicts-success');
  else if (decoded.verdict === 'FAILED' && run.exitCode === 0) out.reasons.push('exit-code-contradicts-failure');
  if (out.reasons.length) return out;

  switch (decoded.outcome) {
    case 'bounded-success':
      out.status = 'bounded-result';
      out.claim = `No failing check for ${out.harness} under the recorded harness, input widths, assumptions, `
        + `unwind bound ${generated.spec.harness.unwind} and settings. Experimental and unqualified.`;
      break;
    case 'failure-reported': {
      out.replay = replayCounterexample(generated, decoded);
      out.status = out.replay.status === 'reproduced' ? 'counterexample-replayed' : 'counterexample-not-reproduced';
      if (decoded.unwindFailed) out.reasons.push('unwind-assertion-failed');
      if (out.replay.status === 'reproduced') {
        out.claim = `Counterexample reproduced under ${SEMANTIC_PROFILE} with overflow ${generated.spec.settings.overflow}. `
          + 'The compiled binary was not executed.';
      } else out.reasons.push(...out.replay.reasons);
      break;
    }
    case 'unwind-failure':
      out.status = 'blocked-unwind';
      out.reasons.push('unwind-assertion-failed');
      break;
    case 'vacuous':
      out.status = 'vacuous';
      out.reasons.push(...decoded.reasons);
      break;
    default:
      out.status = 'unknown';
      out.reasons.push(...decoded.reasons);
  }
  return out;
}
