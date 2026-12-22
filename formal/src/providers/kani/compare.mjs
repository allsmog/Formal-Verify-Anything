// FVA-050 side-by-side comparison of a finite oracle, a Kani assessment and an
// Anneal result record on one common subject and domain.
// Consumes records only. Nothing here runs Kani, Anneal or compiled code. Each
// column keeps its own semantics and coverage; agreement on a finite domain is
// never promoted to a general claim, and native qualification stays separate.

import { SHA_PATTERN } from '../../review/canonical.mjs';
import { safeText } from '../anneal/json.mjs';
import { generateHarness } from './harness.mjs';
import { oracleAt, runFiniteOracle } from './oracle.mjs';
import { SEMANTIC_PROFILE } from './types.mjs';

export const COMPARISON_KIND = 'fva.kani.common-domain/1';
export const ANNEAL_INPUT_KIND = 'fva.anneal.comparison-input/1';
const ANNEAL_STATUSES = new Set(['supported', 'unsupported', 'blocked', 'not-run']);
const ANNEAL_OUTCOMES = new Set(['verified', 'proof-failed']);
const ANNEAL_KEYS = new Set(['kind', 'subjectSpecSha256', 'status', 'outcome', 'supportedInputs', 'semantics', 'blocker', 'qualification']);

/** Validate the closed Anneal comparison record. Returns problems, never throws. */
export function checkAnnealInput(rec) {
  const problems = [];
  if (rec === null || typeof rec !== 'object' || Array.isArray(rec)) return ['not-an-object'];
  for (const k of Object.keys(rec)) if (!ANNEAL_KEYS.has(k)) problems.push(`unknown-field:${safeText(k, 40)}`);
  if (rec.kind !== ANNEAL_INPUT_KIND) problems.push('wrong-kind');
  if (typeof rec.subjectSpecSha256 !== 'string' || !SHA_PATTERN.test(rec.subjectSpecSha256)) problems.push('subject-digest-missing');
  if (!ANNEAL_STATUSES.has(rec.status)) problems.push('invalid-status');
  if (rec.status === 'supported') {
    if (!ANNEAL_OUTCOMES.has(rec.outcome)) problems.push('supported-without-outcome');
    if (typeof rec.supportedInputs !== 'string' || !rec.supportedInputs.trim()) problems.push('supported-inputs-unstated');
    if (typeof rec.semantics !== 'string' || !rec.semantics.trim()) problems.push('semantics-unstated');
  } else {
    if (rec.outcome !== undefined) problems.push('outcome-without-support');
    if (typeof rec.blocker?.stage !== 'string' || typeof rec.blocker?.message !== 'string') problems.push('blocker-undocumented');
  }
  if (typeof rec.qualification !== 'string' || !rec.qualification.trim()) problems.push('qualification-unstated');
  return problems;
}

function inOracleDomain(domain, observations) {
  return domain.axes.every((ax) => {
    const o = observations.find((x) => x.name === ax.name);
    if (!o) return false;
    if (ax.values) return ax.values.includes(o.value);
    const v = BigInt(o.value);
    return v >= BigInt(ax.min) && v <= BigInt(ax.max);
  });
}

function kaniColumn(generated, assessment, oracle) {
  const unwind = generated.spec.harness.unwind;
  const col = {
    engine: 'kani',
    semantics: `Kani bounded model checking of the generated Rust (${generated.spec.settings.kaniVersion}, `
      + `${generated.spec.settings.rustToolchain}, overflow ${generated.spec.settings.overflow})`,
    coverage: `all values of the declared input widths that satisfy the assumptions, within unwind bound ${unwind}`,
    status: 'not-run', reasons: [],
  };
  if (!assessment) return { col, agreement: 'not-run' };
  if (assessment.specSha256 !== generated.specSha256) return { col: { ...col, status: 'different-subject' }, agreement: 'different-subject' };
  col.status = assessment.status;
  col.reasons = [...assessment.reasons];
  if (oracle.status !== 'completed') return { col, agreement: 'oracle-refused' };
  if (oracle.verdict === 'vacuous-domain') return { col, agreement: 'not-comparable' };
  if (assessment.status === 'bounded-result') {
    if (oracle.verdict === 'failure-found') return { col, agreement: 'disagree' };
    return { col, agreement: oracle.domain.coverage === 'full-type-domain' ? 'agree' : 'agree-on-restricted-domain' };
  }
  if (assessment.status === 'counterexample-replayed') {
    const obs = assessment.replay.observations;
    col.witness = Object.fromEntries(obs.map((o) => [o.name, o.value]));
    col.witnessOutcome = assessment.replay.observed.outcome === 'panic' ? assessment.replay.observed.panic : assessment.replay.observed.outcome;
    const atPoint = oracleAt(generated.typed, generated.spec.settings.overflow, col.witness);
    col.oracleAtWitness = atPoint.outcome;
    if (atPoint.outcome !== col.witnessOutcome) return { col, agreement: 'disagree' };
    if (!inOracleDomain(oracle.domain, obs)) return { col, agreement: 'witness-outside-domain' };
    return { col, agreement: 'agree' };
  }
  return { col, agreement: 'not-comparable' };
}

function annealColumn(generated, rec, oracle) {
  const col = { engine: 'anneal', semantics: null, coverage: null, status: 'not-run', reasons: [] };
  if (rec === null || rec === undefined) {
    col.blocker = { stage: 'comparison', message: 'no Anneal result record supplied' };
    return { col, agreement: 'not-run' };
  }
  const problems = checkAnnealInput(rec);
  if (problems.length) return { col: { ...col, status: 'invalid-record', reasons: problems }, agreement: 'not-comparable' };
  if (rec.subjectSpecSha256 !== generated.specSha256) return { col: { ...col, status: 'different-subject' }, agreement: 'different-subject' };
  col.status = rec.status;
  col.semantics = rec.semantics ? safeText(rec.semantics) : null;
  col.coverage = rec.supportedInputs ? safeText(rec.supportedInputs) : null;
  col.qualification = safeText(rec.qualification);
  if (rec.status !== 'supported') {
    col.blocker = { stage: safeText(rec.blocker.stage, 80), message: safeText(rec.blocker.message) };
    return { col, agreement: 'unsupported' };
  }
  col.outcome = rec.outcome;
  if (oracle.status !== 'completed' || oracle.verdict === 'vacuous-domain') return { col, agreement: 'not-comparable' };
  if (rec.outcome === 'verified') return { col, agreement: oracle.verdict === 'failure-found' ? 'disagree' : 'agree-on-domain' };
  // A proof rejection is not a counterexample; it is only consistent or not with the oracle.
  return { col, agreement: oracle.verdict === 'failure-found' ? 'consistent-rejection' : 'rejection-without-oracle-failure' };
}

/**
 * Compare on one common subject.
 * @param {{spec: object, kani?: object|null, anneal?: object|null, restrict?: object, maxPoints?: number}} input
 *   kani is an assessment from assessKaniRun; anneal is an fva.anneal.comparison-input/1 record.
 */
export function compareCommonDomain({ spec, kani = null, anneal = null, restrict = {}, maxPoints } = {}) {
  const generated = generateHarness(spec);
  const overflow = generated.spec.settings.overflow;
  const oracle = runFiniteOracle(generated.typed, overflow, { restrict, ...(maxPoints ? { maxPoints } : {}) });
  const k = kaniColumn(generated, kani, oracle);
  const a = annealColumn(generated, anneal, oracle);
  const oracleCol = {
    engine: oracle.engine,
    semantics: `${SEMANTIC_PROFILE} evaluated in BigInt with overflow ${overflow}`,
    coverage: oracle.domain.coverage === 'full-type-domain' ? 'every point of the declared input widths' : 'the stated restricted ranges only',
    status: oracle.status, verdict: oracle.verdict ?? null,
    denominators: oracle.status === 'completed'
      ? { points: oracle.domain.points, tested: oracle.tested, excluded: oracle.excluded, passed: oracle.passed, failures: oracle.failures }
      : { points: oracle.domain.points },
    kinds: oracle.kinds ?? {}, first: oracle.first ?? null, reasons: oracle.reasons,
  };
  const unsupported = [];
  if (oracle.status !== 'completed') unsupported.push({ engine: 'oracle', reasons: oracle.reasons });
  if (['not-run', 'unknown', 'vacuous', 'blocked-unwind', 'settings-mismatch', 'different-subject', 'counterexample-not-reproduced'].includes(k.col.status)) {
    unsupported.push({ engine: 'kani', status: k.col.status, reasons: k.col.reasons });
  }
  if (a.col.status !== 'supported') unsupported.push({ engine: 'anneal', status: a.col.status, ...(a.col.blocker ? { blocker: a.col.blocker } : {}), reasons: a.col.reasons });
  const coverageNotes = [];
  if (oracle.domain.coverage === 'restricted') coverageNotes.push('the oracle covers a restricted sub-domain; Kani covers the full declared widths');
  if (generated.typed.assume.length) coverageNotes.push('every engine is limited to inputs that satisfy the recorded assumptions');
  if (a.col.status === 'supported') coverageNotes.push('Anneal coverage is as stated by its record and is not re-derived here');
  return {
    kind: COMPARISON_KIND, specSha256: generated.specSha256, profile: SEMANTIC_PROFILE, domain: oracle.domain,
    columns: { oracle: oracleCol, kani: k.col, anneal: a.col },
    agreement: { kaniVsOracle: k.agreement, annealVsOracle: a.agreement },
    coverageNotes, unsupported,
    qualification: {
      kani: 'experimental-unqualified',
      anneal: a.col.qualification ?? 'not supplied',
      note: 'Native qualification is reported by each provider separately and is not combined or upgraded by this comparison.',
    },
    promotable: false,
  };
}
