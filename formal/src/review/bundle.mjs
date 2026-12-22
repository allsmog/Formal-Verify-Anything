// Portable review bundles: manifest.json plus content-addressed objects.
// The reader is data only. It never runs tools, follows links, fetches URLs or
// trusts declared lengths: every object is re-hashed and every structured
// object is decoded against its closed schema and must be canonical bytes.

import { lstat, mkdir, open, readdir, rename, rm, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { canonicalBytes, canonicalize, digestObject, parseStrictJson, sha256Hex, SHA_PATTERN } from './canonical.mjs';
import { inputError } from './errors.mjs';
import { decodeObject, KNOWN_VERSIONS } from './schema.mjs';
import { parseModelBytes, readRegularFile } from './scope.mjs';

export const BUNDLE_VERSION = 'fva.review.bundle/1';
export const BUNDLE_LIMITS = Object.freeze({ maxManifestBytes: 4 * 1024 * 1024, maxObjects: 10000,
  maxObjectBytes: 256 * 1024 * 1024, maxTotalBytes: 1024 * 1024 * 1024, maxDepth: 64 });

export const ROLE_VERSIONS = Object.freeze({
  receipt: 'fva.review.receipt/1', request: 'fva.review.request/1', contract: 'fva.review.contract/1',
  'proposed-contract': 'fva.review.contract/1', subject: 'fva.review.subject/1', invariant: 'queue.invariant/1',
  'proposed-invariant': 'queue.invariant/1', model: 'queue.model/1', closure: 'fva.review.closure/1', build: 'fva.review.build/1',
  binding: 'fva.review.binding/1', policy: 'fva.review.policy/1', 'provider-lock': 'fva.review.provider-lock/1',
  budget: 'fva.review.budget/1', plan: 'fva.review.plan/1', meaning: 'fva.review.meaning/1', observer: 'fva.review.observer/1',
  'build-policy': 'fva.review.build-policy/1', obligations: 'fva.review.obligations/1', checks: 'fva.review.checks/1',
  usage: 'fva.review.usage/1', provenance: 'fva.review.provenance/1', trace: 'fva.review.trace/1',
  certificate: 'fva.review.certificate/1', source: null,
});

/** Mutable set of content-addressed objects used while assembling a bundle. */
export class ObjectSet {
  constructor() { this.map = new Map(); }
  addJson(value, role) {
    const version = ROLE_VERSIONS[role];
    if (version === undefined || version === null) throw inputError('UNKNOWN_ROLE', `Unknown structured role ${role}`);
    decodeObject(value, version, `$.${role}`);
    return this.addBytes(canonicalBytes(value), role);
  }
  addBytes(bytes, role) {
    if (!Object.hasOwn(ROLE_VERSIONS, role)) throw inputError('UNKNOWN_ROLE', `Unknown role ${role}`);
    const sha256 = sha256Hex(bytes);
    const existing = this.map.get(sha256);
    if (existing) existing.roles.add(role);
    else this.map.set(sha256, { bytes: Buffer.from(bytes), roles: new Set([role]) });
    return sha256;
  }
}

async function writeDurable(file, bytes) {
  const handle = await open(file, 'wx', 0o644);
  try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
}

async function syncDirectory(dir) {
  try { const handle = await open(dir, 'r'); try { await handle.sync(); } finally { await handle.close(); } } catch { /* unsupported */ }
}

/**
 * Write a bundle into a new directory. Refuses an occupied destination. Objects
 * are written create-if-absent and verified; the manifest is published last by
 * an atomic rename.
 */
export async function writeBundle(destination, { objects, roots, missing = [], derivation = 'check' }) {
  const target = path.resolve(destination);
  const parent = path.dirname(target);
  // Only the parent may be reached through a link, such as /tmp on macOS. The destination itself must be new.
  const parentStat = await stat(parent).catch(() => null);
  if (!parentStat?.isDirectory()) throw inputError('DESTINATION_INVALID', 'Destination parent must be an existing directory', { path: path.basename(parent) });
  try { await mkdir(target); }
  catch (error) {
    if (error.code === 'EEXIST') throw inputError('DESTINATION_OCCUPIED', 'Destination already exists; choose a new directory', { path: path.basename(target) });
    throw error;
  }
  try {
    const store = path.join(target, 'objects', 'sha256');
    await mkdir(store, { recursive: true });
    const entries = [];
    for (const [sha256, object] of [...objects.map.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
      if (sha256Hex(object.bytes) !== sha256) throw inputError('DIGEST_MISMATCH', 'Object bytes changed before write', { path: sha256 });
      await writeDurable(path.join(store, sha256), object.bytes);
      entries.push({ sha256, bytes: object.bytes.length, roles: [...object.roles].sort() });
    }
    await syncDirectory(store);
    const manifest = decodeObject({ version: BUNDLE_VERSION, roots, objects: entries, missing,
      provenance: { producer: 'fva-review', derivation } }, BUNDLE_VERSION, '$.manifest');
    const staging = path.join(target, `.manifest-${randomUUID()}.tmp`);
    await writeDurable(staging, canonicalBytes(manifest));
    await rename(staging, path.join(target, 'manifest.json'));
    await syncDirectory(target);
    return { path: target, manifestSha256: digestObject(manifest), objects: entries.length };
  } catch (error) {
    await rm(target, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Read and fully verify a bundle directory. Returns decoded roots and the
 * object map, or throws a typed ReviewError. A manifest with an unknown version
 * returns {supported: false} metadata without any admission.
 */
export async function readBundle(directory, { limits = BUNDLE_LIMITS } = {}) {
  const root = path.resolve(directory);
  const label = path.basename(root);
  const stat = await lstat(root).catch(() => null);
  if (!stat) throw inputError('INPUT_MISSING', 'Bundle does not exist', { path: label });
  if (stat.isSymbolicLink()) throw inputError('INPUT_SYMLINK', 'Bundle directory is a symbolic link', { path: label });
  if (!stat.isDirectory()) throw inputError('BUNDLE_NOT_DIRECTORY', 'A bundle is a directory', { path: label });
  const top = await readdir(root, { withFileTypes: true });
  const allowedTop = { 'manifest.json': 'file', objects: 'dir', attestations: 'dir' };
  for (const entry of top) {
    const kind = allowedTop[entry.name];
    if (!kind || (kind === 'file' ? !entry.isFile() : !entry.isDirectory()) || entry.isSymbolicLink()) {
      throw inputError('UNLISTED_CONTENT', 'Unexpected entry at the bundle root', { path: entry.name.slice(0, 120) });
    }
  }
  const { bytes: manifestBytes } = await readRegularFile(path.join(root, 'manifest.json'), limits.maxManifestBytes, 'manifest.json');
  const raw = parseStrictJson(manifestBytes, { maxDepth: limits.maxDepth, path: 'manifest.json' });
  if (raw && typeof raw === 'object' && typeof raw.version === 'string' && raw.version !== BUNDLE_VERSION && !KNOWN_VERSIONS.has(raw.version)) {
    return { supported: false, version: raw.version.slice(0, 120), manifestSha256: sha256Hex(manifestBytes) };
  }
  const manifest = decodeObject(raw, BUNDLE_VERSION, 'manifest.json');
  if (manifest.objects.length > limits.maxObjects) throw inputError('TOO_MANY_OBJECTS', `More than ${limits.maxObjects} objects`, { path: 'manifest.json.objects' });
  const declared = new Map();
  for (const [index, entry] of manifest.objects.entries()) {
    const where = `manifest.json.objects[${index}]`;
    if (declared.has(entry.sha256)) throw inputError('DUPLICATE_OBJECT', 'Object listed twice', { path: where });
    if (!entry.roles.length || new Set(entry.roles).size !== entry.roles.length) throw inputError('AMBIGUOUS_ROLE', 'Roles must be nonempty and unique', { path: where });
    const versions = new Set();
    for (const role of entry.roles) {
      if (!Object.hasOwn(ROLE_VERSIONS, role)) throw inputError('UNKNOWN_ROLE', `Unknown role ${role}`, { path: where });
      if (ROLE_VERSIONS[role]) versions.add(ROLE_VERSIONS[role]);
    }
    if (versions.size > 1) throw inputError('AMBIGUOUS_ROLE', 'One object cannot hold two structured types', { path: where });
    if (entry.bytes > limits.maxObjectBytes) throw inputError('OBJECT_TOO_LARGE', 'Object exceeds the size limit', { path: where });
    declared.set(entry.sha256, { ...entry, version: [...versions][0] ?? null });
  }
  for (const [index, item] of manifest.missing.entries()) {
    if (declared.has(item.sha256)) throw inputError('AMBIGUOUS_ROLE', 'An object cannot be both present and missing', { path: `manifest.json.missing[${index}]` });
  }
  const objectsDir = path.join(root, 'objects');
  const objectsTop = top.some(entry => entry.name === 'objects') ? await readdir(objectsDir, { withFileTypes: true }) : [];
  for (const entry of objectsTop) {
    if (entry.name !== 'sha256' || !entry.isDirectory()) throw inputError('UNLISTED_CONTENT', 'Unexpected entry under objects/', { path: `objects/${entry.name.slice(0, 120)}` });
  }
  const storeDir = path.join(objectsDir, 'sha256');
  const present = objectsTop.length ? await readdir(storeDir, { withFileTypes: true }) : [];
  if (present.length > limits.maxObjects) throw inputError('TOO_MANY_OBJECTS', `More than ${limits.maxObjects} files`, { path: 'objects/sha256' });
  for (const entry of present) {
    if (!SHA_PATTERN.test(entry.name) || !declared.has(entry.name)) throw inputError('UNLISTED_CONTENT', 'Object file not listed in the manifest', { path: `objects/sha256/${entry.name.slice(0, 120)}` });
    if (!entry.isFile()) throw inputError('UNLISTED_CONTENT', 'Object is not a regular file', { path: `objects/sha256/${entry.name}` });
  }
  const objects = new Map();
  let total = manifestBytes.length;
  for (const [sha256, entry] of declared) {
    const where = `objects/sha256/${sha256}`;
    const file = path.join(storeDir, sha256);
    const exists = await lstat(file).then(() => true, () => false);
    if (!exists) throw inputError('MISSING_OBJECT', 'Listed object is absent', { path: where });
    const { bytes } = await readRegularFile(file, limits.maxObjectBytes, where);
    if (bytes.length !== entry.bytes) throw inputError('BAD_LENGTH', 'Object length differs from the manifest', { path: where, expected: entry.bytes, observed: bytes.length });
    total += bytes.length;
    if (total > limits.maxTotalBytes) throw inputError('BUNDLE_TOO_LARGE', 'Bundle exceeds the total size limit', { path: where });
    const actual = sha256Hex(bytes);
    if (actual !== sha256) throw inputError('DIGEST_MISMATCH', 'Object bytes do not match their digest', { path: where, expected: sha256, observed: actual });
    let value = null;
    if (entry.version) {
      value = decodeObject(parseStrictJson(bytes, { maxDepth: limits.maxDepth, path: where }), entry.version, where);
      if (canonicalize(value) !== bytes.toString('utf8')) throw inputError('NONCANONICAL_OBJECT', 'Structured object is not in canonical form', { path: where });
    }
    objects.set(sha256, { roles: entry.roles, bytes, value });
  }
  const attestations = [];
  if (top.some(entry => entry.name === 'attestations')) {
    for (const entry of await readdir(path.join(root, 'attestations'), { withFileTypes: true })) {
      if (!SHA_PATTERN.test(entry.name) || !entry.isFile()) throw inputError('UNLISTED_CONTENT', 'Unexpected attestation entry', { path: `attestations/${entry.name.slice(0, 120)}` });
      attestations.push({ name: entry.name, status: 'present-unverified' });
    }
  }
  const graph = resolveGraph(manifest, objects);
  return { supported: true, manifest, manifestSha256: digestObject(manifest), objects, attestations, ...graph };
}

/** The model object must be the one its own source file describes. */
function checkClosureModel(subject, closure, objects) {
  const models = closure.entries.filter(entry => entry.role === 'model');
  if (models.length !== 1) throw inputError('GRAPH_MISMATCH', 'The closure must name exactly one model file', { path: 'closure.entries' });
  const source = objects.get(models[0].sha256);
  if (source && digestObject(parseModelBytes(source.bytes, models[0].path)) !== subject.modelSha256)
    throw inputError('GRAPH_MISMATCH', 'The model object differs from the model file in the closure', { path: 'subject.modelSha256' });
}

function resolveGraph(manifest, objects) {
  const missing = new Map(manifest.missing.map(item => [item.sha256, item]));
  const get = (sha256, role, field, { optional = false } = {}) => {
    const object = objects.get(sha256);
    if (object) {
      if (!object.roles.includes(role)) throw inputError('ROLE_MISMATCH', `Reference does not resolve to a ${role}`, { path: field });
      return object.value ?? object.bytes;
    }
    if (missing.has(sha256) || optional) return null;
    throw inputError('MISSING_OBJECT', `Required ${role} is not in the bundle`, { path: field });
  };
  // Only the model, sources, request details and artifacts may be declared missing.
  const need = (sha256, role, field) => {
    const value = get(sha256, role, field);
    if (value === null) throw inputError('MISSING_OBJECT', `Required ${role} is declared missing`, { path: field });
    return value;
  };
  const roots = manifest.roots;
  const receipt = need(roots.receipt, 'receipt', 'roots.receipt');
  const request = need(roots.request, 'request', 'roots.request');
  const contract = need(roots.contract, 'contract', 'roots.contract');
  const subject = need(roots.subject, 'subject', 'roots.subject');
  if (receipt.requestSha256 !== roots.request) throw inputError('GRAPH_MISMATCH', 'Receipt does not reference the root request', { path: 'receipt.requestSha256' });
  if (request.contractSha256 !== roots.contract) throw inputError('GRAPH_MISMATCH', 'Request does not reference the root contract', { path: 'request.contractSha256' });
  if (request.subjectSha256 !== roots.subject) throw inputError('GRAPH_MISMATCH', 'Request does not reference the root subject', { path: 'request.subjectSha256' });
  const invariant = need(contract.nativeSpecSha256, 'invariant', 'contract.nativeSpecSha256');
  get(contract.meaningClosureSha256, 'meaning', 'contract.meaningClosureSha256');
  get(contract.observerSha256, 'observer', 'contract.observerSha256');
  get(contract.buildPolicySha256, 'build-policy', 'contract.buildPolicySha256');
  const model = subject.modelSha256 ? get(subject.modelSha256, 'model', 'subject.modelSha256') : null;
  const closure = need(subject.closureSha256, 'closure', 'subject.closureSha256');
  checkClosureModel(subject, closure, objects);
  const build = get(subject.buildSha256, 'build', 'subject.buildSha256');
  const requestObjects = {
    binding: get(request.bindingSha256, 'binding', 'request.bindingSha256'),
    policy: get(request.policySha256, 'policy', 'request.policySha256'),
    providerLock: get(request.providerLockSha256, 'provider-lock', 'request.providerLockSha256'),
    budget: get(request.budgetSha256, 'budget', 'request.budgetSha256'),
    plan: get(request.planSha256, 'plan', 'request.planSha256'),
  };
  const obligations = get(receipt.obligationsSha256, 'obligations', 'receipt.obligationsSha256');
  const checks = need(receipt.checksSha256, 'checks', 'receipt.checksSha256');
  const usage = need(receipt.usageSha256, 'usage', 'receipt.usageSha256');
  const provenance = need(receipt.provenanceSha256, 'provenance', 'receipt.provenanceSha256');
  const artifacts = receipt.artifacts.map((ref, index) => {
    const value = get(ref.sha256, ref.role, `receipt.artifacts[${index}]`);
    const object = objects.get(ref.sha256);
    if (object && object.bytes.length !== ref.bytes) throw inputError('BAD_LENGTH', 'Artifact length differs from its reference', { path: `receipt.artifacts[${index}].bytes` });
    return { ref, value };
  });
  let proposedContract = null, proposedInvariant = null;
  if (roots.proposedContract) {
    proposedContract = need(roots.proposedContract, 'proposed-contract', 'roots.proposedContract');
    proposedInvariant = need(proposedContract.nativeSpecSha256, 'proposed-invariant', 'proposedContract.nativeSpecSha256');
  }
  const absentSources = closure.entries.filter(entry => !objects.has(entry.sha256)).map(entry => entry.path);
  const replayMissing = [...(model ? [] : ['model']), ...absentSources.map(file => `source:${file}`)];
  return { receipt, receiptSha256: roots.receipt, request, requestSha256: roots.request, contract, contractSha256: roots.contract,
    subject, subjectSha256: roots.subject, invariant, model, closure, build, requestObjects, obligations, checks, usage,
    provenance, artifacts, proposedContract, proposedInvariant, replayMissing };
}
