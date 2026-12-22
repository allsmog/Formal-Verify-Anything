// Conservative input snapshots. A directory target is hashed as a whole tree:
// every regular file is part of the closure, links and special files are
// unresolved inputs that block reuse, and VCS internals, outputs and
// credential-like files are listed as exclusions rather than silently pruned.

import { lstat, open, readdir } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { canonicalBytes, digestObject, parseStrictJson, sha256Hex } from './canonical.mjs';
import { inputError, ReviewError, EXIT } from './errors.mjs';
import { decodeObject } from './schema.mjs';
import { BUILTINS, BUILTIN_REPOSITORY, builtinName } from './demo-data.mjs';

export const SNAPSHOT_LIMITS = Object.freeze({ maxFiles: 10000, maxFileBytes: 256 * 1024 * 1024, maxTotalBytes: 1024 * 1024 * 1024, maxDepth: 64 });
export const MAX_DESCRIPTOR_BYTES = 4 * 1024 * 1024;
export const PROJECT_FILE = 'fva-review.json';
const EXCLUDED_DIRECTORIES = new Map([['.git', 'vcs-internal'], ['.hg', 'vcs-internal'], ['.svn', 'vcs-internal'],
  ['.fva', 'tool-output'], ['.lake', 'build-cache']]);
const CREDENTIAL_NAME = /^(?:\.env(?:\..*)?|\.netrc|\.npmrc|\.pypirc|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|.*\.(?:pem|key|p12|pfx)|credentials(?:\.json)?)$/i;
/** A bare model file declares no repository or entry, so no approval can name it. */
export const FILE_SUBJECT = Object.freeze({ repository: 'local', entry: 'queue.model' });
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;

const byUtf8 = (a, b) => Buffer.compare(Buffer.from(a.path, 'utf8'), Buffer.from(b.path, 'utf8'));

/** Read one regular file without following links and detect concurrent change. */
export async function readRegularFile(file, maxBytes, label = file) {
  const before = await lstat(file).catch(() => null);
  if (!before) throw inputError('INPUT_MISSING', 'Input does not exist', { path: label });
  if (before.isSymbolicLink()) throw inputError('INPUT_SYMLINK', 'Symbolic links are not followed', { path: label });
  if (!before.isFile()) throw inputError('INPUT_NOT_FILE', 'Input is not a regular file', { path: label });
  if (before.size > maxBytes) throw inputError('INPUT_TOO_LARGE', `Input exceeds ${maxBytes} bytes`, { path: label });
  const handle = await open(file, constants.O_RDONLY | NO_FOLLOW);
  try {
    const stat = await handle.stat();
    if (stat.ino !== before.ino || stat.dev !== before.dev) throw new ReviewError('INPUT_RACE', 'Input changed during acquisition', { path: label, exit: EXIT.HOLD });
    const bytes = await handle.readFile();
    const after = await handle.stat();
    if (bytes.length !== stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) {
      throw new ReviewError('INPUT_RACE', 'Input changed during acquisition', { path: label, exit: EXIT.HOLD });
    }
    return { bytes, mode: stat.mode };
  } finally { await handle.close(); }
}

async function snapshotOnce(root, limits) {
  const entries = [], unresolved = [], excluded = [], files = new Map();
  const folded = new Map();
  let total = 0;
  const walk = async (dir, rel, depth) => {
    if (depth > limits.maxDepth) { unresolved.push({ path: rel || '.', code: 'TOO_DEEP' }); return; }
    const children = (await readdir(dir, { withFileTypes: true })).sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)));
    for (const child of children) {
      const relPath = rel ? `${rel}/${child.name}` : child.name;
      const key = relPath.normalize('NFC').toLowerCase();
      if (folded.has(key)) unresolved.push({ path: relPath, code: 'PATH_COLLISION' });
      folded.set(key, relPath);
      // eslint-disable-next-line no-control-regex
      if (/[\u0000-\u001f\u007f\\]/.test(child.name)) { unresolved.push({ path: relPath.replace(/[^\x20-\x7e]/g, '?'), code: 'UNPORTABLE_NAME' }); continue; }
      const absolute = path.join(dir, child.name);
      if (child.isSymbolicLink()) { unresolved.push({ path: relPath, code: 'SYMLINK' }); continue; }
      if (child.isDirectory()) {
        if (EXCLUDED_DIRECTORIES.has(child.name)) { excluded.push({ path: relPath, reason: EXCLUDED_DIRECTORIES.get(child.name) }); continue; }
        await walk(absolute, relPath, depth + 1);
        continue;
      }
      if (!child.isFile()) { unresolved.push({ path: relPath, code: 'SPECIAL_FILE' }); continue; }
      if (CREDENTIAL_NAME.test(child.name)) { excluded.push({ path: relPath, reason: 'credential-like' }); continue; }
      if (entries.length >= limits.maxFiles) throw inputError('SNAPSHOT_TOO_LARGE', `More than ${limits.maxFiles} files`, { path: relPath });
      const { bytes, mode } = await readRegularFile(absolute, limits.maxFileBytes, relPath);
      total += bytes.length;
      if (total > limits.maxTotalBytes) throw inputError('SNAPSHOT_TOO_LARGE', `More than ${limits.maxTotalBytes} bytes`, { path: relPath });
      const sha256 = sha256Hex(bytes);
      entries.push({ path: relPath, role: 'source', executable: (mode & 0o111) !== 0, bytes: bytes.length, sha256 });
      files.set(relPath, bytes);
    }
  };
  await walk(root, '', 0);
  entries.sort(byUtf8); unresolved.sort(byUtf8); excluded.sort(byUtf8);
  return { closure: { version: 'fva.review.closure/1', entries, unresolved, excluded }, files };
}

/** Snapshot a directory tree. Retries once on a concurrent change, then reports INPUT_RACE. */
export async function snapshotDirectory(root, { limits = SNAPSHOT_LIMITS, roles = {} } = {}) {
  const stat = await lstat(root).catch(() => null);
  if (!stat) throw inputError('INPUT_MISSING', 'Target does not exist', { path: path.basename(root) });
  if (stat.isSymbolicLink()) throw inputError('INPUT_SYMLINK', 'Target directory is a symbolic link', { path: path.basename(root) });
  if (!stat.isDirectory()) throw inputError('INPUT_NOT_DIRECTORY', 'Target is not a directory', { path: path.basename(root) });
  let snapshot;
  for (let attempt = 0; ; attempt++) {
    try {
      snapshot = await snapshotOnce(root, limits);
      // Rehash the staged copies against the manifest before use.
      for (const entry of snapshot.closure.entries) {
        if (sha256Hex(snapshot.files.get(entry.path)) !== entry.sha256) throw new ReviewError('INPUT_RACE', 'Staged copy changed', { path: entry.path, exit: EXIT.HOLD });
      }
      break;
    } catch (error) {
      if (error.code === 'INPUT_RACE' && attempt === 0) continue;
      throw error;
    }
  }
  for (const entry of snapshot.closure.entries) if (Object.hasOwn(roles, entry.path)) entry.role = roles[entry.path];
  return snapshot;
}

/** Sorted change list between two closures, by path. */
export function diffClosures(base, head) {
  const a = new Map(base.entries.map(entry => [entry.path, entry]));
  const b = new Map(head.entries.map(entry => [entry.path, entry]));
  const changes = [];
  for (const [file, entry] of a) {
    const other = b.get(file);
    if (!other) changes.push({ path: file, change: 'removed', role: entry.role });
    else if (other.sha256 !== entry.sha256) changes.push({ path: file, change: 'modified', role: other.role });
    else if (other.executable !== entry.executable || other.role !== entry.role) changes.push({ path: file, change: 'mode', role: other.role });
  }
  for (const [file, entry] of b) if (!a.has(file)) changes.push({ path: file, change: 'added', role: entry.role });
  return changes.sort(byUtf8);
}

function relativeInside(file, field) {
  if (typeof file !== 'string' || !file.length || file.includes('\\') || file.startsWith('/') ||
      file.split('/').some(part => part === '..' || part === '.' || part === '')) {
    throw inputError('INVALID_PATH', 'Paths in fva-review.json must be relative POSIX paths inside the directory', { path: field });
  }
  return file;
}

export function parseModelBytes(bytes, label) {
  return decodeObject(parseStrictJson(bytes, { path: label }), 'queue.model/1', label);
}

function parseInvariantBytes(bytes, label) {
  return decodeObject(parseStrictJson(bytes, { path: label }), 'queue.invariant/1', label);
}

/**
 * Resolve a review target: a built-in fixture, a single queue.model/1 file, or
 * a project directory with fva-review.json. Never executes anything.
 * @returns {Promise<{kind: string, origin: 'fixture'|'local', label: string, repository: string, entry: string,
 *   propertyId: string|null, question: string|null, model: object, modelSha256: string, proposedInvariant: object|null,
 *   closure: object, files: Map<string, Buffer>}>}
 */
export async function resolveTarget(spec, { cwd = process.cwd(), allowBareBuiltin = true } = {}) {
  if (typeof spec !== 'string' || !spec.length) throw inputError('INVALID_ARGUMENT', 'A target is required', { path: 'target' });
  const absolute = path.resolve(cwd, spec);
  const exists = await lstat(absolute).then(() => true, () => false);
  const name = spec.startsWith('builtin:') || (allowBareBuiltin && !exists) ? builtinName(spec) : null;
  if (name) return builtinTarget(name);
  if (!exists) throw inputError('INPUT_MISSING', 'Target does not exist and is not a built-in name', { path: path.basename(spec) });
  const stat = await lstat(absolute);
  if (stat.isSymbolicLink()) throw inputError('INPUT_SYMLINK', 'Symbolic links are not followed', { path: path.basename(spec) });
  if (stat.isFile()) {
    const { bytes } = await readRegularFile(absolute, MAX_DESCRIPTOR_BYTES, path.basename(spec));
    const model = parseModelBytes(bytes, path.basename(spec));
    const file = path.basename(absolute);
    const closure = { version: 'fva.review.closure/1', entries: [{ path: file, role: 'model', executable: (stat.mode & 0o111) !== 0,
      bytes: bytes.length, sha256: sha256Hex(bytes) }], unresolved: [], excluded: [] };
    return { kind: 'file', origin: 'local', label: file, ...FILE_SUBJECT, propertyId: null, question: null,
      model, modelSha256: digestObject(model), proposedInvariant: null, closure, files: new Map([[file, bytes]]) };
  }
  if (!stat.isDirectory()) throw inputError('INPUT_NOT_FILE', 'Target must be a file or directory', { path: path.basename(spec) });
  const snapshot = await snapshotDirectory(absolute);
  const descriptorBytes = snapshot.files.get(PROJECT_FILE);
  if (!descriptorBytes) {
    if (snapshot.files.has('manifest.json')) throw inputError('WRONG_KIND', 'This is a review bundle; use it as --contract or a compare base', { path: path.basename(spec) });
    throw inputError('PROJECT_MISSING', `Directory has no ${PROJECT_FILE}`, { path: path.basename(spec) });
  }
  const project = decodeObject(parseStrictJson(descriptorBytes, { path: PROJECT_FILE }), 'fva.review.project/1', PROJECT_FILE);
  const modelPath = relativeInside(project.model, `${PROJECT_FILE}.model`);
  const modelBytes = snapshot.files.get(modelPath);
  if (!modelBytes) throw inputError('INPUT_MISSING', 'Declared model is not a regular file in the snapshot', { path: modelPath });
  const model = parseModelBytes(modelBytes, modelPath);
  let proposedInvariant = null;
  const roles = { [PROJECT_FILE]: 'project', [modelPath]: 'model' };
  if (project.proposedInvariant) {
    const invariantPath = relativeInside(project.proposedInvariant, `${PROJECT_FILE}.proposedInvariant`);
    const bytes = snapshot.files.get(invariantPath);
    if (!bytes) throw inputError('INPUT_MISSING', 'Declared invariant is not a regular file in the snapshot', { path: invariantPath });
    proposedInvariant = parseInvariantBytes(bytes, invariantPath);
    roles[invariantPath] = 'invariant';
  }
  for (const entry of snapshot.closure.entries) if (Object.hasOwn(roles, entry.path)) entry.role = roles[entry.path];
  return { kind: 'directory', origin: 'local', label: path.basename(absolute), repository: project.repository, entry: project.entry,
    propertyId: project.propertyId, question: project.question ?? null, model, modelSha256: digestObject(model),
    proposedInvariant, closure: snapshot.closure, files: snapshot.files };
}

export function builtinTarget(name) {
  const fixture = BUILTINS[name];
  const modelBytes = canonicalBytes(fixture.model);
  const invariantBytes = canonicalBytes(fixture.invariant);
  const entries = [
    { path: 'queue.invariant.json', role: 'invariant', executable: false, bytes: invariantBytes.length, sha256: sha256Hex(invariantBytes) },
    { path: 'queue.model.json', role: 'model', executable: false, bytes: modelBytes.length, sha256: sha256Hex(modelBytes) },
  ];
  return { kind: 'builtin', origin: 'fixture', label: name, repository: BUILTIN_REPOSITORY, entry: 'queue', propertyId: 'queue.capacity',
    question: null, model: structuredClone(fixture.model), modelSha256: digestObject(fixture.model),
    proposedInvariant: structuredClone(fixture.invariant),
    closure: { version: 'fva.review.closure/1', entries, unresolved: [], excluded: [] },
    files: new Map([['queue.invariant.json', invariantBytes], ['queue.model.json', modelBytes]]) };
}
