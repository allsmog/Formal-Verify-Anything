// Shared helpers for portable receipts (FVA-058, FVA-059, FVA-060, FVA-064,
// FVA-065, FVA-068). Everything here is data only: no subprocess, network,
// dynamic import or link following. Writers only create new directories and
// never touch an existing path.
import { randomBytes } from 'node:crypto';
import { lstat, mkdir, open, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { canonicalize, parseStrictJson, sha256Hex, SHA_PATTERN } from '../../review/canonical.mjs';
import { ReviewError, safeText } from '../../review/errors.mjs';
import { readRegularFile } from '../../review/scope.mjs';

export { sha256Hex, safeText };

export class PortableError extends Error {
  /**
   * @param {string} code stable reason code
   * @param {string} message bounded human text that never echoes secret bytes
   */
  constructor(code, message) { super(message); this.name = 'PortableError'; this.code = code; }
}

export function fail(code, message) { throw new PortableError(code, message); }

export const isSha256 = value => typeof value === 'string' && SHA_PATTERN.test(value);
export const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

const NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
/** Logical names for inputs, outputs, artifacts and roles. No path separators, no control characters. */
export const isName = value => typeof value === 'string' && NAME.test(value);

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
/** Bounded display or identity text without control, ANSI or bidi characters. */
export const isText = (value, max = 512) => typeof value === 'string' && value.length > 0 && value.length <= max && !CONTROL.test(value);

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
export const isIsoTime = value => typeof value === 'string' && ISO.test(value) && Number.isFinite(Date.parse(value));

/** Reject unknown or missing fields so every structured object has a closed schema. */
export function exactKeys(value, required, optional = [], label = 'object') {
  if (!isPlainObject(value)) fail('malformed', `${label} must be a JSON object`);
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(value)) if (!allowed.has(key)) fail('malformed', `${label} has an unexpected field: ${safeText(key, 80)}`);
  for (const key of required) if (!Object.hasOwn(value, key)) fail('malformed', `${label} is missing field: ${key}`);
}

/** RFC 8785 canonical bytes (safe integers only), as a Buffer. */
export function canonicalBytesOf(value) {
  try { return Buffer.from(canonicalize(value), 'utf8'); }
  catch (error) {
    if (error instanceof ReviewError) fail('malformed', `Cannot canonicalize: ${error.message}`);
    throw error;
  }
}

/** Strict JSON parse: no duplicate keys, no BOM, no floats, bounded depth. */
export function parseJsonBytes(bytes, label = 'input') {
  try { return parseStrictJson(bytes, { path: label }); }
  catch (error) {
    if (error instanceof ReviewError) fail('malformed', `${label}: ${error.message}`);
    throw error;
  }
}

/** Parse bytes that must already be in canonical form. */
export function parseCanonical(bytes, label = 'input') {
  const value = parseJsonBytes(bytes, label);
  if (!canonicalBytesOf(value).equals(Buffer.from(bytes))) fail('noncanonical', `${label} is not in canonical form`);
  return value;
}

/** Sort by UTF-8 bytes, which is the order canonical sets use. */
export const byteOrder = (a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));

/** Validate a list of `{name, sha256}` references: unique names, sorted, digests well formed. */
export function validateRefs(list, label) {
  if (!Array.isArray(list) || list.length > 10_000) fail('malformed', `${label} must be an array`);
  let previous = null;
  for (const [index, ref] of list.entries()) {
    exactKeys(ref, ['name', 'sha256'], [], `${label}[${index}]`);
    if (!isName(ref.name) || !isSha256(ref.sha256)) fail('malformed', `${label}[${index}] has an invalid name or digest`);
    if (previous !== null && byteOrder(previous, ref.name) >= 0) fail('malformed', `${label} must be sorted with unique names`);
    previous = ref.name;
  }
  return list;
}

export const sortRefs = refs => [...refs].map(({ name, sha256 }) => ({ name, sha256 })).sort((a, b) => byteOrder(a.name, b.name));

const READ_CODES = Object.freeze({
  INPUT_MISSING: 'missing', INPUT_SYMLINK: 'symlink', INPUT_NOT_FILE: 'not_regular_file', INPUT_TOO_LARGE: 'limit_exceeded', INPUT_RACE: 'changed_during_read',
});

/** Read one regular file without following links, bounded by `limit` bytes. */
export async function readFileBounded(file, limit, label) {
  try { return (await readRegularFile(file, limit, label)).bytes; }
  catch (error) {
    if (error instanceof ReviewError) fail(READ_CODES[error.code] ?? 'unreadable', `${label}: ${error.message}`);
    throw error;
  }
}

/** List a real directory (not a link) as `{name, kind}` entries. */
export async function listDirectory(dir, label) {
  const info = await lstat(dir).catch(() => null);
  if (!info) fail('missing', `${label} does not exist`);
  if (info.isSymbolicLink() || !info.isDirectory()) fail('not_directory', `${label} must be a real directory`);
  const entries = await readdir(dir, { withFileTypes: true });
  return entries.map(entry => ({
    name: entry.name,
    kind: entry.isSymbolicLink() ? 'link' : entry.isDirectory() ? 'dir' : entry.isFile() ? 'file' : 'other',
  })).sort((a, b) => byteOrder(a.name, b.name));
}

const SEGMENT = /^[A-Za-z0-9._-]{1,128}$/;
function checkRelative(relative) {
  const parts = relative.split('/');
  if (parts.some(part => !SEGMENT.test(part) || part === '.' || part === '..')) fail('malformed', 'Invalid output path');
  return parts;
}

async function writeDurable(file, bytes) {
  const handle = await open(file, 'wx', 0o444);
  try { await handle.writeFile(bytes); await handle.sync(); }
  finally { await handle.close(); }
}

async function syncDirectory(dir) {
  try { const handle = await open(dir, 'r'); try { await handle.sync(); } finally { await handle.close(); } }
  catch { /* directory sync is unsupported on some platforms */ }
}

/**
 * Publish a new directory from in-memory files. The destination must not
 * exist and its parent must be a real directory. Files are written
 * create-if-absent into a private sibling staging directory, in insertion order
 * (put the manifest last), then published by one rename.
 * @param {string} destination
 * @param {Map<string, Buffer>} files relative POSIX paths to bytes
 */
export async function publishDirectory(destination, files) {
  const target = path.resolve(destination);
  const parent = await lstat(path.dirname(target)).catch(() => null);
  if (!parent || parent.isSymbolicLink() || !parent.isDirectory()) fail('destination_invalid', 'Destination parent must be an existing directory');
  if (await lstat(target).then(() => true, () => false)) fail('destination_exists', 'Destination already exists; choose a new directory');
  const staging = `${target}.staging-${randomBytes(6).toString('hex')}`;
  await mkdir(staging, { mode: 0o700 });
  try {
    for (const [relative, bytes] of files) {
      const parts = checkRelative(relative);
      const file = path.join(staging, ...parts);
      await mkdir(path.dirname(file), { recursive: true });
      await writeDurable(file, bytes);
    }
    await rename(staging, target);
    await syncDirectory(path.dirname(target));
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
  return target;
}

/** Strict base64: canonical alphabet and padding only. */
export function decodeBase64(text, label) {
  if (typeof text !== 'string' || text.length > 8 * 1024 * 1024 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(text))
    fail('malformed', `${label} is not canonical base64`);
  const bytes = Buffer.from(text, 'base64');
  if (bytes.toString('base64') !== text) fail('malformed', `${label} is not canonical base64`);
  return bytes;
}
