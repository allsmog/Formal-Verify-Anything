// FVA-018/019/020 non-executing preflight for the native scalar worker.
//
// Reads and hashes local files and probes the current host. Never creates a process,
// never opens a socket and never writes. Safe to run on macOS, where it reports the
// host as not admitted and still validates any configuration it is given.

import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, statfs } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  LIMITS, decodeUtf8Strict, parseStrictJson, sha256Hex,
} from '../../formal/src/providers/anneal/json.mjs';
import { SCALAR_BUDGET, planScalarPilot } from '../../formal/src/providers/anneal/plan.mjs';
import { SCALAR_FIXTURE } from '../../formal/src/providers/anneal/schema.mjs';
import { ADMIN_UID, checkOwnership, validateWorkerConfig } from './native-config.mjs';
import { REQUIRED_EXECUTABLES } from '../anneal/pins.mjs';

export const PREFLIGHT_KIND = 'fva.anneal.native-preflight/1';
export const INPUT_NAMES = Object.freeze(Object.keys(SCALAR_FIXTURE.inputs));
const EXECUTABLE_CAP = 2 * 1024 ** 3;
const INPUT_CAP = 1024 * 1024;
const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const MIN_GLIBC = [2, 17];

// Facts about the running host, read from the runtime. Nothing is spawned.
export function probeHost({ proc = process, osApi = os } = {}) {
  let glibc = null;
  try {
    glibc = proc.report?.getReport?.()?.header?.glibcVersionRuntime ?? null;
  } catch { glibc = null; }
  const parallelism = typeof osApi.availableParallelism === 'function' ? osApi.availableParallelism() : osApi.cpus().length;
  return {
    platform: proc.platform,
    arch: proc.arch,
    glibc: typeof glibc === 'string' ? glibc : null,
    uid: typeof proc.getuid === 'function' ? proc.getuid() : null,
    totalMemBytes: osApi.totalmem(),
    cores: parallelism,
  };
}

// Admitted profile: x86_64 glibc Linux, unprivileged process.
export function evaluateHost(facts) {
  const problems = [];
  if (facts?.platform !== 'linux') problems.push({ code: 'wrong-host', field: 'platform', detail: String(facts?.platform) });
  if (facts?.arch !== 'x64') problems.push({ code: 'wrong-host', field: 'arch', detail: String(facts?.arch) });
  const m = typeof facts?.glibc === 'string' ? /^(\d+)\.(\d+)/.exec(facts.glibc) : null;
  if (!m) problems.push({ code: 'wrong-host', field: 'libc', detail: 'glibc runtime not detected' });
  else if (Number(m[1]) < MIN_GLIBC[0] || (Number(m[1]) === MIN_GLIBC[0] && Number(m[2]) < MIN_GLIBC[1])) {
    problems.push({ code: 'wrong-host', field: 'libc', detail: `glibc ${facts.glibc}` });
  }
  if (!Number.isSafeInteger(facts?.uid)) problems.push({ code: 'uid-unknown', field: 'uid' });
  else if (facts.uid === 0) problems.push({ code: 'running-as-root', field: 'uid' });
  return problems;
}

export function evaluateResources(facts, budget, scratchFreeBytes) {
  const problems = [];
  const b = budget ?? {};
  if (!Number.isSafeInteger(b.memoryBytes) || !(facts?.totalMemBytes >= b.memoryBytes)) problems.push({ code: 'insufficient-memory', field: 'budget.memoryBytes' });
  if (!Number.isSafeInteger(b.cores) || !(facts?.cores >= b.cores)) problems.push({ code: 'insufficient-cores', field: 'budget.cores' });
  if (!Number.isSafeInteger(b.scratchBytes) || !(scratchFreeBytes >= b.scratchBytes)) problems.push({ code: 'insufficient-scratch', field: 'budget.scratchBytes' });
  for (const key of ['wallSeconds', 'memoryBytes', 'cores', 'scratchBytes', 'processes']) {
    if (Number.isSafeInteger(b[key]) && b[key] > SCALAR_BUDGET[key]) problems.push({ code: 'over-ceiling', field: `budget.${key}` });
  }
  return problems;
}

// Hash a file through one descriptor opened without following links, so ownership,
// type and content all come from the same object.
export async function hashLocalFile(filePath, cap) {
  let fh;
  try {
    fh = await open(filePath, OPEN_FLAGS);
  } catch (error) {
    return { ok: false, code: error?.code === 'ELOOP' ? 'symlink-refused' : 'missing' };
  }
  try {
    const stat = await fh.stat();
    if (!stat.isFile()) return { ok: false, code: 'not-a-regular-file', stat };
    if (stat.size > cap) return { ok: false, code: 'oversize', stat };
    const hash = createHash('sha256');
    const chunks = [];
    const buf = Buffer.alloc(1024 * 1024);
    let total = 0;
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, total);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > cap) return { ok: false, code: 'oversize', stat };
      hash.update(buf.subarray(0, bytesRead));
      if (cap <= LIMITS.receiptBytes) chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
    }
    return { ok: true, sha256: hash.digest('hex'), bytes: total, stat, content: cap <= LIMITS.receiptBytes ? Buffer.concat(chunks) : null };
  } finally {
    await fh.close();
  }
}

function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  }
  return value;
}

async function lstatOrNull(p) {
  try { return await lstat(p); } catch { return null; }
}

// Anyone who can rename an entry in a directory above a trusted path can replace that
// path. Each ancestor must be a real directory owned by a trusted user and writable by
// that user alone. A sticky directory such as /tmp is accepted, because other users
// cannot rename an entry they do not own there.
export async function checkAncestors(target, trustedUids) {
  const problems = new Set();
  for (let dir = path.dirname(target); ; dir = path.dirname(dir)) {
    const st = await lstatOrNull(dir);
    if (!st) problems.add('ancestor-missing');
    else if (st.isSymbolicLink()) problems.add('ancestor-symlink');
    else {
      if (st.uid !== 0 && !trustedUids.includes(st.uid)) problems.add('ancestor-not-admin-owned');
      if ((st.mode & 0o022) !== 0 && (st.mode & 0o1000) === 0) problems.add('ancestor-writable');
    }
    if (dir === path.dirname(dir)) return [...problems];
  }
}

// Hash the fixed scalar inputs under one admin-owned root. Returned inventory feeds the plan.
export async function hashInputs(root, { adminUid = ADMIN_UID } = {}) {
  const problems = [];
  const inputs = [];
  const dir = await lstatOrNull(root);
  for (const c of dir ? checkOwnership(dir, 'admin-dir', { adminUid }) : ['missing']) problems.push({ code: `input-root-${c}`, field: root });
  if (!dir) return { problems, inputs };
  for (const c of await checkAncestors(root, [adminUid])) problems.push({ code: `input-root-${c}`, field: root });
  for (const name of INPUT_NAMES) {
    const h = await hashLocalFile(`${root}/${name}`, INPUT_CAP);
    if (!h.ok) { problems.push({ code: `input-${h.code}`, field: name }); continue; }
    for (const c of checkOwnership(h.stat, 'admin-file', { adminUid })) problems.push({ code: `input-${c}`, field: name });
    inputs.push({ name, sha256: h.sha256, root: '/input' });
  }
  return { problems, inputs };
}

export const inputsDigest = (inputs) => sha256Hex(Buffer.from(JSON.stringify(
  [...inputs].sort((a, b) => (a.name < b.name ? -1 : 1)).map((x) => [x.name, x.sha256]),
)));

export async function readAdminConfig(configPath, { adminUid = ADMIN_UID } = {}) {
  const h = await hashLocalFile(configPath, LIMITS.receiptBytes);
  if (!h.ok) return { ok: false, problems: [{ code: `config-${h.code}`, field: 'config' }] };
  const problems = checkOwnership(h.stat, 'admin-file', { adminUid }).map((c) => ({ code: `config-${c}`, field: 'config' }));
  for (const c of await checkAncestors(configPath, [adminUid])) problems.push({ code: `config-${c}`, field: 'config' });
  let config = null;
  try {
    config = parseStrictJson(decodeUtf8Strict(h.content));
  } catch (error) {
    problems.push({ code: 'config-malformed', field: 'config', detail: error.message });
  }
  return { ok: problems.length === 0, problems, config, sha256: h.sha256 };
}

// Executables and launcher: admin-owned regular files, reached only through admin-owned
// directories, whose bytes match the lock.
export async function checkExecutables(config, { adminUid = ADMIN_UID } = {}) {
  const problems = [];
  const targets = [...REQUIRED_EXECUTABLES.map((name) => [name, config.executables[name].path]), [config.launcher.name, config.launcher.path]];
  for (const [name, p] of targets) {
    const h = await hashLocalFile(p, EXECUTABLE_CAP);
    if (!h.ok) { problems.push({ code: `executable-${h.code}`, field: name }); continue; }
    for (const c of checkOwnership(h.stat, 'admin-file', { adminUid })) problems.push({ code: `executable-${c}`, field: name });
    for (const c of await checkAncestors(p, [adminUid])) problems.push({ code: `executable-${c}`, field: name });
    if ((h.stat.mode & 0o111) === 0) problems.push({ code: 'executable-not-executable', field: name });
    if (h.sha256 !== config.lock.executables[name]) problems.push({ code: 'executable-digest-mismatch', field: name });
  }
  return problems;
}

// Full preflight. Returns a report; `ready` is true only when every precondition holds.
// options.adminUid exists for offline tests with temporary fixtures; run.mjs never sets it.
export async function collectPreflight({ configPath, variant = false, host, adminUid = ADMIN_UID, statfsImpl = statfs } = {}) {
  const facts = host ?? probeHost();
  const problems = [...evaluateHost(facts)];
  const report = {
    kind: PREFLIGHT_KIND,
    executes: false,
    variant,
    host: { platform: facts.platform, arch: facts.arch, glibc: facts.glibc },
    configSha256: null,
    workerId: null,
    inputsSha256: null,
    plan: null,
    problems,
    ready: false,
    qualification: 'none',
  };
  if (typeof configPath !== 'string') {
    problems.push({ code: 'config-missing', field: 'config' });
    return report;
  }
  const read = await readAdminConfig(configPath, { adminUid });
  problems.push(...read.problems);
  report.configSha256 = read.sha256 ?? null;
  if (!read.config) return report;
  const config = read.config;
  const valid = validateWorkerConfig(config);
  problems.push(...valid.problems);
  if (!valid.ok) return report;
  report.workerId = config.workerId;

  problems.push(...await checkExecutables(config, { adminUid }));

  const root = variant ? config.inputRoots.variant : config.inputRoots.base;
  const hashed = await hashInputs(root, { adminUid });
  problems.push(...hashed.problems);
  const plan = planScalarPilot({ inputs: hashed.inputs, variant });
  report.plan = { status: plan.status, reasons: plan.reasons, subject: plan.subject };
  for (const r of plan.reasons) problems.push({ code: `plan-${r.code}`, field: 'inputs', detail: r.message });
  if (hashed.inputs.length === INPUT_NAMES.length) report.inputsSha256 = inputsDigest(hashed.inputs);

  const out = await lstatOrNull(config.outRoot);
  for (const c of out ? checkOwnership(out, 'owner-private-dir', { ownerUid: facts.uid }) : ['missing']) problems.push({ code: `out-root-${c}`, field: 'outRoot' });
  if (out) for (const c of await checkAncestors(config.outRoot, [adminUid, facts.uid])) problems.push({ code: `out-root-${c}`, field: 'outRoot' });
  let free = 0;
  if (out) {
    try {
      const s = await statfsImpl(config.outRoot);
      free = Number(s.bavail) * Number(s.bsize);
    } catch { free = 0; }
  }
  problems.push(...evaluateResources(facts, config.budget, free));
  report.ready = problems.length === 0;
  report.config = deepFreeze(config);
  if (report.ready) ISSUED.add(deepFreeze(report));
  return report;
}

// Reports produced by collectPreflight in this process. Execution accepts nothing else,
// so a hand-built object with ready: true cannot authorize a run.
const ISSUED = new WeakSet();
export const isIssuedPreflight = (report) => ISSUED.has(report);
