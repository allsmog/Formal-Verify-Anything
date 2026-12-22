// Reviewer approvals live in a local trust store outside every reviewed path.
// Candidate files, bundles and imported records never carry authority. An
// approval binds repository, property, entry, contract digest, policy and scope.

import { lstat, mkdir, readdir, open } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { canonicalBytes, parseStrictJson } from './canonical.mjs';
import { EXIT, ReviewError, inputError } from './errors.mjs';
import { decodeObject } from './schema.mjs';
import { readRegularFile } from './scope.mjs';


const MAX_RECORD = 64 * 1024;
// Approval and revocation IDs become file names in the trust store.
const FILE_ID = /^[A-Za-z0-9][A-Za-z0-9._:@+-]{0,199}$/;

export function defaultTrustDir(env = process.env) {
  if (env.FVA_TRUST_DIR) return path.resolve(env.FVA_TRUST_DIR);
  const base = env.XDG_DATA_HOME ? path.resolve(env.XDG_DATA_HOME) : path.join(os.homedir(), '.local', 'share');
  return path.join(base, 'fva', 'trust');
}

export function physicalPath(input) {
  const absolute = path.resolve(input);
  try { return realpathSync(absolute); }
  catch (error) {
    if (error.code !== 'ENOENT' || absolute === path.dirname(absolute)) throw error;
    return path.join(physicalPath(path.dirname(absolute)), path.basename(absolute));
  }
}

async function checkDirectory(dir) {
  const entry = await lstat(dir).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (entry && !entry.isDirectory()) throw inputError('INVALID_TRUST_STORE', 'Expected a local directory without links');
  return Boolean(entry);
}

const inside = (child, parent) => child === parent || child.startsWith(parent + path.sep);

/** Refuse a trust store that overlaps any reviewed path. */
export function assertTrustOutside(trustDir, reviewedPaths) {
  const trust = physicalPath(trustDir);
  for (const reviewed of reviewedPaths.filter(Boolean).map(physicalPath)) {
    if (inside(trust, reviewed) || inside(reviewed, trust)) {
      throw inputError('TRUST_IN_CHECKOUT', 'The trust store must be outside the reviewed checkout and bundles', { path: 'trust-dir' });
    }
  }
}

/** Load approvals and revocation IDs. A missing store means no approvals. */
export async function loadTrust(trustDir) {
  const approvals = [], revoked = new Set(), problems = [];
  const approvalsDir = path.join(trustDir, 'approvals');
  const revokedDir = path.join(trustDir, 'revoked');
  await checkDirectory(trustDir);
  const list = async (dir) => (await checkDirectory(dir)) ? readdir(dir, { withFileTypes: true }) : [];
  for (const entry of await list(approvalsDir)) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) { problems.push({ path: entry.name.slice(0, 120), code: 'UNEXPECTED_TRUST_ENTRY' }); continue; }
    try {
      const { bytes } = await readRegularFile(path.join(approvalsDir, entry.name), MAX_RECORD, `approvals/${entry.name}`);
      approvals.push(decodeObject(parseStrictJson(bytes, { path: entry.name }), 'fva.review.approval/1', entry.name));
    } catch (error) { problems.push({ path: entry.name.slice(0, 120), code: error.code ?? 'UNREADABLE' }); }
  }
  for (const entry of await list(revokedDir)) {
    if (!entry.isFile()) throw inputError('INVALID_TRUST_STORE', 'Invalid revocation marker');
    revoked.add(entry.name);
  }
  // A case-insensitive disk can hold the marker under another spelling. Honor it.
  const folded = new Set([...revoked].map(name => name.toLowerCase()));
  for (const { revocationId } of approvals) if (folded.has(revocationId.toLowerCase())) revoked.add(revocationId);
  return { approvals, revoked, problems };
}

/**
 * Pure resolution of the approval state for one claim.
 * @returns {{status: 'approved'|'pending'|'revoked', reasons: string[], approval: object|null}}
 */
export function resolveApproval(trust, { repository, propertyId, entry, contractSha256, policySha256, scope, now }) {
  const reasons = [];
  if (!trust) return { status: 'pending', reasons: ['REVIEW_PENDING'], approval: null };
  const time = now instanceof Date ? now.getTime() : NaN;
  const candidates = trust.approvals.filter(item => item.repository === repository && item.propertyId === propertyId &&
    (item.entry === entry || item.entry === 'any') && item.contractSha256 === contractSha256 && item.policySha256 === policySha256 &&
    item.scope === scope);
  if (!candidates.length) return { status: 'pending', reasons: ['REVIEW_PENDING'], approval: null };
  let sawRevoked = false;
  for (const approval of candidates) {
    if (trust.revoked.has(approval.revocationId)) { sawRevoked = true; continue; }
    if (!Number.isFinite(time)) { reasons.push('CLOCK_UNAVAILABLE'); continue; }
    const issued = Date.parse(approval.issuedAt);
    if (!Number.isFinite(issued) || issued > time) { reasons.push('APPROVAL_NOT_YET_VALID'); continue; }
    if (approval.expiresAt !== null) {
      const expires = Date.parse(approval.expiresAt);
      if (!Number.isFinite(expires) || expires <= time) { reasons.push('APPROVAL_EXPIRED'); continue; }
    }
    return { status: 'approved', reasons: approval.selfReview ? ['SELF_REVIEW'] : [], approval };
  }
  if (sawRevoked && !reasons.length) return { status: 'revoked', reasons: ['APPROVAL_REVOKED'], approval: null };
  return { status: 'pending', reasons: reasons.length ? [...new Set(reasons)] : ['REVIEW_PENDING'], approval: null };
}

/** Record a human approval. The caller must already have confirmed the exact contract digest. */
export async function recordApproval(trustDir, fields) {
  const approval = decodeObject({ ...fields, version: 'fva.review.approval/1', approvalId: fields.approvalId ?? randomUUID(),
    revocationId: fields.revocationId ?? randomUUID() }, 'fva.review.approval/1', '$.approval');
  for (const field of ['approvalId', 'revocationId'])
    if (!FILE_ID.test(approval[field])) throw inputError('INVALID_ARGUMENT', `Invalid ${field}`, { path: field });
  const dir = path.join(trustDir, 'approvals');
  await checkDirectory(trustDir);
  await checkDirectory(dir);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const handle = await open(path.join(dir, `${approval.approvalId}.json`), 'wx', 0o600);
  try { await handle.writeFile(canonicalBytes(approval)); await handle.sync(); } finally { await handle.close(); }
  return approval;
}

/** Revoke one existing approval. Succeeds only when a fresh load treats that approval as revoked. */
export async function recordRevocation(trustDir, revocationId) {
  if (!FILE_ID.test(revocationId)) throw inputError('INVALID_ARGUMENT', 'Invalid revocation ID', { path: 'revocation-id' });
  const { approvals } = await loadTrust(trustDir);
  if (!approvals.some(item => item.revocationId === revocationId)) {
    throw inputError('UNKNOWN_REVOCATION', approvals.some(item => item.approvalId === revocationId)
      ? 'This is an approval ID. Use the revocation ID from the same approval; nothing was revoked'
      : 'No readable approval has this exact revocation ID; nothing was revoked', { path: 'revocation-id' });
  }
  const dir = path.join(trustDir, 'revoked');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const handle = await open(path.join(dir, revocationId), 'wx', 0o600).catch(async error => {
    if (error.code === 'EEXIST' && (await lstat(path.join(dir, revocationId))).isFile()) return null;
    throw error;
  });
  if (handle) try { await handle.writeFile(''); await handle.sync(); } finally { await handle.close(); }
  if (!(await loadTrust(trustDir)).revoked.has(revocationId))
    throw new ReviewError('REVOCATION_FAILED', 'The revocation was not recorded; the approval may still be active', { path: 'revocation-id', exit: EXIT.INTERNAL });
  return { revocationId };
}
