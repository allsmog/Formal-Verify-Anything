// Private bundles with explicit missing-input state (FVA-059).
//
//   private-bundle/
//     manifest.json             canonical JSON: derivedFrom, objects, missing, replay
//     objects/sha256/<64 hex>   exact bytes of every retained input
//
// A private bundle is derived from an inspected Lean bundle whose digest the
// caller supplies over a trusted channel. Omitted inputs are named, with a
// reason and (unless the caller withholds it) their original digest and size.
// Every retained input and the derived manifest are rechecked for secrets.
// Replay is enabled only when no critical input is missing; the reader
// recomputes this and refuses a manifest that claims otherwise. A holder of the
// private bytes can supply them locally; each supplied input is checked against
// the original digest before a Lean bundle is reassembled and replayed.
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { BUNDLE_FORMAT, BUNDLE_VERSION, canonicalJson, inspectLeanBundle, scanForSecrets } from '../lean-bundle.mjs';
import { REPLAY_RECEIPT_SCHEMA, replayLeanBundle } from '../lean-replay.mjs';
import {
  PortableError, byteOrder, canonicalBytesOf, exactKeys, fail, isPlainObject, isSha256, listDirectory, parseJsonBytes,
  publishDirectory, readFileBounded, sha256Hex,
} from './common.mjs';

export const PRIVATE_BUNDLE_FORMAT = 'fva.portable.private-bundle';
export const PRIVATE_BUNDLE_VERSION = 1;
export const PRIVATE_LIMITS = Object.freeze({ manifestBytes: 4 * 1024 * 1024, objectBytes: 256 * 1024 * 1024 });
/** Every role a private Lean bundle accounts for, each exactly once, present or missing. */
export const PRIVATE_ROLES = Object.freeze({
  problem: Object.freeze({ mediaType: 'application/json', critical: true }),
  'proof-source': Object.freeze({ mediaType: 'text/x-lean', critical: true }),
  'original-manifest': Object.freeze({ mediaType: 'application/json', critical: true }),
});
export const OMISSION_REASONS = Object.freeze(['private', 'redacted', 'withheld']);
export const PRIVATE_LIMITATIONS = Object.freeze([
  'A published digest of an omitted input lets anyone confirm a guessed value. Withhold the digest for low-entropy secrets.',
  'Secret scanning is pattern based. It reduces, but cannot exclude, accidental disclosure.',
  'Missing critical inputs disable replay. Locally supplied inputs are accepted only when they match the original digest.',
]);

const ROLE_ORDER = Object.keys(PRIVATE_ROLES).sort(byteOrder);
const withNewline = value => Buffer.concat([canonicalBytesOf(value), Buffer.from('\n')]);

function replayState(missing) {
  const blockedBy = missing.filter(item => item.critical).map(item => item.role).sort(byteOrder);
  return { enabled: blockedBy.length === 0, blockedBy };
}

function scanOrFail(role, bytes) {
  const findings = scanForSecrets(bytes.toString('utf8'));
  if (findings.length) fail('secret_detected', `Refusing to export ${role}: ${findings.join(', ')}`);
}

/**
 * Export a private bundle derived from a Lean bundle.
 * @param {string} destination new directory (must not exist)
 * @param {object} options
 * @param {string} options.bundleDir source Lean bundle
 * @param {string} options.trustedManifestSha256 digest of the source manifest from a trusted channel
 * @param {{role: string, reason: string, publishDigest?: boolean}[]} [options.omit]
 */
export async function exportPrivateBundle(destination, { bundleDir: sourceBundleDir, trustedManifestSha256, omit = [] }) {
  if (!isSha256(trustedManifestSha256)) fail('trusted_digest_required', 'A trusted source manifest digest is required');
  const inspected = await inspectLeanBundle(sourceBundleDir);
  if (!inspected.ok) fail(`inspection_${inspected.reason}`, inspected.message ?? 'Source bundle failed inspection');
  if (!inspected.admissible) fail(inspected.reason, 'Source bundle has an unsupported version');
  if (inspected.manifestSha256 !== trustedManifestSha256) fail('manifest_digest_mismatch', 'Source bundle does not match the trusted digest');
  const originalManifestBytes = Buffer.from(`${canonicalJson(inspected.manifest)}\n`, 'utf8');
  if (sha256Hex(originalManifestBytes) !== inspected.manifestSha256) fail('malformed', 'Source manifest is not reproducible');

  const original = new Map([
    ['problem', inspected.objects.get('problem')],
    ['proof-source', inspected.objects.get('proof-source')],
    ['original-manifest', originalManifestBytes],
  ]);
  if (!Array.isArray(omit)) fail('malformed', 'omit must be an array');
  const omissions = new Map();
  for (const item of omit) {
    exactKeys(item, ['role', 'reason'], ['publishDigest'], 'omit entry');
    if (!Object.hasOwn(PRIVATE_ROLES, item.role)) fail('malformed', `Unknown role: ${String(item.role).slice(0, 80)}`);
    if (!OMISSION_REASONS.includes(item.reason)) fail('malformed', `Unknown omission reason for ${item.role}`);
    if (item.publishDigest !== undefined && typeof item.publishDigest !== 'boolean') fail('malformed', 'publishDigest must be boolean');
    if (omissions.has(item.role)) fail('malformed', `Role omitted twice: ${item.role}`);
    omissions.set(item.role, { reason: item.reason, publishDigest: item.publishDigest !== false });
  }
  const hidden = role => omissions.has(role) && !omissions.get(role).publishDigest;
  // The proof repeats the statement, and the original manifest lists every digest.
  if (omissions.has('problem') && !omissions.has('proof-source'))
    fail('omission_leaks', 'The proof source contains the statement; omit proof-source together with problem');
  if (hidden('problem') && !hidden('proof-source'))
    fail('omission_leaks', 'The proof digest can confirm a guessed statement; withhold the proof-source digest together with the problem digest');
  if ((hidden('problem') || hidden('proof-source')) && !hidden('original-manifest'))
    fail('omission_leaks', 'The original manifest reveals the withheld digest; omit original-manifest with publishDigest: false');

  const objects = [], missing = [], files = new Map();
  for (const role of ROLE_ORDER) {
    const bytes = original.get(role);
    const omission = omissions.get(role);
    if (omission) {
      missing.push({ role, reason: omission.reason, critical: PRIVATE_ROLES[role].critical,
        sha256: omission.publishDigest ? sha256Hex(bytes) : null, bytes: omission.publishDigest ? bytes.length : null });
      continue;
    }
    scanOrFail(role, bytes);
    const sha256 = sha256Hex(bytes);
    objects.push({ role, sha256, bytes: bytes.length, mediaType: PRIVATE_ROLES[role].mediaType });
    files.set(`objects/sha256/${sha256}`, bytes);
  }
  const subject = inspected.manifest.subject;
  const manifest = {
    format: PRIVATE_BUNDLE_FORMAT, version: PRIVATE_BUNDLE_VERSION,
    derivedFrom: { format: BUNDLE_FORMAT, version: BUNDLE_VERSION, manifestSha256: hidden('original-manifest') ? null : inspected.manifestSha256 },
    subject: {
      theorem: omissions.has('problem') ? null : subject.theorem,
      statementSha256: hidden('problem') || hidden('original-manifest') ? null : subject.statementSha256,
      sourceSha256: hidden('proof-source') || hidden('original-manifest') ? null : subject.sourceSha256,
      provider: subject.provider, providerVersion: subject.providerVersion,
    },
    objects, missing, replay: replayState(missing), limitations: [...PRIVATE_LIMITATIONS],
  };
  const manifestBytes = withNewline(manifest);
  scanOrFail('manifest', manifestBytes);
  files.set('manifest.json', manifestBytes);
  const bundleDir = await publishDirectory(destination, files);
  return { bundleDir, manifestSha256: sha256Hex(manifestBytes), manifest };
}

function validatePrivateManifest(manifest) {
  exactKeys(manifest, ['format', 'version', 'derivedFrom', 'subject', 'objects', 'missing', 'replay', 'limitations'], [], 'manifest');
  exactKeys(manifest.derivedFrom, ['format', 'version', 'manifestSha256'], [], 'derivedFrom');
  if (manifest.derivedFrom.format !== BUNDLE_FORMAT || manifest.derivedFrom.version !== BUNDLE_VERSION ||
      (manifest.derivedFrom.manifestSha256 !== null && !isSha256(manifest.derivedFrom.manifestSha256)))
    fail('malformed', 'Unsupported or invalid derivedFrom');
  exactKeys(manifest.subject, ['theorem', 'statementSha256', 'sourceSha256', 'provider', 'providerVersion'], [], 'subject');
  if (!Array.isArray(manifest.objects) || !Array.isArray(manifest.missing) || !Array.isArray(manifest.limitations))
    fail('malformed', 'objects, missing and limitations must be arrays');
  const seen = new Set();
  for (const entry of manifest.objects) {
    exactKeys(entry, ['role', 'sha256', 'bytes', 'mediaType'], [], 'object');
    if (!Object.hasOwn(PRIVATE_ROLES, entry.role) || seen.has(entry.role)) fail('malformed', 'Unknown or duplicate object role');
    if (!isSha256(entry.sha256) || !Number.isSafeInteger(entry.bytes) || entry.bytes < 0 || entry.bytes > PRIVATE_LIMITS.objectBytes ||
        entry.mediaType !== PRIVATE_ROLES[entry.role].mediaType) fail('malformed', `Invalid object descriptor: ${entry.role}`);
    seen.add(entry.role);
  }
  for (const item of manifest.missing) {
    exactKeys(item, ['role', 'reason', 'critical', 'sha256', 'bytes'], [], 'missing');
    if (!Object.hasOwn(PRIVATE_ROLES, item.role) || seen.has(item.role)) fail('malformed', 'Unknown, duplicate or present-and-missing role');
    if (!OMISSION_REASONS.includes(item.reason) || item.critical !== PRIVATE_ROLES[item.role].critical)
      fail('malformed', `Invalid missing descriptor: ${item.role}`);
    if ((item.sha256 === null) !== (item.bytes === null) || (item.sha256 !== null && (!isSha256(item.sha256) || !Number.isSafeInteger(item.bytes) || item.bytes < 0)))
      fail('malformed', `Invalid missing digest: ${item.role}`);
    seen.add(item.role);
  }
  for (const role of ROLE_ORDER) if (!seen.has(role)) fail('incomplete', `Inventory does not account for role: ${role}`);
  exactKeys(manifest.replay, ['enabled', 'blockedBy'], [], 'replay');
  const expected = replayState(manifest.missing);
  if (manifest.replay.enabled !== expected.enabled || canonicalJson(manifest.replay.blockedBy) !== canonicalJson(expected.blockedBy))
    fail('replay_state_mismatch', 'Declared replay state disagrees with the missing critical inputs');
}

/** Cross-check retained and missing inputs against the original manifest, when it is present. */
function checkAgainstOriginal(manifest, originalBytes) {
  if (manifest.derivedFrom.manifestSha256 !== null && sha256Hex(originalBytes) !== manifest.derivedFrom.manifestSha256)
    fail('digest_mismatch', 'Original manifest does not match derivedFrom');
  const original = parseJsonBytes(originalBytes, 'original-manifest');
  if (!isPlainObject(original) || original.format !== BUNDLE_FORMAT || !Array.isArray(original.objects))
    fail('malformed', 'Original manifest is not a Lean bundle manifest');
  const byRole = new Map(original.objects.map(entry => [entry.role, entry.sha256]));
  for (const entry of [...manifest.objects, ...manifest.missing]) {
    if (entry.role === 'original-manifest' || entry.sha256 === null) continue;
    if (byRole.get(entry.role) !== entry.sha256) fail('digest_mismatch', `Inventory disagrees with the original manifest: ${entry.role}`);
  }
  return original;
}

/**
 * Inspect a private bundle without executing anything.
 * @returns {Promise<{ok: boolean, admissible: boolean, reason: string|null, message?: string, manifestSha256?: string,
 *   manifest?: object, objects?: Map<string, Buffer>, replay?: {enabled: boolean, blockedBy: string[]}}>}
 */
export async function inspectPrivateBundle(bundleDir) {
  const root = path.resolve(bundleDir);
  try {
    const top = await listDirectory(root, 'private bundle');
    for (const entry of top) {
      if (!(entry.name === 'manifest.json' && entry.kind === 'file') && !(entry.name === 'objects' && entry.kind === 'dir'))
        fail('unlisted_content', 'Unexpected entry at the bundle root');
    }
    const manifestBytes = await readFileBounded(path.join(root, 'manifest.json'), PRIVATE_LIMITS.manifestBytes, 'manifest.json');
    const manifestSha256 = sha256Hex(manifestBytes);
    const manifest = parseJsonBytes(manifestBytes, 'manifest.json');
    if (!isPlainObject(manifest) || manifest.format !== PRIVATE_BUNDLE_FORMAT) fail('malformed', 'Not a private bundle');
    if (manifest.version !== PRIVATE_BUNDLE_VERSION)
      return { ok: true, admissible: false, reason: 'unknown_version', manifestSha256, manifest: { format: manifest.format, version: manifest.version } };
    if (!withNewline(manifest).equals(manifestBytes)) fail('malformed', 'Manifest is not in canonical form');
    validatePrivateManifest(manifest);

    const listed = new Map(manifest.objects.map(entry => [entry.sha256, entry]));
    let present = [];
    if (top.some(entry => entry.name === 'objects')) {
      const sub = await listDirectory(path.join(root, 'objects'), 'objects');
      if (sub.some(entry => entry.name !== 'sha256' || entry.kind !== 'dir')) fail('unlisted_content', 'objects/ may only contain sha256/');
      if (sub.length) present = await listDirectory(path.join(root, 'objects', 'sha256'), 'objects/sha256');
    }
    for (const entry of present) if (entry.kind !== 'file' || !listed.has(entry.name)) fail('unlisted_content', 'Unlisted object');
    const objects = new Map();
    for (const entry of manifest.objects) {
      const bytes = await readFileBounded(path.join(root, 'objects', 'sha256', entry.sha256), PRIVATE_LIMITS.objectBytes, entry.role)
        .catch(error => { if (error instanceof PortableError && error.code === 'missing') fail('incomplete', `Missing object: ${entry.role}`); throw error; });
      if (bytes.length !== entry.bytes || sha256Hex(bytes) !== entry.sha256) fail('digest_mismatch', `Object bytes do not match descriptor: ${entry.role}`);
      objects.set(entry.role, bytes);
    }
    if (objects.has('original-manifest')) checkAgainstOriginal(manifest, objects.get('original-manifest'));
    return { ok: true, admissible: true, reason: null, manifestSha256, manifest, objects, replay: replayState(manifest.missing) };
  } catch (error) {
    if (error instanceof PortableError) return { ok: false, admissible: false, reason: error.code, message: error.message };
    throw error;
  }
}

/**
 * Rebuild the original Lean bundle from a private bundle plus locally supplied
 * inputs. Refuses, without writing anything, while a critical input is missing
 * or a supplied input does not match its original digest.
 * @param {string} privateDir
 * @param {string} destination new directory for the reassembled Lean bundle
 * @param {{trustedManifestSha256: string, trustedOriginalSha256?: string, supplied?: Record<string, Buffer>}} options
 *   `trustedOriginalSha256` is the source manifest digest from a trusted channel. It is needed only when
 *   the bundle withholds that digest.
 */
export async function reassembleLeanBundle(privateDir, destination, { trustedManifestSha256, trustedOriginalSha256, supplied = {} }) {
  const refuse = (reason, extra = {}) => ({ status: 'REFUSED', reason, ...extra });
  if (!isSha256(trustedManifestSha256)) return refuse('trusted_digest_required');
  const inspected = await inspectPrivateBundle(privateDir);
  if (!inspected.ok) return refuse(`inspection_${inspected.reason}`, { message: inspected.message });
  if (inspected.manifestSha256 !== trustedManifestSha256) return refuse('manifest_digest_mismatch');
  if (!inspected.admissible) return refuse(inspected.reason);
  const { manifest } = inspected;
  const inputs = new Map(inspected.objects);
  const suppliedLocally = [];
  const given = isPlainObject(supplied) ? supplied : {};
  const unsupplied = manifest.missing.filter(item => !Object.hasOwn(given, item.role));
  if (unsupplied.some(item => item.critical))
    return refuse('missing_private_input', { missing: unsupplied.filter(item => item.critical).map(item => ({ role: item.role, reason: item.reason })) });

  // The original manifest is checked first, since it anchors every other digest.
  const order = [...manifest.missing].sort((a, b) => (a.role === 'original-manifest' ? -1 : b.role === 'original-manifest' ? 1 : 0));
  let original = inputs.has('original-manifest') ? parseJsonBytes(inputs.get('original-manifest'), 'original-manifest') : null;
  for (const item of order) {
    const bytes = given[item.role];
    if (!(bytes instanceof Uint8Array)) return refuse('invalid_supplied_input', { role: item.role });
    let expected = item.sha256;
    if (item.role === 'original-manifest') expected ??= manifest.derivedFrom.manifestSha256 ?? trustedOriginalSha256;
    else expected = original?.objects?.find(entry => entry.role === item.role)?.sha256 ?? expected;
    if (!isSha256(expected)) return refuse('unverifiable_supplied_input', { role: item.role });
    if (sha256Hex(bytes) !== expected) return refuse('supplied_input_mismatch', { role: item.role });
    inputs.set(item.role, Buffer.from(bytes));
    suppliedLocally.push(item.role);
    if (item.role === 'original-manifest') {
      try { original = checkAgainstOriginal(manifest, inputs.get('original-manifest')); }
      catch (error) { if (error instanceof PortableError) return refuse('supplied_input_mismatch', { role: item.role }); throw error; }
    }
  }
  const manifestBytes = inputs.get('original-manifest');
  const files = new Map();
  for (const role of ['problem', 'proof-source']) files.set(`objects/sha256/${sha256Hex(inputs.get(role))}`, inputs.get(role));
  files.set('manifest.json', manifestBytes);
  const bundleDir = await publishDirectory(destination, files);
  return { status: 'REASSEMBLED', reason: null, bundleDir, manifestSha256: sha256Hex(manifestBytes), suppliedLocally: suppliedLocally.sort(byteOrder) };
}

/**
 * Replay a private bundle. Refuses before any compiler call while a critical
 * input is missing. Otherwise reassembles into a private scratch directory and
 * delegates to replayLeanBundle with the original manifest digest.
 */
export async function replayPrivateBundle({ privateDir, trustedManifestSha256, trustedOriginalSha256, supplied, scratchParent, ...replayOptions }) {
  const scratch = await mkdtemp(path.join(scratchParent ?? os.tmpdir(), 'fva-private-replay-'));
  try {
    const rebuilt = await reassembleLeanBundle(privateDir, path.join(scratch, 'bundle'), { trustedManifestSha256, trustedOriginalSha256, supplied });
    if (rebuilt.status !== 'REASSEMBLED')
      return { schema: REPLAY_RECEIPT_SCHEMA, status: 'REFUSED', reason: rebuilt.reason, producerClaimsUsed: false,
        privateManifestSha256: trustedManifestSha256 ?? null, ...(rebuilt.missing ? { missing: rebuilt.missing } : {}),
        ...(rebuilt.role ? { role: rebuilt.role } : {}), limitations: [...PRIVATE_LIMITATIONS] };
    const result = await replayLeanBundle({ ...replayOptions, scratchParent, bundleDir: rebuilt.bundleDir, trustedManifestSha256: rebuilt.manifestSha256 });
    return { ...result, privateManifestSha256: trustedManifestSha256, suppliedLocally: rebuilt.suppliedLocally,
      limitations: [...result.limitations, ...PRIVATE_LIMITATIONS] };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
