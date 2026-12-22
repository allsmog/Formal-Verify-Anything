// FVA-023 presentation: compiler capture is shown apart from reference correspondence.
// A selected-unit status never implies a binary, crate or deployment guarantee.
// All untrusted strings are rendered through safeText.

import { safeText } from './json.mjs';

export const NOT_IMPLIED = Object.freeze([
  'the deployed or linked binary',
  'the whole crate or any unselected function',
  'other targets, profiles, features or compiler versions',
  'reference semantics correspondence unless separately audited for this exact profile',
]);

export const MAX_ACCEPTED_WORDING = 'The captured body of `zero` returns zero and terminates under the specified scalar v1 '
  + 'semantics on x86-64 Linux. Two clean runs used the same experimental capture and verification stack. '
  + 'The deployed binary is outside this result.';

const s = (v) => (v === null || v === undefined ? null : safeText(v));

export function presentAssessment(assessment) {
  const d = assessment.decoded;
  const blockers = assessment.findings.filter((f) => f.severity === 'block' || f.severity === 'reject');
  let headline;
  if (assessment.decision === 'reject') headline = `rejected input: ${blockers[0]?.code ?? 'unknown'}`;
  else if (assessment.failure) headline = 'Anneal reported a proof failure during ' + assessment.failure.phase;
  else if (!assessment.dialect?.known) headline = 'metadata only: unknown dialect';
  else headline = 'inspection completed: external claim, not verified by FVA';

  return {
    headline,
    ...(assessment.failure ? { producerFailure: assessment.failure } : {}),
    externalClaim: d ? {
      wording: 'external claim',
      producer: 'anneal',
      status: s(d.claim.status),
      scope: s(d.claim.scopeKind),
      roots: d.claim.roots.map(s),
      theorem: s(d.claim.theorem),
      expected: s(d.claim.expected),
    } : null,
    compilerCapture: d ? {
      captureSha256: d.digests.capture,
      captureBinarySha256: d.digests.captureBinary,
      mirProfileVersion: d.capture.mirProfileVersion,
      target: s(d.capture.target),
      sandboxClaim: s(d.capture.sandbox),
      sourceCount: d.sources.length,
      status: 'producer capture claim, bytes not audited',
    } : null,
    referenceCorrespondence: d ? {
      applicable: d.correspondence?.applicable === true,
      reason: s(d.correspondence?.reason),
      status: d.correspondence?.applicable === true ? 'claimed, separate audit required' : 'unbridged',
      inheritsFromCapture: false,
    } : null,
    notImplied: [...NOT_IMPLIED],
    blockers: [...new Set(blockers.map((f) => f.code))],
    linuxVerification: assessment.linuxVerification.status,
  };
}
