// Compiler-derived Rust dependency closure (FVA-005, FVA-034).
//
// rustc reports the files and environment variables it read through dep-info.
// This module captures that closure for ONE fixed, bundled demo crate only
// (examples/rust-closure/demo). It never compiles caller-supplied sources: a
// compile is refused unless every demo file in the staging directory matches
// the bundled bytes or one of the fixed benign variants defined below.
//
// The reduced closure is used conservatively. Anything rustc reports that
// cannot be hashed inside the crate root (missing, outside, symlinked or
// case-colliding paths) marks the closure incomplete and blocks reuse. When
// compared with the whole-tree closure, the reduced decision can only turn a
// conservative "stale" into "reuse" when the closure is complete, every
// closure input is present in the head snapshot with the recorded hash, no
// build-control file changed and a recheck passed. A missed dependency
// disables the optimization and the conservative decision stands.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { lstat, readFile, mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256Hex, digestObject, deepFreeze } from './canonical.mjs';
import { ReviewError, EXIT, inputError, safeText } from './errors.mjs';
import { diffClosures } from './scope.mjs';

const run = promisify(execFile);

export const RUST_CLOSURE_SCHEMA = 'fva.rust-closure/1';
export const DEMO_DIR = fileURLToPath(new URL('../../../examples/rust-closure/demo/', import.meta.url));
/** Every file of the demo crate. The list is fixed; the directory is never walked. */
export const DEMO_FILES = Object.freeze(['README.md', 'data/table.txt', 'src/hidden.rs', 'src/lib.rs']);
export const DEMO_CRATE = Object.freeze({ name: 'fva_closure_demo', root: 'src/lib.rs', edition: '2021', crateType: 'lib' });
/** Environment variables the demo build may observe and that are recorded when rustc reports them. */
export const DECLARED_ENV = Object.freeze(['FVA_DEMO_PROFILE']);
/** Variables passed only so the installed toolchain can be located. Toolchain identity is recorded via `rustc -vV`. */
export const TOOL_ENV = Object.freeze(['PATH', 'HOME', 'RUSTUP_HOME', 'CARGO_HOME', 'RUSTUP_TOOLCHAIN', 'TMPDIR']);
/** Logical flags recorded in the identity. `<out>` stands for a private temporary output directory. */
export const DEMO_FLAGS = Object.freeze([
  `--edition=${DEMO_CRATE.edition}`, `--crate-type=${DEMO_CRATE.crateType}`, `--crate-name=${DEMO_CRATE.name}`,
  '--emit=dep-info=<out>/demo.d,metadata=<out>/demo.rmeta', DEMO_CRATE.root,
]);
/** Files that steer a Rust build but are not reported by rustc dep-info. A change to any of them stales. */
const BUILD_CONTROL = /(^|\/)(Cargo\.toml|Cargo\.lock|build\.rs|rust-toolchain(\.toml)?|\.cargo\/.*)$/;

/**
 * Fixed benign edits applied to a staged copy. Each replaces one exact
 * substring. Used by the live example and the regression tests.
 */
export const DEMO_VARIANTS = Object.freeze({
  'docs-only': { file: 'README.md', find: 'should not stale a result.\n', replace: 'should not stale a result.\nAn unrelated documentation edit.\n' },
  'hidden-definition': { file: 'src/hidden.rs', find: 'LIMIT: u32 = 10;', replace: 'LIMIT: u32 = 11;' },
  'hidden-doc-comment': { file: 'src/hidden.rs', find: '/// Upper bound used by `clamp`.', replace: '/// Inclusive upper bound used by `clamp`.' },
  'data-table': { file: 'data/table.txt', find: 'beta\n', replace: 'beta\ngamma\n' },
});

// ---------------------------------------------------------------- staging

const stages = new WeakMap();

/** Copy the bundled demo crate into a fresh temporary directory. Returns an opaque handle. */
export async function stageDemoCrate({ parent = os.tmpdir() } = {}) {
  const root = await mkdtemp(path.join(parent, 'fva-rust-closure-stage-'));
  const expected = new Map();
  for (const file of DEMO_FILES) {
    const bytes = await readRegular(path.join(DEMO_DIR, file), file);
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), bytes, { flag: 'wx' });
    expected.set(file, sha256Hex(bytes));
  }
  const handle = Object.freeze({ root });
  stages.set(handle, { expected, applied: [] });
  return handle;
}

/** Apply one fixed variant to a staged demo crate. */
export async function applyDemoVariant(handle, name) {
  const state = stageState(handle);
  const variant = Object.hasOwn(DEMO_VARIANTS, name) ? DEMO_VARIANTS[name] : null;
  if (!variant) throw inputError('UNKNOWN_VARIANT', 'Unknown demo variant', { path: safeText(name, 60) });
  const file = path.join(handle.root, variant.file);
  const text = (await readRegular(file, variant.file)).toString('utf8');
  if (sha256Hex(Buffer.from(text, 'utf8')) !== state.expected.get(variant.file) || !text.includes(variant.find)) {
    throw new ReviewError('UNTRUSTED_SOURCE', 'Staged file does not match the expected demo bytes', { path: variant.file, exit: EXIT.HOLD });
  }
  const next = Buffer.from(text.replace(variant.find, variant.replace), 'utf8');
  await writeFile(file, next);
  state.expected.set(variant.file, sha256Hex(next));
  state.applied.push(name);
}

/** Remove a staging directory created by stageDemoCrate. */
export async function disposeStage(handle) {
  stageState(handle);
  await rm(handle.root, { recursive: true, force: true });
  stages.delete(handle);
}

function stageState(handle) {
  const state = handle && stages.get(handle);
  if (!state) throw inputError('UNTRUSTED_SOURCE', 'Only a staged demo crate can be compiled or modified');
  return state;
}

async function verifyStage(handle) {
  const state = stageState(handle);
  for (const file of DEMO_FILES) {
    const bytes = await readRegular(path.join(handle.root, file), file).catch(() => null);
    if (!bytes || sha256Hex(bytes) !== state.expected.get(file)) {
      throw new ReviewError('UNTRUSTED_SOURCE', 'Refusing to compile: staged demo bytes changed outside the fixed variants', { path: file, exit: EXIT.HOLD });
    }
  }
}

async function readRegular(file, label) {
  const info = await lstat(file).catch(() => null);
  if (!info) throw inputError('INPUT_MISSING', 'File does not exist', { path: label });
  if (info.isSymbolicLink()) throw inputError('INPUT_SYMLINK', 'File is a symbolic link', { path: label });
  if (!info.isFile()) throw inputError('INPUT_NOT_FILE', 'Not a regular file', { path: label });
  return readFile(file);
}

// ---------------------------------------------------------------- environment and toolchain

/** The exact environment passed to rustc: toolchain locators plus declared variables. */
export function buildEnvironment(source = process.env) {
  const env = {};
  for (const name of [...TOOL_ENV, ...DECLARED_ENV]) {
    if (typeof source[name] === 'string') env[name] = source[name];
  }
  return env;
}

/** Escape a value the way rustc writes it in `# env-dep:` lines. */
export function escapeDepEnv(value) {
  return value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/\r/g, '\\r');
}

export function rustcCommand(options = {}) {
  return options.rustc ?? process.env.FVA_RUSTC ?? 'rustc';
}

/** Toolchain identity from `rustc -vV`. Runs no source code. */
export async function rustcIdentity({ rustc, env = process.env, timeoutMs = 15000 } = {}) {
  let stdout;
  try {
    ({ stdout } = await run(rustcCommand({ rustc }), ['-vV'], { env: buildEnvironment(env), timeout: timeoutMs, maxBuffer: 1 << 16, windowsHide: true }));
  } catch {
    throw new ReviewError('TOOLCHAIN_UNAVAILABLE', 'rustc -vV failed', { exit: EXIT.HOLD });
  }
  const release = /^release: (.+)$/m.exec(stdout)?.[1]?.trim();
  if (!release) throw new ReviewError('TOOLCHAIN_UNAVAILABLE', 'rustc -vV did not report a release', { exit: EXIT.HOLD });
  return { release, verboseSha256: sha256Hex(Buffer.from(stdout, 'utf8')) };
}

// ---------------------------------------------------------------- dep-info

function ruleColon(line) {
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '\\') { i++; continue; }
    if (line[i] === ':' && (i + 1 === line.length || /\s/.test(line[i + 1]))) return i;
  }
  return -1;
}

function makeWords(text) {
  const words = [];
  let word = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\' && text[i + 1] === ' ') { word += ' '; i++; continue; }
    if (/\s/.test(ch)) { if (word) words.push(word); word = ''; continue; }
    word += ch;
  }
  if (word) words.push(word);
  return words;
}

/**
 * Parse rustc dep-info. Returns prerequisite paths in first-seen order and the
 * environment dependencies rustc reported, with values in rustc's escaped form.
 */
export function parseDepInfo(text) {
  if (typeof text !== 'string') throw inputError('INVALID_DEP_INFO', 'Dep-info must be text');
  const inputs = [];
  const seen = new Set();
  const env = new Map();
  for (const line of text.replace(/\\\r?\n/g, ' ').split(/\r?\n/)) {
    if (!line.trim()) continue;
    if (line.startsWith('#')) {
      const match = /^# env-dep:([^=]+)(?:=(.*))?$/.exec(line);
      if (match) {
        const value = match[2] ?? null;
        if (env.has(match[1]) && env.get(match[1]) !== value) throw inputError('INVALID_DEP_INFO', 'Conflicting env-dep entries', { path: safeText(match[1], 80) });
        env.set(match[1], value);
      }
      continue; // Other comments, such as checksums, carry no closure members.
    }
    const colon = ruleColon(line);
    if (colon < 0) throw inputError('INVALID_DEP_INFO', 'Unrecognized dep-info line');
    for (const dep of makeWords(line.slice(colon + 1))) {
      if (!seen.has(dep)) { seen.add(dep); inputs.push(dep); }
    }
  }
  return { inputs, env: Object.fromEntries([...env].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) };
}

const byPath = (a, b) => Buffer.compare(Buffer.from(a.path, 'utf8'), Buffer.from(b.path, 'utf8'));
const byCodePath = (a, b) => (a.code + a.path < b.code + b.path ? -1 : a.code + a.path > b.code + b.path ? 1 : 0);

/** Resolve one dep-info path against the crate root. Returns a relative POSIX path or a blocker. */
function locate(raw, root) {
  const absolute = path.resolve(root, raw);
  const relative = path.relative(root, absolute);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    // Report only the base name so host paths do not leak into records.
    return { blocker: { code: 'INPUT_OUTSIDE', path: safeText(path.basename(raw), 120) } };
  }
  return { absolute, relative: relative.split(path.sep).join('/') };
}

async function hashInput(absolute, relative, root) {
  // Reject links in any component between the root and the file.
  const parts = relative.split('/');
  for (let i = 1; i <= parts.length; i++) {
    const info = await lstat(path.join(root, ...parts.slice(0, i))).catch(() => null);
    if (!info) return { blocker: { code: 'INPUT_MISSING', path: relative } };
    if (info.isSymbolicLink()) return { blocker: { code: 'INPUT_SYMLINK', path: relative } };
    if (i === parts.length && !info.isFile()) return { blocker: { code: 'INPUT_NOT_FILE', path: relative } };
  }
  const bytes = await readFile(absolute);
  return { entry: { path: relative, sha256: sha256Hex(bytes), bytes: bytes.length } };
}

/**
 * Build a closure record from dep-info text. Pure apart from reading the
 * reported files under `root`. The record digest excludes host paths.
 */
export async function buildClosureRecord(depInfoText, root, { toolchain, flags = DEMO_FLAGS, crate = DEMO_CRATE } = {}) {
  const parsed = parseDepInfo(depInfoText);
  const inputs = [];
  const blockers = [];
  const folded = new Map();
  for (const raw of parsed.inputs) {
    const where = locate(raw, root);
    if (where.blocker) { blockers.push(where.blocker); continue; }
    const hashed = await hashInput(where.absolute, where.relative, root);
    if (hashed.blocker) { blockers.push(hashed.blocker); continue; }
    if (inputs.some(entry => entry.path === hashed.entry.path)) continue;
    const key = hashed.entry.path.normalize('NFC').toLowerCase();
    if (folded.has(key)) { blockers.push({ code: 'INPUT_CASE_COLLISION', path: hashed.entry.path }); continue; }
    folded.set(key, hashed.entry.path);
    inputs.push(hashed.entry);
  }
  if (!inputs.some(entry => entry.path === crate.root)) blockers.push({ code: 'CRATE_ROOT_UNREPORTED', path: crate.root });
  if (!toolchain?.verboseSha256) blockers.push({ code: 'TOOLCHAIN_UNKNOWN', path: '' });
  const record = {
    schema: RUST_CLOSURE_SCHEMA,
    crate: { name: crate.name, root: crate.root, edition: crate.edition, crateType: crate.crateType },
    toolchain: { release: toolchain?.release ?? 'unknown', verboseSha256: toolchain?.verboseSha256 ?? '' },
    flags: [...flags],
    env: parsed.env,
    inputs: inputs.sort(byPath),
    blockers: dedupe(blockers).sort(byCodePath),
  };
  record.status = record.blockers.length ? 'incomplete' : 'complete';
  return deepFreeze({ ...record, closureSha256: closureIdentity(record) });
}

function dedupe(items) {
  const seen = new Set();
  return items.filter(item => { const key = `${item.code}\u0000${item.path}`; if (seen.has(key)) return false; seen.add(key); return true; });
}

/** Canonical identity: RFC 8785 digest of the record without its own digest field. */
export function closureIdentity(record) {
  const { closureSha256: _omit, ...body } = record;
  return digestObject(body);
}

// ---------------------------------------------------------------- capture and recheck

/** Compile the staged demo crate to dep-info and metadata, and build its closure record. */
export async function captureRustClosure(handle, { rustc, env = process.env, timeoutMs = 60000 } = {}) {
  await verifyStage(handle);
  const toolchain = await rustcIdentity({ rustc, env });
  const out = await mkdtemp(path.join(os.tmpdir(), 'fva-rust-closure-out-'));
  try {
    const args = DEMO_FLAGS.map(flag => flag.replaceAll('<out>', out));
    try {
      await run(rustcCommand({ rustc }), args, { cwd: handle.root, env: buildEnvironment(env), timeout: timeoutMs, maxBuffer: 1 << 20, windowsHide: true });
    } catch (error) {
      throw new ReviewError('RUSTC_FAILED', `rustc failed: ${safeText(error.stderr ?? error.message, 400)}`, { exit: EXIT.HOLD });
    }
    const depInfo = await readFile(path.join(out, 'demo.d'), 'utf8');
    await verifyStage(handle); // A concurrent change during compilation invalidates the capture.
    return await buildClosureRecord(depInfo, handle.root, { toolchain });
  } finally {
    await rm(out, { recursive: true, force: true });
  }
}

/**
 * Recheck a record against a live crate root without compiling. Rehashes every
 * recorded input, compares environment dependencies against the environment a
 * build would receive and compares the toolchain identity.
 * @returns {Promise<{decision: 'reuse'|'stale'|'blocked', reasons: Array<{code: string, path: string}>}>}
 */
export async function recheckRustClosure(record, root, { rustc, env = process.env, toolchain } = {}) {
  const reasons = [];
  if (record?.schema !== RUST_CLOSURE_SCHEMA || record.closureSha256 !== closureIdentity(record)) {
    return { decision: 'blocked', reasons: [{ code: 'RECORD_INVALID', path: '' }] };
  }
  if (record.status !== 'complete') {
    return { decision: 'blocked', reasons: record.blockers.map(item => ({ ...item })) };
  }
  let blocked = false;
  for (const input of record.inputs) {
    const where = locate(input.path, root);
    if (where.blocker) { reasons.push(where.blocker); blocked = true; continue; }
    const hashed = await hashInput(where.absolute, where.relative, root);
    if (hashed.blocker) {
      reasons.push(hashed.blocker);
      if (hashed.blocker.code !== 'INPUT_MISSING') blocked = true;
    } else if (hashed.entry.sha256 !== input.sha256) {
      reasons.push({ code: 'INPUT_CHANGED', path: input.path });
    }
  }
  const buildEnv = buildEnvironment(env);
  for (const [name, recorded] of Object.entries(record.env)) {
    const current = typeof buildEnv[name] === 'string' ? escapeDepEnv(buildEnv[name]) : null;
    // Names only: values may be sensitive and are never echoed.
    if (current !== recorded) reasons.push({ code: 'ENV_CHANGED', path: name });
  }
  let current = toolchain;
  if (!current) {
    try { current = await rustcIdentity({ rustc, env }); }
    catch { reasons.push({ code: 'TOOLCHAIN_UNAVAILABLE', path: '' }); blocked = true; }
  }
  if (current && current.verboseSha256 !== record.toolchain.verboseSha256) reasons.push({ code: 'TOOLCHAIN_CHANGED', path: '' });
  reasons.sort(byCodePath);
  return { decision: blocked ? 'blocked' : reasons.length ? 'stale' : 'reuse', reasons };
}

/**
 * Compare the conservative whole-tree decision with the reduced closure
 * decision. `base` and `head` are snapshot closures ({entries}) as produced by
 * scope.mjs. `crateDir` maps crate-relative closure paths into tree paths.
 * `shadow` is a fresh recapture used to detect missed dependencies. Without it
 * the reduced decision is never used.
 */
export function compareWithConservative({ base, head, record, recheck, shadow, crateDir = '' }) {
  const changes = diffClosures(base, head);
  const conservative = changes.length ? 'stale' : 'reuse';
  if (!record) return { decision: conservative, mode: 'conservative-only', conservative, reduced: null, optimizationEnabled: false, changes, reasons: [] };
  const prefix = crateDir ? `${crateDir.replace(/\/+$/, '')}/` : '';
  const reasons = [];
  let optimizationEnabled = record.status === 'complete' && record.closureSha256 === closureIdentity(record);
  if (!optimizationEnabled) reasons.push({ code: 'CLOSURE_UNKNOWN', path: '' });
  const closurePaths = new Set(record.inputs.map(entry => prefix + entry.path));
  const headEntries = new Map(head.entries.map(entry => [entry.path, entry]));
  let reduced = 'reuse';
  for (const input of record.inputs) {
    const entry = headEntries.get(prefix + input.path);
    if (!entry) { reasons.push({ code: 'MISSED_DEPENDENCY', path: prefix + input.path }); optimizationEnabled = false; }
    else if (entry.sha256 !== input.sha256) { reasons.push({ code: 'CLOSURE_INPUT_CHANGED', path: prefix + input.path }); reduced = 'stale'; }
  }
  if (!shadow) { reasons.push({ code: 'SHADOW_MISSING', path: '' }); optimizationEnabled = false; }
  else {
    const recorded = record.inputs.map(entry => entry.path).join('\u0000');
    const fresh = shadow.inputs.map(entry => entry.path).join('\u0000');
    if (shadow.status !== 'complete' || recorded !== fresh || canonicalEnvKeys(shadow) !== canonicalEnvKeys(record)) {
      reasons.push({ code: 'MISSED_DEPENDENCY', path: '' });
      optimizationEnabled = false;
    }
  }
  for (const change of changes) {
    if (closurePaths.has(change.path)) { reasons.push({ code: 'CLOSURE_INPUT_CHANGED', path: change.path }); reduced = 'stale'; }
    else if (BUILD_CONTROL.test(change.path)) { reasons.push({ code: 'BUILD_CONTROL_CHANGED', path: change.path }); reduced = 'stale'; }
  }
  if (!recheck) { reasons.push({ code: 'RECHECK_MISSING', path: '' }); optimizationEnabled = false; }
  else if (recheck.decision === 'stale') { reasons.push(...recheck.reasons); reduced = 'stale'; }
  else if (recheck.decision !== 'reuse') { reasons.push(...recheck.reasons); optimizationEnabled = false; }
  const unresolved = [...(base.unresolved ?? []), ...(head.unresolved ?? [])];
  for (const item of unresolved) reasons.push({ code: 'TREE_UNRESOLVED', path: item.path });
  let decision;
  if (reduced === 'stale') decision = 'stale';
  else if (unresolved.length) decision = 'blocked'; // Unknown tree inputs prevent reuse on either path.
  else if (optimizationEnabled) decision = 'reuse';
  else decision = conservative === 'stale' ? 'stale' : 'blocked'; // Unknown closure blocks reuse.
  return { decision, mode: 'shadow', conservative, reduced: optimizationEnabled ? reduced : 'unknown', optimizationEnabled, changes, reasons: dedupe(reasons).sort(byCodePath) };
}

function canonicalEnvKeys(record) {
  return Object.keys(record.env).sort().join('\u0000');
}
