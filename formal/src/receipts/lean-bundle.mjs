// Narrow, portable Lean evidence bundle (FVA-016).
//
//   bundle/
//     manifest.json             canonical JSON, version, roots, typed inventory
//     objects/sha256/<64 hex>   exact original bytes
//
// Export is deterministic: identical inputs give byte-identical manifests and
// therefore the same manifest digest. Inspection validates structure and
// streams hashes only. It never spawns a process, loads code, follows links,
// fetches URLs or reads anything outside the bundle directory.
import { randomBytes } from 'node:crypto';
import { lstat, mkdir, open, readdir, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { validateProblem, validateStandalone } from '../guard.mjs';
import { FINAL_VALIDATION_POLICY } from '../compiler.mjs';
import {
  LEAN_PROVIDER_ID, LEAN_PROVIDER_VERSION, REQUIRED_FRESH_CHECKS, isSha256Hex, readLocalModels,
  readPinnedEnvironment, sha256Hex,
} from '../providers/lean.mjs';

export const BUNDLE_FORMAT = 'fva.lean-bundle';
export const BUNDLE_VERSION = 1;
export const BUNDLE_LIMITS = Object.freeze({
  manifestBytes: 4 * 1024 * 1024, objects: 10_000, depth: 64, objectBytes: 256 * 1024 * 1024, totalBytes: 1024 * 1024 * 1024,
});
/** Exactly these roles, each exactly once. Compiled modules, caches and scripts are not representable. */
export const BUNDLE_ROLES = Object.freeze({
  problem: 'application/json',
  'proof-source': 'text/x-lean',
});
export const BUNDLE_LIMITATIONS = Object.freeze([
  'Producer claims are untrusted display text and never influence replay status.',
  'Mathlib and the Lean toolchain are bound by pin-file digests, not by hashing installed package bytes.',
  'Inspection checks text and digests only. Trusted replay also compares elaborated types in a shared Lean environment.',
  'No signature or attestation is included; authenticity comes only from a separately supplied manifest digest.',
]);

export class BundleError extends Error {
  constructor(code, message) { super(message); this.name = 'BundleError'; this.code = code; }
}

/** RFC 8785 style canonical JSON for plain data: sorted keys, no whitespace. */
export function canonicalJson(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new BundleError('malformed', 'Non-finite number');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    return `{${Object.keys(value).sort().map(key => {
      if (value[key] === undefined) throw new BundleError('malformed', `Undefined field: ${key}`);
      return `${JSON.stringify(key)}:${canonicalJson(value[key])}`;
    }).join(',')}}`;
  }
  throw new BundleError('malformed', `Unsupported JSON value: ${typeof value}`);
}

const SECRET_PATTERNS = Object.freeze([
  ['private_key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['aws_access_key', /\bAKIA[0-9A-Z]{16}\b/],
  ['github_token', /\bgh[pousr]_[A-Za-z0-9]{30,}\b/],
  ['api_key', /\bsk-[A-Za-z0-9_-]{20,}\b/],
  ['slack_token', /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/],
  ['local_home_path', /(?:\/Users\/|\/home\/|[A-Za-z]:\\Users\\)[^\s"'/\\]+/],
]);

/** Refuse secret-like or host-identifying content before it reaches a distributable path. */
export function scanForSecrets(text) {
  return SECRET_PATTERNS.filter(([, pattern]) => pattern.test(text)).map(([name]) => name);
}

const problemRecord = problem => ({ id: problem.id, statement: problem.statement, imports: [...problem.imports], opens: [...problem.opens] });

function jsonDepth(value, depth = 1) {
  if (value === null || typeof value !== 'object') return depth;
  let max = depth;
  for (const child of Object.values(value)) max = Math.max(max, jsonDepth(child, depth + 1));
  return max;
}

/**
 * Build the manifest and object bytes in memory. Pure apart from reading the
 * trusted local pin files and model sources under `projectRoot`.
 */
export async function buildLeanBundle({ problem, source, heartbeats, projectRoot, allowedModels = [], producerClaims = {} }) {
  const frozen = validateProblem(problem, { allowedModels });
  const guarded = validateStandalone(frozen, source, heartbeats);
  const environmentClaims = await readPinnedEnvironment(projectRoot);
  const missingPins = Object.entries(environmentClaims).filter(([, digest]) => digest === null).map(([name]) => name);
  if (missingPins.length) throw new BundleError('dependency_unavailable', `Missing pinned environment files: ${missingPins.join(', ')}`);
  const models = await readLocalModels(projectRoot, frozen.imports);
  const missingModels = models.filter(model => model.sha256 === null).map(model => model.module);
  if (missingModels.length) throw new BundleError('dependency_unavailable', `Missing local model modules: ${missingModels.join(', ')}`);
  const claimsText = canonicalJson(producerClaims);
  const blobs = new Map([
    ['problem', Buffer.from(`${canonicalJson(problemRecord(frozen))}\n`, 'utf8')],
    ['proof-source', Buffer.from(source, 'utf8')],
  ]);
  for (const [role, bytes] of [...blobs, ['producer-claims', Buffer.from(claimsText)]]) {
    const findings = scanForSecrets(bytes.toString('utf8'));
    if (findings.length) throw new BundleError('secret_detected', `Refusing to export ${role}: ${findings.join(', ')}`);
  }
  const objects = [...blobs].map(([role, bytes]) => ({ role, sha256: sha256Hex(bytes), bytes: bytes.length, mediaType: BUNDLE_ROLES[role] }))
    .sort((a, b) => a.role < b.role ? -1 : a.role > b.role ? 1 : 0);
  const manifest = {
    format: BUNDLE_FORMAT, version: BUNDLE_VERSION,
    subject: {
      theorem: frozen.id, statementSha256: guarded.statementHash, sourceSha256: guarded.sourceHash, heartbeats,
      imports: [...frozen.imports], opens: [...frozen.opens], validationPolicy: FINAL_VALIDATION_POLICY,
      provider: LEAN_PROVIDER_ID, providerVersion: LEAN_PROVIDER_VERSION,
    },
    roots: [guarded.sourceHash],
    objects,
    environmentClaims,
    models,
    replayRequirements: { freshChecks: REQUIRED_FRESH_CHECKS, proposer: false, network: false, compiledInputs: false },
    producerClaims: JSON.parse(claimsText),
    limitations: [...BUNDLE_LIMITATIONS],
  };
  const manifestBytes = Buffer.from(`${canonicalJson(manifest)}\n`, 'utf8');
  if (manifestBytes.length > BUNDLE_LIMITS.manifestBytes) throw new BundleError('limit_exceeded', 'Manifest too large');
  if (jsonDepth(manifest) > BUNDLE_LIMITS.depth) throw new BundleError('limit_exceeded', 'Manifest nesting too deep');
  return { manifest, manifestBytes, manifestSha256: sha256Hex(manifestBytes), blobs };
}

async function writeDurable(file, bytes) {
  const handle = await open(file, 'wx', 0o444);
  try { await handle.writeFile(bytes); await handle.sync(); }
  finally { await handle.close(); }
}

/**
 * Export a bundle directory. `destination` must not exist. Objects are staged
 * beside it and the directory is published by a single rename, manifest last.
 * Returns the manifest digest for the caller to deliver over a separate channel.
 */
export async function exportLeanBundle(destination, input) {
  const built = await buildLeanBundle(input);
  const target = path.resolve(destination);
  try { await lstat(target); throw new BundleError('destination_exists', `Destination already exists: ${destination}`); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const staging = `${target}.staging-${randomBytes(6).toString('hex')}`;
  await mkdir(path.join(staging, 'objects', 'sha256'), { recursive: true });
  try {
    for (const bytes of built.blobs.values()) await writeDurable(path.join(staging, 'objects', 'sha256', sha256Hex(bytes)), bytes);
    await writeDurable(path.join(staging, 'manifest.json'), built.manifestBytes);
    await rename(staging, target);
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
  return { bundleDir: target, manifestSha256: built.manifestSha256, manifest: built.manifest };
}

async function readBounded(file, limit) {
  const info = await lstat(file);
  if (info.isSymbolicLink() || !info.isFile()) throw new BundleError('malformed', `Not a regular file: ${path.basename(file)}`);
  if (info.size > limit) throw new BundleError('limit_exceeded', `File exceeds limit: ${path.basename(file)}`);
  const bytes = await readFile(file);
  if (bytes.length > limit) throw new BundleError('limit_exceeded', `File grew beyond limit: ${path.basename(file)}`);
  return bytes;
}

const fail = (code, message) => { throw new BundleError(code, message); };
const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function validateManifestShape(manifest) {
  const subject = manifest.subject;
  if (!isPlainObject(subject) || typeof subject.theorem !== 'string' || !isSha256Hex(subject.statementSha256) ||
      !isSha256Hex(subject.sourceSha256) || !Number.isSafeInteger(subject.heartbeats) || subject.heartbeats < 1 ||
      !Array.isArray(subject.imports) || !Array.isArray(subject.opens) || subject.validationPolicy !== FINAL_VALIDATION_POLICY ||
      subject.provider !== LEAN_PROVIDER_ID || subject.providerVersion !== LEAN_PROVIDER_VERSION)
    fail('malformed', 'Invalid or unsupported subject');
  if (!Array.isArray(manifest.objects) || manifest.objects.length > BUNDLE_LIMITS.objects) fail('malformed', 'Invalid object inventory');
  const roles = new Set();
  for (const entry of manifest.objects) {
    if (!isPlainObject(entry) || !Object.hasOwn(BUNDLE_ROLES, entry.role) || roles.has(entry.role))
      fail('malformed', `Unknown or duplicate object role: ${entry?.role}`);
    roles.add(entry.role);
    if (!isSha256Hex(entry.sha256) || !Number.isSafeInteger(entry.bytes) || entry.bytes < 0 ||
        entry.bytes > BUNDLE_LIMITS.objectBytes || entry.mediaType !== BUNDLE_ROLES[entry.role])
      fail('malformed', `Invalid object descriptor: ${entry.role}`);
    if (Object.keys(entry).sort().join(',') !== 'bytes,mediaType,role,sha256') fail('malformed', `Unexpected descriptor fields: ${entry.role}`);
  }
  for (const role of Object.keys(BUNDLE_ROLES)) if (!roles.has(role)) fail('incomplete', `Missing required object role: ${role}`);
  const proof = manifest.objects.find(entry => entry.role === 'proof-source');
  if (!Array.isArray(manifest.roots) || manifest.roots.length !== 1 || manifest.roots[0] !== proof.sha256 || proof.sha256 !== subject.sourceSha256)
    fail('malformed', 'Roots must name exactly the proof source');
  if (!isPlainObject(manifest.environmentClaims) || !Array.isArray(manifest.models) || !isPlainObject(manifest.replayRequirements))
    fail('malformed', 'Missing environment, model or replay requirement sections');
}

/**
 * Inspect a bundle without executing anything.
 * @returns {Promise<{ok: boolean, admissible: boolean, reason: string|null, message?: string,
 *   manifestSha256?: string, manifest?: object, objects?: Map<string, Buffer>}>}
 */
export async function inspectLeanBundle(bundleDir) {
  const root = path.resolve(bundleDir);
  try {
    const top = (await readdir(root)).sort();
    if (top.join(',') !== 'manifest.json,objects') fail('unlisted_content', `Unexpected bundle entries: ${top.join(', ')}`);
    const objectsDir = path.join(root, 'objects');
    if ((await readdir(objectsDir)).join(',') !== 'sha256') fail('unlisted_content', 'objects/ may only contain sha256/');
    const manifestBytes = await readBounded(path.join(root, 'manifest.json'), BUNDLE_LIMITS.manifestBytes);
    const manifestSha256 = sha256Hex(manifestBytes);
    const text = manifestBytes.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(manifestBytes)) fail('malformed', 'Manifest is not valid UTF-8');
    let manifest;
    try { manifest = JSON.parse(text); } catch { fail('malformed', 'Manifest is not JSON'); }
    if (!isPlainObject(manifest) || manifest.format !== BUNDLE_FORMAT) fail('malformed', 'Not a Lean evidence bundle');
    if (jsonDepth(manifest) > BUNDLE_LIMITS.depth) fail('limit_exceeded', 'Manifest nesting too deep');
    if (manifest.version !== BUNDLE_VERSION) {
      return { ok: true, admissible: false, reason: 'unknown_version', manifestSha256, manifest: { format: manifest.format, version: manifest.version } };
    }
    // Canonical bytes exclude duplicate keys, reordered fields and hidden whitespace.
    if (`${canonicalJson(manifest)}\n` !== text) fail('malformed', 'Manifest is not in canonical form');
    validateManifestShape(manifest);
    const blobDir = path.join(objectsDir, 'sha256');
    const present = (await readdir(blobDir)).sort();
    const listed = [...new Set(manifest.objects.map(entry => entry.sha256))].sort();
    const unlisted = present.filter(name => !listed.includes(name));
    if (unlisted.length) fail('unlisted_content', `Unlisted objects: ${unlisted.length}`);
    const objects = new Map();
    let total = 0;
    for (const entry of manifest.objects) {
      if (!present.includes(entry.sha256)) fail('incomplete', `Missing required object: ${entry.role}`);
      const bytes = await readBounded(path.join(blobDir, entry.sha256), BUNDLE_LIMITS.objectBytes);
      total += bytes.length;
      if (total > BUNDLE_LIMITS.totalBytes) fail('limit_exceeded', 'Bundle exceeds total size limit');
      if (bytes.length !== entry.bytes || sha256Hex(bytes) !== entry.sha256) fail('digest_mismatch', `Object bytes do not match descriptor: ${entry.role}`);
      objects.set(entry.role, bytes);
    }
    return { ok: true, admissible: true, reason: null, manifestSha256, manifest, objects };
  } catch (error) {
    if (error instanceof BundleError) return { ok: false, admissible: false, reason: error.code, message: error.message };
    if (error.code === 'ENOENT') return { ok: false, admissible: false, reason: 'incomplete', message: 'Bundle file missing' };
    throw error;
  }
}
