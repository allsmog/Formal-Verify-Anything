// FVA-026 separate semantic correspondence audit record.
// A correspondence result applies only to the exact MIR profile and model identity it
// audited. An unbridged profile never inherits another profile's relation.

import { SHA256_RE, isPlaceholderDigest, safeText } from '../../../formal/src/providers/anneal/json.mjs';
import { ANNEAL_PINS } from '../../../formal/src/providers/anneal/schema.mjs';

export const CORRESPONDENCE_KIND = 'fva.anneal.correspondence-audit/1';
const goodSha = (v) => typeof v === 'string' && SHA256_RE.test(v) && !isPlaceholderDigest(v);

// receipt: an inspectAnneal assessment. audit: a retained correspondence audit record.
export function assessCorrespondence(receipt, audit) {
  const d = receipt?.decoded;
  const profile = Number.isSafeInteger(d?.capture?.mirProfileVersion) ? `mir_profile_v${d.capture.mirProfileVersion}` : null;
  const model = d?.digests?.modelManifest ?? null;
  const base = {
    kind: 'fva.anneal.correspondence-assessment/1',
    receiptProfile: profile,
    producerClaim: d?.correspondence ? { applicable: d.correspondence.applicable === true, reason: safeText(d.correspondence.reason ?? '') } : null,
    separateFromCapture: true,
    promotable: false,
  };
  const out = (status, reasons) => ({ ...base, status, reasons });

  if (!d) return out('unknown', ['receipt was not decoded']);
  if (!audit) return out('missing', ['no separate correspondence audit is recorded']);
  const reasons = [];
  if (audit.kind !== CORRESPONDENCE_KIND) reasons.push('audit record kind is wrong');
  if (audit.foundationPin !== ANNEAL_PINS.research.revision) reasons.push('audit ran against a different foundation pin');
  if (!goodSha(audit.leanSha256)) reasons.push('pinned Lean executable digest missing');
  if (!goodSha(audit.logSha256)) reasons.push('audit log not retained');
  if (!audit.dependencies || typeof audit.dependencies !== 'object' || !Object.keys(audit.dependencies).length
    || !Object.values(audit.dependencies).every(goodSha)) reasons.push('dependency digests missing');
  if (!Number.isSafeInteger(audit.exitCode)) reasons.push('exit status not retained');
  if (reasons.length) return out('incomplete', reasons);

  if (audit.exitCode !== 0 || audit.result !== 'passed') return out('failed', [`audit exit ${audit.exitCode}, result ${safeText(audit.result)}`]);

  const unbridged = [];
  if (!profile || audit.profile !== profile) unbridged.push(`audit covers ${safeText(audit.profile)}, receipt uses ${profile ?? 'unknown profile'}`);
  if (!goodSha(model)) unbridged.push('receipt model identity is missing or a placeholder');
  else if (audit.modelManifestSha256 !== model) unbridged.push('audit model identity differs from receipt');
  if (unbridged.length) return out('unbridged', unbridged);

  return out('applicable-to-profile', [
    'Correspondence holds only for this profile and model identity. It is reported separately from the capture result.',
  ]);
}
