// FVA-022 strict audit of retained Anneal artifacts.
//
// Read-only. Hashes exact retained bytes, compares them with a host inventory and the
// decoded receipt, and rejects unlisted content, links, special files and missing bytes.
// It never runs the native inspector and never promotes a result. Unknown features,
// taint and missing bytes block. A fully consistent tree still holds.

import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import path from 'node:path';
import {
  LIMITS, SHA256_RE, checkRelativePath, decodeUtf8Strict, parseStrictJson, safeText,
} from './json.mjs';
import { LINUX_VERIFICATION, inspectAnneal, readBoundedFile } from './read.mjs';
import { REVIEWED_POLICY, SCALAR_FIXTURE } from './schema.mjs';

export const RETAINED_AUDIT_KIND = 'fva.anneal.retained-audit/1';
export const INVENTORY_KIND = 'fva.anneal.inventory/1';
export const INVENTORY_ROLES = Object.freeze([
  'receipt', 'request-normalized', 'capture', 'source', 'lean-module', 'timing', 'log',
]);
const CAPTURE_PARSE_LIMIT = 64 * 1024 * 1024;
const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

async function hashRetained(absPath, cap) {
  let fh;
  try {
    fh = await open(absPath, OPEN_FLAGS);
  } catch (error) {
    return { ok: false, code: error?.code === 'ELOOP' ? 'symlink-refused' : 'missing-bytes' };
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) return { ok: false, code: 'special-file' };
    if (st.size > cap) return { ok: false, code: 'oversize' };
    const hash = createHash('sha256');
    const buf = Buffer.alloc(1024 * 1024);
    let total = 0;
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, total);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > cap) return { ok: false, code: 'oversize' };
      hash.update(buf.subarray(0, bytesRead));
    }
    return { ok: true, sha256: hash.digest('hex'), bytes: total };
  } finally {
    await fh.close();
  }
}

async function walkTree(root, add) {
  const files = new Set();
  let count = 0;
  let stopped = false;
  async function visit(abs, rel, depth) {
    if (stopped) return;
    if (depth > LIMITS.jsonDepth) { add('block', 'tree-too-deep', rel, 'directory nesting exceeds limit'); return; }
    const entries = (await readdir(abs, { withFileTypes: true })).sort((x, y) => (x.name < y.name ? -1 : 1));
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      count += 1;
      if (count > LIMITS.objects) { add('block', 'too-many-files', '', `more than ${LIMITS.objects} entries`); stopped = true; return; }
      if (e.isSymbolicLink()) add('block', 'symlink-refused', r, 'links are not followed');
      else if (e.isDirectory()) await visit(path.join(abs, e.name), r, depth + 1);
      else if (e.isFile()) files.add(r);
      else add('block', 'special-file', r, 'not a regular file');
    }
  }
  await visit(root, '', 0);
  return files;
}

function validateInventory(inv, add) {
  const entries = [];
  if (inv === null || typeof inv !== 'object' || Array.isArray(inv) || inv.kind !== INVENTORY_KIND || !Array.isArray(inv.files)) {
    add('reject', 'malformed-inventory', '', `inventory must be ${INVENTORY_KIND} with a files array`);
    return entries;
  }
  if (inv.files.length > LIMITS.objects) { add('reject', 'malformed-inventory', '/files', 'too many entries'); return entries; }
  const seen = new Set();
  inv.files.forEach((f, i) => {
    const at = `/files/${i}`;
    if (f === null || typeof f !== 'object' || Array.isArray(f)) { add('reject', 'malformed-inventory', at, 'entry must be an object'); return; }
    const pathProblem = checkRelativePath(f.path);
    if (pathProblem) { add('reject', 'unsafe-path', at, pathProblem); return; }
    if (!INVENTORY_ROLES.includes(f.role)) { add('reject', 'malformed-inventory', at, `unknown role ${safeText(f.role)}`); return; }
    if (typeof f.sha256 !== 'string' || !SHA256_RE.test(f.sha256)) { add('reject', 'malformed-inventory', at, 'sha256 must be lowercase hex'); return; }
    if (!Number.isSafeInteger(f.bytes) || f.bytes < 0) { add('reject', 'malformed-inventory', at, 'bytes must be a nonnegative integer'); return; }
    if (seen.has(f.path)) { add('reject', 'duplicate-inventory-path', at, 'duplicate path'); return; }
    seen.add(f.path);
    entries.push(f);
  });
  return entries;
}

async function loadInventory(inventory, add) {
  if (typeof inventory !== 'string') return inventory;
  const read = await readBoundedFile(inventory, LIMITS.receiptBytes);
  if (!read.ok) { add('reject', `inventory-${read.code}`, '', read.message); return null; }
  try {
    return parseStrictJson(decodeUtf8Strict(read.bytes));
  } catch (error) {
    add('reject', 'malformed-inventory', '', error.message);
    return null;
  }
}

export async function auditRetained({ receiptPath, artifactsRoot, inventory }) {
  const findings = [];
  const add = (severity, code, p, message) => findings.push({ severity, code, path: safeText(p, 256), message: safeText(message) });
  const assessment = await inspectAnneal(receiptPath);
  const files = [];

  const inv = await loadInventory(inventory, add);
  const entries = inv === null ? [] : validateInventory(inv, add);

  let tree = new Set();
  let rootOk = false;
  try {
    const st = await lstat(artifactsRoot);
    rootOk = st.isDirectory() && !st.isSymbolicLink();
  } catch { rootOk = false; }
  if (!rootOk) add('reject', 'artifacts-root-invalid', '', 'artifacts root must be a real directory');
  else tree = await walkTree(artifactsRoot, add);

  let total = 0;
  const hashed = new Map();
  for (const entry of entries) {
    if (!tree.has(entry.path)) {
      add('block', 'missing-bytes', entry.path, `retained ${entry.role} bytes are absent`);
      files.push({ path: entry.path, role: entry.role, status: 'missing' });
      continue;
    }
    const h = await hashRetained(path.join(artifactsRoot, ...entry.path.split('/')), LIMITS.objectBytes);
    if (!h.ok) {
      add('block', h.code, entry.path, 'retained object could not be verified');
      files.push({ path: entry.path, role: entry.role, status: h.code });
      continue;
    }
    total += h.bytes;
    if (total > LIMITS.totalBytes) { add('block', 'oversize', '', 'retained tree exceeds total limit'); break; }
    const match = h.sha256 === entry.sha256 && h.bytes === entry.bytes;
    if (h.sha256 !== entry.sha256) add('block', 'digest-mismatch', entry.path, 'retained bytes differ from inventory digest');
    if (h.bytes !== entry.bytes) add('block', 'size-mismatch', entry.path, 'retained byte length differs from inventory');
    hashed.set(entry.path, h);
    files.push({ path: entry.path, role: entry.role, status: match ? 'verified' : 'mismatch', sha256: h.sha256, bytes: h.bytes });
  }
  const listed = new Set(entries.map((e) => e.path));
  for (const p of tree) if (!listed.has(p)) add('block', 'unlisted-content', p, 'file is not in the inventory');

  const byRole = (role) => entries.filter((e) => e.role === role && hashed.get(e.path)?.sha256 === e.sha256);
  const d = assessment.decoded;
  if (d) {
    const receiptEntries = byRole('receipt');
    if (!receiptEntries.some((e) => e.sha256 === assessment.input.sha256)) {
      add('block', 'receipt-not-retained', '', 'inspected receipt bytes are not in the retained tree');
    }
    const req = byRole('request-normalized');
    if (!req.length) add('block', 'missing-bytes', '', 'normalized request bytes are not retained');
    else if (!req.some((e) => e.sha256 === d.digests.request)) add('block', 'request-digest-mismatch', '', 'request_sha256 differs from retained bytes');

    const cap = byRole('capture');
    if (!cap.length) add('block', 'missing-bytes', '', 'capture/capture.json is not retained');
    else if (!cap.some((e) => e.sha256 === d.digests.capture)) add('block', 'capture-digest-mismatch', '', 'capture_sha256 differs from retained bytes');
    else await checkCapture(path.join(artifactsRoot, ...cap.find((e) => e.sha256 === d.digests.capture).path.split('/')), d, add);

    d.sources.forEach((src, i) => {
      const found = entries.find((e) => e.role === 'source' && e.relative_path === src.relative_path);
      if (!found) add('block', 'source-not-retained', `/sources/${i}`, `${src.relative_path} is not retained`);
      else if (found.sha256 !== src.sha256 || hashed.get(found.path)?.sha256 !== src.sha256) {
        add('block', 'source-digest-mismatch', `/sources/${i}`, `${src.relative_path} differs from receipt`);
      }
    });
    d.auditSources.forEach((src, i) => {
      const found = entries.find((e) => e.role === 'lean-module' && e.module === src.module);
      if (!found) add('block', 'module-not-retained', `/audit/sources/${i}`, `${src.module} is not retained`);
      else if (found.sha256 !== src.sourceSha256 || hashed.get(found.path)?.sha256 !== src.sourceSha256) {
        add('block', 'module-digest-mismatch', `/audit/sources/${i}`, `${src.module} differs from receipt`);
      }
    });
  } else {
    add('block', 'receipt-not-decoded', '', 'receipt could not be decoded; retained bytes cannot be linked');
  }

  const all = [...assessment.findings, ...findings];
  const ownBlocks = findings.filter((f) => f.severity !== 'note');
  if (d && ownBlocks.length === 0) {
    add('note', 'retained-artifacts-consistent', '', 'Retained bytes match the inventory and receipt. Still not verified by FVA.');
  }
  const decision = all.some((f) => f.severity === 'reject') ? 'reject' : 'hold';
  return JSON.parse(JSON.stringify({
    kind: RETAINED_AUDIT_KIND,
    operation: 'inspect',
    inventoryAuthority: 'unverified-host-inventory',
    receipt: assessment,
    files,
    findings,
    blockers: [...new Set(all.filter((f) => f.severity === 'block' || f.severity === 'reject').map((f) => f.code))],
    nativeInspector: { performed: false, argv: null },
    linuxVerification: LINUX_VERIFICATION,
    admissible: false,
    approvalPath: null,
    decision,
  }));
}

// The decision is hold for every tree that is not rejected, matching or not. This is
// true only when the audit itself found nothing beyond the consistency note.
export const isRetainedConsistent = (audit) => audit?.decision === 'hold' && audit.findings?.length === 1
  && audit.findings[0].code === 'retained-artifacts-consistent';

async function checkCapture(absPath, d, add) {
  const read = await readBoundedFile(absPath, CAPTURE_PARSE_LIMIT);
  if (!read.ok) { add('block', 'capture-unreadable', '', read.message); return; }
  let capture;
  try {
    capture = parseStrictJson(decodeUtf8Strict(read.bytes));
  } catch (error) {
    add('block', 'capture-malformed', '', error.message);
    return;
  }
  const policy = REVIEWED_POLICY[SCALAR_FIXTURE.pin];
  if (capture?.schema_version !== policy.captureSchemaVersion) {
    add('block', 'capture-schema-unsupported', '/schema_version', `capture schema ${safeText(capture?.schema_version)}`);
  }
  const profile = capture?.program?.mir_profile_version;
  if (profile === undefined) add('block', 'capture-mir-profile-implicit', '/program/mir_profile_version', 'profile must be explicit');
  else if (profile !== policy.mirProfileVersion) add('block', 'capture-mir-profile', '/program/mir_profile_version', `profile ${safeText(profile)}`);
  if (profile !== undefined && d.capture.mirProfileVersion !== null && profile !== d.capture.mirProfileVersion) {
    add('block', 'capture-receipt-profile-mismatch', '/program/mir_profile_version', 'capture and receipt disagree');
  }
}
