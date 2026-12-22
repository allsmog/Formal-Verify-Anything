#!/usr/bin/env node
// Read-only postflight check of a completed local native Anneal worker directory.
//
//   node formal/scripts/anneal-postflight.mjs --run-dir <dir> [--run-id <id>]
//       [--inventory <file>] [--max-age-seconds <n>]
//
// Recomputes the record, artifact and log hashes written by workers/anneal-linux/run.mjs
// and rejects stale, ambiguous, altered and mismatched records. It never creates a
// process, never writes, never elevates trust and never claims native success or proof:
// matching hashes only show the directory is self-consistent with its own record.

import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import path from 'node:path';
import {
  LIMITS, SHA256_RE, checkRelativePath, decodeUtf8Strict, isPlaceholderDigest, parseStrictJson, safeText,
} from '../src/providers/anneal/json.mjs';
import { auditRetained } from '../src/providers/anneal/inspect.mjs';
import { NON_PASS } from '../../workers/supervisor/controls.mjs';
import { evaluateHost } from '../../workers/anneal-linux/native-preflight.mjs';
import { FINDINGS, LOCK_NAME, RUN_KIND } from '../../workers/anneal-linux/record.mjs';
import { isMain } from '../src/main.mjs';

export const POSTFLIGHT_KIND = 'fva.anneal.postflight/1';
export const POSTFLIGHT_LIMITS = Object.freeze({
  recordBytes: LIMITS.receiptBytes,
  fileBytes: LIMITS.objectBytes,
  totalBytes: LIMITS.totalBytes,
  files: LIMITS.objects,
  depth: 16,
  mtimeSlackMs: 2000,
});
const RUN_ID = /^[a-z0-9][a-z0-9-]{7,63}$/;
const SAFE_NAME = /^[A-Za-z0-9._+@=-]{1,255}$/;
const STAGES = Object.freeze(['verify', 'inspect']);
const FORWARD = Object.freeze(['planned', 'authorized', 'running', 'collected', 'checked', 'recorded']);
const RECORD_KEYS = Object.freeze([
  'kind', 'status', 'runId', 'workerId', 'variant', 'configSha256', 'inputsSha256', 'inputsUnchanged', 'host',
  'journal', 'stages', 'receipt', 'artifacts', 'artifactProblems', 'artifactsSha256', 'diagnosis', 'outcome',
  'qualification', 'promotable',
]);
const STAGE_KEYS = Object.freeze([
  'stage', 'exitCode', 'signal', 'stopped', 'spawnError', 'wallMs', 'stdoutSha256', 'stderrSha256',
  'stdoutBytes', 'stderrBytes', 'stderrTail', 'nativeInspect',
]);
const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const EXIT = Object.freeze({ consistent: 0, held: 1, rejected: 2, usage: 64 });
const LIMITATIONS = Object.freeze([
  'Hashes are recomputed against the record in the same directory. Anyone able to rewrite the directory can rewrite the record; the record is not signed.',
  'The host record is self-reported by preflight. It is checked against the admitted profile, not attested.',
  'Staleness uses file modification times, which the file owner can set.',
  'Native exit codes and receipt contents are reported facts, not FVA results. Nothing here qualifies or promotes a run.',
]);

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isDigest = (v) => typeof v === 'string' && SHA256_RE.test(v) && !isPlaceholderDigest(v);
const isStrings = (v) => Array.isArray(v) && v.every((x) => typeof x === 'string');
const hasKeys = (v, keys) => isObj(v) && Object.keys(v).sort().join(',') === [...keys].sort().join(',');
const digestOf = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function readFileSafe(absPath, cap, { keep = false } = {}) {
  let fh;
  try { fh = await open(absPath, OPEN_FLAGS); } catch (error) {
    return { ok: false, code: error?.code === 'ELOOP' ? 'symlink-refused' : error?.code === 'ENOENT' ? 'missing' : 'unreadable' };
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) return { ok: false, code: 'special-file' };
    if (st.size > cap) return { ok: false, code: 'oversize' };
    const hash = createHash('sha256');
    const chunks = [];
    const buf = Buffer.alloc(Math.min(1024 * 1024, Math.max(1, st.size)));
    let total = 0;
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, total);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > cap) return { ok: false, code: 'oversize' };
      hash.update(buf.subarray(0, bytesRead));
      if (keep) chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
    }
    return { ok: true, sha256: hash.digest('hex'), bytes: total, mtimeMs: st.mtimeMs, data: keep ? Buffer.concat(chunks) : null };
  } finally {
    await fh.close();
  }
}

async function realDir(absPath) {
  try { const st = await lstat(absPath); return st.isDirectory() && !st.isSymbolicLink(); } catch { return false; }
}

// Walk a directory without following links. Every name must be a safe filename.
async function walk(root, add, budget) {
  const files = new Map();
  async function visit(abs, rel, depth) {
    if (depth > POSTFLIGHT_LIMITS.depth) { add('reject', 'tree-too-deep', rel); return; }
    let entries;
    try { entries = await readdir(abs, { withFileTypes: true }); } catch { add('reject', 'unreadable-directory', rel); return; }
    entries.sort((x, y) => (x.name < y.name ? -1 : 1));
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      budget.count += 1;
      if (budget.count > POSTFLIGHT_LIMITS.files) { add('reject', 'too-many-files', ''); return; }
      if (!SAFE_NAME.test(e.name) || checkRelativePath(r)) { add('reject', 'unsafe-filename', r); continue; }
      if (e.isSymbolicLink()) add('reject', 'symlink-refused', r);
      else if (e.isDirectory()) await visit(path.join(abs, e.name), r, depth + 1);
      else if (!e.isFile()) add('reject', 'special-file', r);
      else {
        const h = await readFileSafe(path.join(abs, e.name), POSTFLIGHT_LIMITS.fileBytes);
        if (!h.ok) { add('reject', h.code, r); continue; }
        budget.bytes += h.bytes;
        if (budget.bytes > POSTFLIGHT_LIMITS.totalBytes) { add('reject', 'oversize', ''); return; }
        files.set(r, h);
      }
    }
  }
  await visit(root, '', 0);
  return files;
}

function checkJournal(record, add) {
  const j = record.journal;
  if (!Array.isArray(j) || j.length < 2 || j.length > FORWARD.length) { add('reject', 'journal-malformed', '/journal'); return; }
  let forwardOk = true;
  j.forEach((e, i) => {
    if (!isObj(e) || e.seq !== i || e.runId !== record.runId) { add('reject', 'journal-malformed', `/journal/${i}`); forwardOk = false; return; }
    if (i > 0 && e.actor !== 'supervisor') add('reject', 'journal-actor', `/journal/${i}`);
    const last = i === j.length - 1;
    if (e.state !== FORWARD[i] && !(last && NON_PASS.includes(e.state))) { add('reject', 'journal-transition', `/journal/${i}`); forwardOk = false; }
  });
  if (!forwardOk) return;
  if (j[j.length - 1].state !== record.status) add('reject', 'journal-status-mismatch', '/status');
  const auth = j.find((e) => e.state === 'authorized');
  if (auth && auth.inputsSha256 !== record.inputsSha256) add('reject', 'journal-inputs-mismatch', '/journal');
}

function checkHost(host, add) {
  const keys = isObj(host) ? Object.keys(host).sort().join(',') : '';
  if (keys !== 'arch,glibc,platform') { add('reject', 'host-record-malformed', '/host'); return; }
  // uid is not recorded; only the platform facts are rechecked against the admitted profile.
  for (const p of evaluateHost({ ...host, uid: 1 })) add('reject', 'host-not-admitted', `/host/${p.field}`);
}

function checkStages(record, add) {
  const stages = record.stages;
  if (!Array.isArray(stages) || stages.length > STAGES.length) { add('reject', 'stages-malformed', '/stages'); return []; }
  const ok = [];
  stages.forEach((s, i) => {
    const at = `/stages/${i}`;
    if (!isObj(s) || s.stage !== STAGES[i] || Object.keys(s).some((k) => !STAGE_KEYS.includes(k))) { add('reject', 'stages-malformed', at); return; }
    for (const k of ['stdout', 'stderr']) {
      if (!SHA256_RE.test(s[`${k}Sha256`] ?? '')) { add('reject', 'stages-malformed', `${at}/${k}Sha256`); return; }
      if (!Number.isSafeInteger(s[`${k}Bytes`]) || s[`${k}Bytes`] < 0) { add('reject', 'stages-malformed', `${at}/${k}Bytes`); return; }
    }
    if (s.nativeInspect !== undefined && !(hasKeys(s.nativeInspect, ['parsed']) && typeof s.nativeInspect.parsed === 'boolean')) {
      add('reject', 'stages-malformed', `${at}/nativeInspect`);
    }
    if (s.exitCode !== null && (!Number.isSafeInteger(s.exitCode) || s.exitCode < 0 || s.exitCode > 255)) {
      add('reject', 'invalid-stage-exit', at);
    }
    if (record.status === 'recorded' && (s.exitCode === null || s.signal !== null || s.spawnError !== null || s.stopped !== null)) {
      add('reject', 'recorded-stage-interrupted', at);
    }
    if (s.exitCode !== 0) add('block', 'stage-did-not-pass', at);
    ok.push(s);
  });
  if (record.status === 'recorded' && (ok.length !== STAGES.length || record.inputsUnchanged !== true)) {
    add('reject', 'recorded-status-inconsistent', '/status');
  }
  return ok;
}

// The nested summaries are closed too, so no field of the record can carry a result the
// worker never writes. A missing field is malformed.
function checkConclusions(record, stages, add) {
  const d = record.diagnosis;
  if (!hasKeys(d, ['finding', 'receiptStatus', 'notes', 'wording', 'promotable']) || !isStrings(d.notes)
    || (d.receiptStatus !== null && typeof d.receiptStatus !== 'string')) {
    add('reject', 'diagnosis-malformed', '/diagnosis');
  } else {
    const completed = d.finding === 'native-run-completed';
    if (d.promotable !== false) add('reject', 'record-trust-elevated', '/diagnosis/promotable');
    if (!FINDINGS[record.variant === true ? 'variant' : 'base'].includes(d.finding)) add('reject', 'diagnosis-malformed', '/diagnosis/finding');
    if (d.wording !== (completed ? 'inspection completed' : 'external claim not established')) add('reject', 'record-trust-elevated', '/diagnosis/wording');
    if (completed && (record.status !== 'recorded' || stages.length !== STAGES.length || stages.some((s) => s.exitCode !== 0)
      || d.receiptStatus !== 'selected_unit_verified' || record.receipt?.decision !== 'hold')) {
      add('reject', 'diagnosis-inconsistent', '/diagnosis/finding');
    }
    if (!completed) add('block', 'native-run-not-completed', '/diagnosis/finding');
  }
  // This worker has no signed supervisor manifest, so it can only write an incomplete outcome.
  const o = record.outcome;
  if (record.variant === true) {
    if (o !== null) add('reject', 'outcome-malformed', '/outcome');
  } else if (!hasKeys(o, ['outcome', 'reasons', 'promotable']) || !isStrings(o.reasons) || !o.reasons.length) {
    add('reject', 'outcome-malformed', '/outcome');
  } else if (o.outcome !== 'incomplete' || o.promotable !== false) add('reject', 'record-trust-elevated', '/outcome');
}

function checkArtifactsList(record, add) {
  const list = record.artifacts;
  if (!Array.isArray(list) || list.length > POSTFLIGHT_LIMITS.files) { add('reject', 'artifacts-malformed', '/artifacts'); return null; }
  const seen = new Set();
  for (const [i, a] of list.entries()) {
    const at = `/artifacts/${i}`;
    if (!isObj(a) || Object.keys(a).sort().join(',') !== 'bytes,path,sha256') { add('reject', 'artifacts-malformed', at); return null; }
    if (typeof a.path !== 'string' || checkRelativePath(a.path) || !a.path.split('/').every((s) => SAFE_NAME.test(s))) { add('reject', 'unsafe-filename', at); return null; }
    if (!SHA256_RE.test(a.sha256) || !Number.isSafeInteger(a.bytes) || a.bytes < 0) { add('reject', 'artifacts-malformed', at); return null; }
    if (seen.has(a.path)) { add('reject', 'ambiguous-artifact', at); return null; }
    seen.add(a.path);
  }
  const listed = digestOf(Buffer.from(JSON.stringify(list.map((f) => [f.path, f.sha256, f.bytes]))));
  if (listed !== record.artifactsSha256) add('reject', 'artifacts-digest-mismatch', '/artifactsSha256');
  if (!Array.isArray(record.artifactProblems)) add('reject', 'artifacts-malformed', '/artifactProblems');
  else if (record.artifactProblems.length) add('block', 'artifact-problems-recorded', '/artifactProblems');
  return new Map(list.map((a) => [a.path, a]));
}

export async function postflight({ runDir, expectedRunId = null, expectedDigest = null, inventory = null, maxAgeMs = null, now = Date.now() } = {}) {
  const findings = [];
  const add = (severity, code, at = '') => findings.push({ severity, code, path: safeText(at, 256) });
  const report = (extra = {}) => {
    const decision = findings.some((f) => f.severity === 'reject') ? 'reject'
      : findings.some((f) => f.severity === 'block') ? 'hold' : 'consistent';
    return {
      kind: POSTFLIGHT_KIND,
      decision,
      findings,
      blockers: [...new Set(findings.map((f) => f.code))],
      retainedAudit: { performed: false },
      ...extra,
      limitations: [...LIMITATIONS, ...(extra.retainedAudit?.performed ? [] : ['Strict retained audit not performed: no host inventory was supplied.'])],
      commandsRun: false,
      nativeSuccessClaimed: false,
      proofClaimed: false,
      admissible: false,
      promotable: false,
      qualification: 'none',
    };
  };

  if (typeof runDir !== 'string' || !path.isAbsolute(runDir) || runDir.length > LIMITS.pathLength || runDir.includes('\0')) {
    add('reject', 'run-dir-invalid'); return report();
  }
  const runId = path.basename(runDir);
  if (!RUN_ID.test(runId)) { add('reject', 'run-id-invalid'); return report(); }
  if (expectedRunId !== null && expectedRunId !== runId) { add('reject', 'run-id-mismatch'); return report({ runId }); }
  if (!(await realDir(runDir))) { add('reject', 'run-dir-invalid'); return report({ runId }); }

  // A lock still naming this run means the worker did not finish cleanly.
  const lock = await readFileSafe(path.join(path.dirname(runDir), LOCK_NAME), 1024, { keep: true });
  if (lock.ok && lock.data.toString('utf8').trim() === runId) add('reject', 'stale-lock');
  else if (lock.ok || (lock.code !== 'missing')) add('block', 'foreign-lock-present');

  const rec = await readFileSafe(path.join(runDir, 'record.json'), POSTFLIGHT_LIMITS.recordBytes, { keep: true });
  if (!rec.ok) { add('reject', `record-${rec.code}`, 'record.json'); return report({ runId }); }
  if (expectedDigest !== null && (!isDigest(expectedDigest) || rec.sha256 !== expectedDigest)) {
    add('reject', 'record-pin-mismatch', 'record.json');
    return report({ runId });
  }
  let record;
  try { record = parseStrictJson(decodeUtf8Strict(rec.data)); } catch { add('reject', 'record-ambiguous', 'record.json'); return report({ runId }); }
  if (!isObj(record)) { add('reject', 'record-malformed', 'record.json'); return report({ runId }); }
  for (const k of Object.keys(record)) if (!RECORD_KEYS.includes(k)) add('reject', 'record-unexpected-field', `/${k}`);
  if (record.kind !== RUN_KIND) add('reject', 'record-kind', '/kind');
  if (record.runId !== runId) add('reject', 'record-run-id-mismatch', '/runId');
  if (record.status !== 'recorded' && !NON_PASS.includes(record.status)) add('reject', 'record-status', '/status');
  if (record.qualification !== 'none' || record.promotable !== false) add('reject', 'record-trust-elevated', '/qualification');
  if (typeof record.variant !== 'boolean') add('reject', 'record-malformed', '/variant');
  for (const k of ['configSha256', 'inputsSha256']) if (!isDigest(record[k])) add('reject', 'record-digest-invalid', `/${k}`);
  if (maxAgeMs !== null && now - rec.mtimeMs > maxAgeMs) add('reject', 'stale-record', 'record.json');
  if (rec.mtimeMs > now + POSTFLIGHT_LIMITS.mtimeSlackMs) add('reject', 'record-from-future', 'record.json');

  if (record.status !== 'recorded') add('block', 'worker-did-not-finish', '/status');
  if (record.status === 'recorded' && !record.receipt) add('block', 'receipt-absent', '/receipt');
  checkHost(record.host, add);
  checkJournal(record, add);
  const stages = checkStages(record, add);
  checkConclusions(record, stages, add);
  const listed = checkArtifactsList(record, add);

  for (const sub of ['out', 'logs']) if (!(await realDir(path.join(runDir, sub)))) add('reject', 'run-layout', sub);
  const budget = { count: 0, bytes: 0 };
  const tree = await walk(runDir, add, budget);
  if (tree.get('record.json')?.sha256 !== rec.sha256) add('reject', 'record-changed-during-inspection');
  const late = (f, at) => { if (f.mtimeMs > rec.mtimeMs + POSTFLIGHT_LIMITS.mtimeSlackMs) add('reject', 'modified-after-record', at); };

  // Logs: exactly one stdout and stderr per recorded stage, matching recorded hash and size.
  const expectedLogs = new Set();
  for (const s of stages) {
    for (const k of ['stdout', 'stderr']) {
      const rel = `logs/${s.stage}.${k}`;
      expectedLogs.add(rel);
      const f = tree.get(rel);
      if (!f) { add('reject', 'log-missing', rel); continue; }
      if (f.sha256 !== s[`${k}Sha256`] || f.bytes !== s[`${k}Bytes`]) add('reject', 'log-mismatch', rel);
      late(f, rel);
    }
  }
  // Artifacts: the out tree must equal the recorded list exactly.
  for (const [rel, f] of tree) {
    if (rel === 'record.json' || expectedLogs.has(rel)) continue;
    if (!rel.startsWith('out/')) { add('reject', 'unlisted-content', rel); continue; }
    const a = listed?.get(rel.slice(4));
    if (!a) { add('reject', 'unlisted-content', rel); continue; }
    if (a.sha256 !== f.sha256 || a.bytes !== f.bytes) add('reject', 'artifact-mismatch', rel);
    late(f, rel);
  }
  if (listed) for (const p of listed.keys()) if (!tree.has(`out/${p}`)) add('reject', 'artifact-missing', `out/${p}`);

  // Receipt summary must name the retained receipt bytes, or be absent with no receipt.
  const receiptFile = tree.get('out/receipt.json');
  if (record.receipt === null) { if (receiptFile) add('reject', 'receipt-unrecorded', 'out/receipt.json'); }
  else if (!hasKeys(record.receipt, ['sha256', 'decision', 'blockers']) || !isDigest(record.receipt.sha256) || !isStrings(record.receipt.blockers)) add('reject', 'receipt-record-malformed', '/receipt');
  else if (!receiptFile || receiptFile.sha256 !== record.receipt.sha256) add('reject', 'receipt-mismatch', '/receipt/sha256');
  if (record.receipt && record.receipt.decision !== 'hold' && record.receipt.decision !== 'reject') {
    add('reject', 'record-trust-elevated', '/receipt/decision');
  }

  let retainedAudit = { performed: false };
  if (inventory !== null && receiptFile && !findings.some((f) => f.severity === 'reject')) {
    const audit = await auditRetained({ receiptPath: path.join(runDir, 'out', 'receipt.json'), artifactsRoot: path.join(runDir, 'out'), inventory });
    retainedAudit = { performed: true, decision: audit.decision, blockers: audit.blockers, admissible: false };
    if (audit.decision === 'reject') add('reject', 'retained-audit-rejected');
    else if (audit.blockers.length) add('block', 'retained-audit-held');
  } else if (inventory !== null) add('block', 'retained-audit-skipped');

  return report({
    runId,
    status: safeText(record.status, 64),
    checked: { recordSha256: rec.sha256, files: tree.size, bytes: budget.bytes, logs: expectedLogs.size, artifacts: listed?.size ?? 0 },
    retainedAudit,
  });
}

export function parseArgs(argv) {
  const opts = { runDir: null, runId: null, inventory: null, maxAgeMs: null };
  const flags = { '--record-sha256': 'recordDigest', '--run-dir': 'runDir', '--run-id': 'runId', '--inventory': 'inventory', '--max-age-seconds': 'maxAgeMs' };
  for (let i = 0; i < argv.length; i += 2) {
    const key = Object.hasOwn(flags, argv[i]) ? flags[argv[i]] : null;
    const v = argv[i + 1];
    if (!key) return { error: `unknown argument ${safeText(argv[i], 64)}` };
    if (opts[key] != null) return { error: `${argv[i]} given twice` };
    if (typeof v !== 'string' || v === '' || v.startsWith('--') || v.length > LIMITS.pathLength || v.includes('\0')) return { error: `${argv[i]} needs a value` };
    if (key === 'recordDigest') {
      if (!isDigest(v)) return { error: '--record-sha256 needs a lowercase SHA-256 digest' };
      opts.recordDigest = v;
    } else if (key === 'maxAgeMs') {
      if (!/^[1-9]\d{0,8}$/.test(v)) return { error: '--max-age-seconds must be a positive integer' };
      opts.maxAgeMs = Number(v) * 1000;
    } else opts[key] = key === 'runId' ? v : path.resolve(v);
  }
  if (!opts.runDir) return { error: '--run-dir is required' };
  return { opts };
}

export async function main(argv, { stdout = process.stdout, stderr = process.stderr } = {}) {
  const parsed = parseArgs(argv);
  if (parsed.error) { stderr.write(`usage error: ${parsed.error}\n`); return EXIT.usage; }
  const { opts } = parsed;
  const result = await postflight({ runDir: opts.runDir, expectedRunId: opts.runId, expectedDigest: opts.recordDigest, inventory: opts.inventory, maxAgeMs: opts.maxAgeMs });
  stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  return result.decision === 'reject' ? EXIT.rejected : result.decision === 'hold' ? EXIT.held : EXIT.consistent;
}

if (isMain(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
