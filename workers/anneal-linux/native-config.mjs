// FVA-018/019 administrator-provisioned configuration for the native scalar worker.
// Pure validators only. No file reads, no process creation, no network.
//
// The configuration is the local trust anchor for one worker host. It must be written
// by a local administrator (owned by uid 0, not writable by group or other) and it
// carries the approved provisioning lock, the absolute paths of the pinned executables,
// the sandbox launcher, read-only input roots, the output root, declared supervisor
// controls and the resource budget. Anything missing or extra fails closed.

import { SHA256_RE, isPlaceholderDigest } from '../../formal/src/providers/anneal/json.mjs';
import { ANNEAL_PINS } from '../../formal/src/providers/anneal/schema.mjs';
import { checkExecutionProfile } from '../supervisor/controls.mjs';
import { REQUIRED_EXECUTABLES, checkProvisioningLock } from '../anneal/pins.mjs';

export const CONFIG_KIND = 'fva.anneal.worker-config/1';
// Fixed system location. Execution never accepts a caller-supplied configuration path.
export const CONFIG_PATH = '/etc/fva/anneal-worker.json';
export const ADMIN_UID = 0;
export const LAUNCHER_TOKENS = Object.freeze({ input: '{input}', out: '{out}' });

const CONFIG_FIELDS = Object.freeze([
  'kind', 'workerId', 'lock', 'executables', 'launcher', 'inputRoots', 'outRoot', 'controls', 'budget',
]);
const LAUNCHER_FIELDS = Object.freeze(['name', 'path', 'args']);
const WORKER_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const LAUNCHER_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
// Launcher options that would re-enable networking or share host namespaces are refused
// even when an administrator wrote them. The list is defensive, not exhaustive; the
// sandbox probe recorded in the lock remains the primary evidence.
const NETWORK_OPTION = /((^|-)share-(net|ipc|pid)\b|^--net(work)?(=|$)|net=host)/i;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isSha = (v) => typeof v === 'string' && SHA256_RE.test(v) && !isPlaceholderDigest(v);

// Absolute, normalized, printable path with no parent segments or template braces.
export function checkAbsolutePath(p) {
  if (typeof p !== 'string' || !p.startsWith('/')) return 'path must be absolute';
  if (p.length > 1024) return 'path exceeds length limit';
  if (/[\u0000-\u001f\u007f{}<>\\]/.test(p)) return 'path has control, brace, angle or backslash characters';
  if (p !== '/' && p.endsWith('/')) return 'path has a trailing slash';
  for (const seg of p.split('/').slice(1)) {
    if (seg === '' || seg === '.' || seg === '..') return 'path has empty, dot or parent segment';
  }
  return null;
}

const within = (child, parent) => child === parent || child.startsWith(`${parent}/`);

export function validateWorkerConfig(config) {
  const problems = [];
  const p = (code, field, detail) => problems.push(detail ? { code, field, detail } : { code, field });
  if (!isObject(config)) { p('malformed-config', ''); return { ok: false, problems }; }
  if (config.kind !== CONFIG_KIND) p('wrong-kind', 'kind');
  for (const k of Object.keys(config)) if (!CONFIG_FIELDS.includes(k)) p('unknown-field', k);
  for (const k of CONFIG_FIELDS) if (!Object.hasOwn(config, k)) p('missing-field', k);
  if (typeof config.workerId !== 'string' || !WORKER_ID.test(config.workerId)) p('bad-worker-id', 'workerId');

  // Only the reviewed research pin. A later revision needs its own reviewed policy first.
  const lockCheck = checkProvisioningLock(config.lock);
  for (const problem of lockCheck.problems) p(`lock-${problem.code}`, `lock.${problem.field}`);
  if (config.lock?.revision !== ANNEAL_PINS.research.revision) p('unreviewed-revision', 'lock.revision');
  const lockedExes = isObject(config.lock?.executables) ? config.lock.executables : {};

  const exes = isObject(config.executables) ? config.executables : {};
  if (!isObject(config.executables)) p('missing-field', 'executables');
  for (const name of Object.keys(exes)) if (!REQUIRED_EXECUTABLES.includes(name)) p('unapproved-executable', `executables.${name}`);
  const profileExecutables = [];
  for (const name of REQUIRED_EXECUTABLES) {
    const entry = exes[name];
    const problem = checkAbsolutePath(entry?.path);
    if (problem) { p('executable-path', `executables.${name}`, problem); continue; }
    if (!isObject(entry) || Object.keys(entry).some((k) => k !== 'path')) p('unknown-field', `executables.${name}`);
    if (!isSha(lockedExes[name])) { p('executable-unlocked', `executables.${name}`); continue; }
    profileExecutables.push({ path: entry.path, sha256: lockedExes[name] });
  }

  const launcher = config.launcher;
  if (!isObject(launcher)) {
    p('missing-field', 'launcher');
  } else {
    for (const k of Object.keys(launcher)) if (!LAUNCHER_FIELDS.includes(k)) p('unknown-field', `launcher.${k}`);
    if (typeof launcher.name !== 'string' || !LAUNCHER_NAME.test(launcher.name) || REQUIRED_EXECUTABLES.includes(launcher.name)) p('bad-launcher-name', 'launcher.name');
    const problem = checkAbsolutePath(launcher.path);
    if (problem) p('launcher-path', 'launcher.path', problem);
    if (!isSha(lockedExes[launcher.name])) p('launcher-unlocked', 'launcher.name');
    else if (!problem) profileExecutables.push({ path: launcher.path, sha256: lockedExes[launcher.name] });
    if (!Array.isArray(launcher.args) || launcher.args.length === 0 || launcher.args.length > 256) {
      p('launcher-args', 'launcher.args', 'args must be a non-empty bounded array');
    } else {
      const counts = { input: 0, out: 0 };
      launcher.args.forEach((a, i) => {
        if (typeof a !== 'string' || a.length === 0 || a.length > 4096 || /[\u0000-\u001f\u007f]/.test(a)) { p('launcher-args', `launcher.args.${i}`, 'invalid argument'); return; }
        if (a === LAUNCHER_TOKENS.input) counts.input += 1;
        else if (a === LAUNCHER_TOKENS.out) counts.out += 1;
        else if (/[{}<>]/.test(a)) p('launcher-args', `launcher.args.${i}`, 'unresolved placeholder');
        if (NETWORK_OPTION.test(a)) p('launcher-network-option', `launcher.args.${i}`);
      });
      if (counts.input !== 1 || counts.out !== 1) p('launcher-args', 'launcher.args', 'need exactly one {input} and one {out} argument');
    }
  }

  const roots = isObject(config.inputRoots) ? config.inputRoots : {};
  if (!isObject(config.inputRoots) || Object.keys(roots).sort().join(',') !== 'base,variant') p('input-roots', 'inputRoots', 'need exactly base and variant');
  for (const k of ['base', 'variant']) {
    const problem = checkAbsolutePath(roots[k]);
    if (problem) p('input-root-path', `inputRoots.${k}`, problem);
  }
  if (typeof roots.base === 'string' && typeof roots.variant === 'string'
    && (within(roots.base, roots.variant) || within(roots.variant, roots.base))) p('input-roots-overlap', 'inputRoots');
  const outProblem = checkAbsolutePath(config.outRoot);
  if (outProblem) p('out-root-path', 'outRoot', outProblem);
  else {
    for (const r of [roots.base, roots.variant]) {
      if (typeof r === 'string' && (within(config.outRoot, r) || within(r, config.outRoot))) p('out-root-overlaps-input', 'outRoot');
    }
    for (const exe of profileExecutables) if (within(exe.path, config.outRoot)) p('executable-in-out-root', 'outRoot');
  }

  const profile = checkExecutionProfile({ controls: config.controls, budget: config.budget, executables: profileExecutables });
  for (const c of profile.missing) p('control-not-guaranteed', `controls.${c}`);
  for (const v of profile.violations) p(`budget-${v.code}`, v.key ? `budget.${v.key}` : 'executables');
  if (isObject(config.controls)) {
    for (const k of Object.keys(config.controls)) if (config.controls[k] !== true) p('control-not-guaranteed', `controls.${k}`);
  }
  return { ok: problems.length === 0, problems };
}

// Ownership and mode checks over an fs.Stats-like object obtained without following links.
// expect: 'admin-file' | 'admin-dir' | 'owner-private-dir'
export function checkOwnership(st, expect, { adminUid = ADMIN_UID, ownerUid } = {}) {
  if (!st || typeof st.mode !== 'number' || typeof st.uid !== 'number') return ['stat-unavailable'];
  const problems = [];
  const isLink = typeof st.isSymbolicLink === 'function' && st.isSymbolicLink();
  if (isLink) problems.push('symlink-refused');
  const wantDir = expect !== 'admin-file';
  if (wantDir ? !st.isDirectory() : !st.isFile()) problems.push(wantDir ? 'not-a-directory' : 'not-a-regular-file');
  if (expect === 'owner-private-dir') {
    if (st.uid !== ownerUid) problems.push('wrong-owner');
    if ((st.mode & 0o077) !== 0) problems.push('mode-too-open');
  } else {
    if (st.uid !== adminUid) problems.push('not-admin-owned');
    if ((st.mode & 0o022) !== 0) problems.push('group-or-other-writable');
    if (!wantDir && (st.mode & 0o6000) !== 0) problems.push('setid-bit');
  }
  return problems;
}
