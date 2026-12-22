// Bind Lean replay to a protected builder identity (FVA-058).
//
// Without this module a replay consumer must obtain the manifest digest over a
// separate trusted channel. With it, the digest may instead come from a signed
// statement, but only after the trust policy approves the builder identity for
// the `lean-replay` purpose and the statement's inputs equal the bundle's own
// inventory. Approval only selects WHICH bundle to check: the existing
// replayLeanBundle still re-guards the proof and runs fresh checks locally.
// A signature never substitutes for the fresh check.
import { inspectLeanBundle, BUNDLE_FORMAT } from '../lean-bundle.mjs';
import { REPLAY_RECEIPT_SCHEMA, replayLeanBundle } from '../lean-replay.mjs';
import { makeStatement, signStatement, verifyAttestation } from './identity.mjs';
import { fail, isPlainObject, isSha256 } from './common.mjs';

export const ATTESTED_REPLAY_LIMITATIONS = Object.freeze([
  'A builder signature selects the bundle to replay; it does not replace the local fresh checks.',
  'Trust in the builder identity is exactly the locally supplied trust policy. No transparency log or online revocation is consulted.',
]);

const refName = (prefix, value) => `${prefix}:${String(value).replaceAll('/', ':')}`;

/**
 * The inputs a `lean-replay` statement must name, derived from a bundle
 * manifest: every object by role, every environment pin and every model.
 */
export function leanReplayInputs(manifest) {
  if (!isPlainObject(manifest) || !Array.isArray(manifest.objects)) fail('malformed', 'A Lean bundle manifest is required');
  const inputs = manifest.objects.map(entry => ({ name: refName('object', entry.role), sha256: entry.sha256 }));
  for (const [file, digest] of Object.entries(manifest.environmentClaims ?? {})) {
    if (!isSha256(digest)) fail('malformed', `Environment pin without a digest: ${file}`);
    inputs.push({ name: refName('environment', file), sha256: digest });
  }
  for (const model of manifest.models ?? []) {
    if (!isSha256(model?.sha256)) fail('malformed', 'Model without a digest');
    inputs.push({ name: refName('model', model.module), sha256: model.sha256 });
  }
  return inputs;
}

/**
 * Builder side: sign a statement for an exported Lean bundle.
 * @param {{manifest: object, manifestSha256: string}} bundle result of exportLeanBundle
 */
export function attestLeanBundle(bundle, { privateKey, keyId, identity, revision, issuedAt }) {
  const statement = makeStatement({
    purpose: 'lean-replay', subject: { format: BUNDLE_FORMAT, manifestSha256: bundle.manifestSha256 },
    inputs: leanReplayInputs(bundle.manifest), outputs: [], keyId, identity, revision, issuedAt,
  });
  return signStatement(statement, privateKey);
}

function refusal(reason, extra) {
  return { schema: REPLAY_RECEIPT_SCHEMA, status: 'REFUSED', reason, producerClaimsUsed: false, ...extra,
    authority: 'none', limitations: [...ATTESTED_REPLAY_LIMITATIONS] };
}

/**
 * Replay a Lean bundle whose manifest digest is vouched for by an approved
 * builder. All replay options other than `trustedManifestSha256` pass through.
 *
 * @param {object} options
 * @param {string} options.bundleDir
 * @param {Buffer|object} options.attestation detached envelope
 * @param {object} options.policy local trust policy
 * @param {string} [options.revision] pin the builder revision
 * @param {Date} [options.now]
 */
export async function replayAttestedLeanBundle({ bundleDir, attestation, policy, revision, now, ...replayOptions }) {
  if (Object.hasOwn(replayOptions, 'trustedManifestSha256'))
    return refusal('ambiguous_authority', { message: 'Supply either a trusted digest or an attestation, not both' });
  const inspected = await inspectLeanBundle(bundleDir);
  if (!inspected.ok) return refusal(`inspection_${inspected.reason}`, { message: inspected.message });
  if (!inspected.admissible) return refusal(inspected.reason, { manifestSha256: inspected.manifestSha256 });
  let inputs;
  try { inputs = leanReplayInputs(inspected.manifest); }
  catch (error) { return refusal('inspection_malformed', { message: error.message }); }
  const approval = verifyAttestation({
    envelope: attestation, policy, now,
    expect: { purpose: 'lean-replay', format: BUNDLE_FORMAT, manifestSha256: inspected.manifestSha256, inputs, outputs: [], revision },
  });
  const builder = { keyId: approval.keyId ?? null, envelopeSha256: approval.envelopeSha256 ?? null };
  if (approval.status !== 'APPROVED')
    return refusal(`attestation_${approval.reason}`, { manifestSha256: inspected.manifestSha256, builder,
      ...(approval.message ? { message: approval.message } : {}) });
  // replayLeanBundle re-inspects and refuses if the bytes moved since approval.
  const result = await replayLeanBundle({ ...replayOptions, bundleDir, trustedManifestSha256: approval.manifestSha256 });
  return {
    ...result,
    builder: { ...builder, identity: approval.identity, revision: approval.revision, issuedAt: approval.issuedAt },
    authority: result.status === 'VERIFIED' ? 'approved-builder-and-fresh-local-check' : 'approved-builder-only',
    limitations: [...result.limitations, ...ATTESTED_REPLAY_LIMITATIONS],
  };
}
