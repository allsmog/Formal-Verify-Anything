// FVA-020 classification of a native scalar Base A run.
// Consumes records produced elsewhere (supervisor journal, retained audit, native
// inspector JSON, provisioning check). Executes nothing. The best outcome is a
// candidate awaiting Base B and correspondence. It is never a pass.

import { SCALAR_FIXTURE } from '../../../formal/src/providers/anneal/schema.mjs';
import { SHA256_RE, safeText } from '../../../formal/src/providers/anneal/json.mjs';

// Blockers raised by receipt-only inspection that a supervised run can discharge
// with its own evidence. Every other blocker disqualifies the run.
const DISCHARGEABLE = Object.freeze({
  'host-identity-absent': 'supervisorManifest',
  'producer-pin-unknown': 'provisioning',
  'not-replayed': 'freshRun',
  'retained-bytes-unverified': 'retainedAudit',
  'correspondence-unbridged': 'separate-026',
  'correspondence-unaudited': 'separate-026',
});

export function classifyBaseRun(run = {}) {
  if (run.upstreamBlocker) {
    const b = run.upstreamBlocker;
    const complete = typeof b.stage === 'string' && typeof b.message === 'string' && SHA256_RE.test(b.evidenceSha256 ?? '');
    return {
      outcome: complete ? 'upstream-blocker' : 'incomplete',
      blocker: { stage: safeText(b.stage), message: safeText(b.message), evidenceSha256: b.evidenceSha256 ?? null },
      reasons: complete ? [] : ['upstream blocker needs stage, message and retained evidence digest'],
      promotable: false,
    };
  }
  const reasons = [];
  if (run.journalState !== 'recorded') reasons.push(`journal state is ${safeText(run.journalState ?? 'absent')}`);
  if (run.provisioning?.ok !== true) reasons.push('provisioning lock or worker report not accepted');
  if (run.supervisorManifest?.signed !== true || !SHA256_RE.test(run.supervisorManifest?.hostIdentitySha256 ?? '')) {
    reasons.push('no trusted supervisor manifest with host identity');
  }
  const audit = run.retainedAudit;
  if (!audit || audit.kind !== 'fva.anneal.retained-audit/1') reasons.push('retained audit missing');
  const violations = run.nativeInspect?.policyViolations;
  if (run.nativeInspect?.exitCode !== 0 || !Array.isArray(violations) || violations.length) {
    reasons.push('native strict inspection did not succeed or its policy violations are unknown');
  }
  if (reasons.length) return { outcome: 'incomplete', reasons, promotable: false };

  const disqualifying = audit.blockers.filter((code) => !Object.hasOwn(DISCHARGEABLE, code));
  const claim = audit.receipt?.decoded?.claim;
  if (claim?.status !== 'selected_unit_verified') disqualifying.push('status-not-selected-unit-verified');
  if (JSON.stringify(claim?.roots) !== JSON.stringify([SCALAR_FIXTURE.root])) disqualifying.push('root-not-zero');
  if (claim?.expected !== SCALAR_FIXTURE.expected) disqualifying.push('expected-claim-linkage');
  if (disqualifying.length) {
    return { outcome: 'not-qualified', reasons: [...new Set(disqualifying)], promotable: false };
  }
  return {
    outcome: 'candidate-awaiting-base-b',
    wording: 'inspection completed',
    remaining: ['base-b second clean worker (FVA-024)', 'separate correspondence audit (FVA-026)', 'outside reviewer'],
    reasons: [],
    promotable: false,
  };
}
