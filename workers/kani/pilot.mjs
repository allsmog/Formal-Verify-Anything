// FVA-049 input-dependent unsigned clamp with one changed build setting.
// Source text stays fixed; the changed build must first be reported as stale.
// Expansion proceeds to a comparison only with a supported Anneal record for the
// same subject. Otherwise it stops at a documented blocker. Nothing is executed.

import { compareCommonDomain } from '../../formal/src/providers/kani/compare.mjs';
import { builtinSpec, withSettings } from './fixtures.mjs';
import { compareRecordedBuilds, recordHarness } from './record.mjs';

export const PILOT_KIND = 'fva.kani.clamp-pilot/1';

export function runClampPilot({ anneal = null, kani = null, changed = { target: 'aarch64-unknown-linux-gnu' } } = {}) {
  const base = builtinSpec('clamp-u8-cap100');
  const variant = withSettings(base, changed);
  const baseRecord = recordHarness(base);
  const variantRecord = recordHarness(variant);
  const build = compareRecordedBuilds(base, variant);
  const comparison = compareCommonDomain({ spec: base, anneal, kani });
  const oracle = comparison.columns.oracle;
  const supportedInputs = {
    exact: baseRecord.inputs.map((i) => `${i.name}: ${i.type} in [${i.min}, ${i.max}]`).join('; '),
    assumptions: baseRecord.assumptions,
    points: oracle.denominators.points,
    failures: oracle.denominators.failures ?? null,
  };
  const blockers = [];
  if (build.status !== 'stale' || !build.sourceUnchanged) {
    blockers.push({ stage: 'changed-build', message: `expected stale evidence with unchanged source, got ${build.status}` });
  }
  if (comparison.agreement.annealVsOracle !== 'agree-on-domain' && comparison.agreement.annealVsOracle !== 'consistent-rejection') {
    const a = comparison.columns.anneal;
    blockers.push({ stage: 'anneal', message: a.blocker?.message ?? `Anneal column is ${a.status}`, agreement: comparison.agreement.annealVsOracle });
  }
  return {
    kind: PILOT_KIND,
    subject: { specSha256: baseRecord.specSha256, function: baseRecord.function, harness: baseRecord.harness },
    supportedInputs,
    changedBuild: { settings: changed, variantSpecSha256: variantRecord.specSha256, ...build },
    comparison,
    expansion: blockers.length ? 'stopped' : 'compared',
    blockers,
    promotable: false,
  };
}
