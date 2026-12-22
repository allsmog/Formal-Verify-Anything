// FVA-040 recorded Kani harness and exact build settings, and FVA-049 changed-build
// staleness. Builds an inert evidence record from a validated spec: input widths,
// unwind bound, assumptions, property, settings, file digests and the planned argv.
// Nothing is provisioned, compiled or executed here.

import {
  COVER_MESSAGE, PROPERTY_MESSAGE, SETTINGS_KEYS, acceptedArgv, boundMessage, expectedPanicChecks,
  generateHarness, harnessPath, renderRust,
} from '../../formal/src/providers/kani/harness.mjs';
import { SEMANTIC_PROFILE, typeInfo } from '../../formal/src/providers/kani/types.mjs';
import { compareSettings } from '../../formal/src/providers/kani/replay.mjs';

export const RECORD_KIND = 'fva.kani.harness-record/1';

/**
 * Planned argv for the worker. Flags are not verified against a pinned Kani
 * installation; the record says so and the plan carries blockers instead of guesses.
 */
function planArgv(spec) {
  const blockers = [];
  const [argv] = acceptedArgv(spec);
  if (spec.settings.overflow === 'wrap') {
    blockers.push({ code: 'overflow-flag-unmapped', message: 'Kani checks arithmetic overflow by default; the flag that matches wrap semantics has not been reviewed for the pinned version' });
  }
  return { argv, reviewed: false, blockers };
}

export function recordHarness(spec) {
  const g = generateHarness(spec);
  const plan = planArgv(g.spec);
  return {
    kind: RECORD_KIND,
    id: g.spec.id,
    specSha256: g.specSha256,
    subjectSha256: g.subjectSha256,
    profile: SEMANTIC_PROFILE,
    function: g.spec.function.name,
    harness: harnessPath(g.spec),
    inputs: g.typed.params.map((p) => {
      const info = typeInfo(p.type);
      return {
        name: p.name, type: p.type, bits: info.bits, signed: info.signed,
        ...(info.kind === 'int' ? { min: info.min.toString(), max: info.max.toString() } : { values: ['false', 'true'] }),
      };
    }),
    returns: g.typed.returns,
    unwind: g.spec.harness.unwind,
    assumptions: g.typed.assume.map(renderRust),
    property: renderRust(g.typed.property),
    expectedChecks: {
      property: boundMessage(PROPERTY_MESSAGE, g.subjectSha256),
      reachability: boundMessage(COVER_MESSAGE, g.subjectSha256),
      panics: expectedPanicChecks(g.spec, g.typed),
    },
    settings: g.spec.settings,
    files: g.files.map(({ path, sha256, bytes }) => ({ path, sha256, bytes })),
    plan: { ...plan, workingDirectory: 'generated crate root', network: 'disabled' },
    execution: { performed: false },
    qualification: 'experimental-unqualified',
  };
}

const subjectOf = (spec) => ({ function: spec.function, harness: spec.harness });

/**
 * Compare an earlier record with a new one for the same id. The function and
 * harness text decide the subject; settings decide the build.
 * same: identical. stale: same subject, different build, old evidence no longer applies.
 * different-subject: function, harness, widths or assumptions changed.
 */
export function compareRecordedBuilds(oldSpec, newSpec) {
  const a = generateHarness(oldSpec);
  const b = generateHarness(newSpec);
  if (a.specSha256 === b.specSha256) return { status: 'same', changedSettings: [], oldEvidenceApplies: true };
  const subjectSame = JSON.stringify(subjectOf(a.spec)) === JSON.stringify(subjectOf(b.spec));
  const settings = compareSettings(a.spec.settings, b.spec.settings);
  if (subjectSame) {
    return {
      status: 'stale', changedSettings: settings.differences.map((d) => d.field), oldEvidenceApplies: false,
      sourceUnchanged: a.files.find((f) => f.path === 'src/lib.rs').sha256 === b.files.find((f) => f.path === 'src/lib.rs').sha256,
    };
  }
  return { status: 'different-subject', changedSettings: settings.differences.map((d) => d.field), oldEvidenceApplies: false };
}

export { SETTINGS_KEYS };
