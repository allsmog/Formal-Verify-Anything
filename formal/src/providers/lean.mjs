// Typed Lean final-check provider (FVA-015).
//
// Final admission requires both source and elaborated statement checks:
// `validateProblem` and `validateStandalone` from guard.mjs bind the exact
// theorem, imports, opens, heartbeat budget and audit scaffold, and
// `assessBoundFinal` from compiler.mjs decides each fresh compiler result. Admission
// requires two independent fresh processes over read-only scratch copies and
// stops on the first failure. No proposer, network client or plugin is loaded.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { GuardError, stripLeanComments, validateModelDefinitionSource, validateProblem, boundFinalSource, validateStandalone } from '../guard.mjs';
import { FINAL_VALIDATION_POLICY, assessBoundFinal, parseLeanOutput } from '../compiler.mjs';
import { OutputExcerpt } from '../support.mjs';
import { killOwnedGroup } from '../process-group.mjs';

export const LEAN_PROVIDER_ID = 'fva.lean-final';
export const LEAN_PROVIDER_VERSION = 1;
export const REQUIRED_FRESH_CHECKS = 2;
export const ALLOWED_AXIOMS = Object.freeze(['propext', 'Classical.choice', 'Quot.sound']);
/** Repository files that pin the Lean toolchain, Mathlib and the audit bridge. */
export const PINNED_ENVIRONMENT_FILES = Object.freeze(['lean-toolchain', 'lakefile.toml', 'lake-manifest.json', 'FormalVerify/Bridge.lean']);
/** Environment variables forwarded to the compiler. Everything else, including credentials, is dropped. */
export const COMPILER_ENV_ALLOWLIST = Object.freeze(['PATH', 'HOME', 'ELAN_HOME', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL', 'LC_CTYPE', 'SYSTEMROOT']);

export const sha256Hex = bytes => createHash('sha256').update(bytes).digest('hex');
const HEX64 = /^[0-9a-f]{64}$/;

export class LeanProviderError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'LeanProviderError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

/** Static capability row. Nothing is resolved from a candidate repository. */
export function describeLeanProvider() {
  return Object.freeze({
    provider: LEAN_PROVIDER_ID,
    version: LEAN_PROVIDER_VERSION,
    language: 'lean4',
    evidenceTypes: Object.freeze(['lean-kernel-theorem']),
    validationPolicy: FINAL_VALIDATION_POLICY,
    freshChecks: REQUIRED_FRESH_CHECKS,
    allowedAxioms: ALLOWED_AXIOMS,
    pinnedEnvironmentFiles: PINNED_ENVIRONMENT_FILES,
    limitations: Object.freeze([
      'The approved signature and theorem share one pinned Lean environment. Their type comparison cannot establish human intent or validate imported definitions.',
      'The compiler runs as the current user with an allowlisted environment. Network denial and filesystem isolation require an outer sandbox.',
      'Installed toolchain and package bytes under .lake and the elan home are trusted, not re-hashed.',
    ]),
  });
}

/** Map a local FormalVerify module to its repository-relative source file. */
export function localModulePath(moduleName) {
  if (typeof moduleName !== 'string' || !/^FormalVerify(?:\.[A-Za-z][A-Za-z0-9_]*)+$/.test(moduleName))
    throw new LeanProviderError('invalid_model', `Not a local FormalVerify module: ${moduleName}`);
  return `${moduleName.split('.').join('/')}.lean`;
}

/** Imports whose source bytes live in this repository rather than in a pinned package. */
export const localModuleImports = imports => imports.filter(name => name.startsWith('FormalVerify.')).sort();

async function readRegularFile(projectRoot, relative) {
  const absolute = path.join(projectRoot, relative);
  const info = await lstat(absolute);
  if (!info.isFile()) throw new LeanProviderError('dependency_unavailable', `Not a regular file: ${relative}`);
  return readFile(absolute);
}

/**
 * Digest the locally installed pinned environment. Missing files are reported
 * as null so a caller can refuse with an explicit reason.
 */
export async function readPinnedEnvironment(projectRoot) {
  const files = {};
  for (const relative of PINNED_ENVIRONMENT_FILES) {
    try { files[relative] = sha256Hex(await readRegularFile(projectRoot, relative)); }
    catch (error) {
      if (error.code === 'ENOENT' || error.code === 'dependency_unavailable') files[relative] = null;
      else throw error;
    }
  }
  return files;
}

/**
 * Digest local model modules named by the imports. Reviewed definition-only
 * models also pass the existing model source guard.
 */
export async function readLocalModels(projectRoot, imports) {
  const models = [];
  const pending = new Set(localModuleImports(imports));
  // Iterate to closure, hashing the same bytes used to discover dependencies.
  for (const moduleName of pending) {
    if (pending.size > 512) throw new LeanProviderError('invalid_model', 'Local model graph exceeds 512 modules');
    const relative = localModulePath(moduleName);
    let bytes;
    try { bytes = await readRegularFile(projectRoot, relative); }
    catch (error) {
      if (error.code === 'ENOENT' || error.code === 'dependency_unavailable') { models.push({ module: moduleName, path: relative, sha256: null }); continue; }
      throw error;
    }
    const source = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (moduleName.startsWith('FormalVerify.Models.')) validateModelDefinitionSource(source, relative);
    const stripped = stripLeanComments(source);
    for (const match of stripped.matchAll(/^\s*(?:(?:public|private|meta)\s+)*import\s+([^\r\n]+)/gmu)) {
      for (const name of localModuleImports(match[1].trim().split(/\s+/u))) pending.add(name);
    }
    models.push({ module: moduleName, path: relative, sha256: sha256Hex(bytes) });
  }
  return models;
}

/**
 * Freeze a final-check plan or return a typed refusal. Pure and synchronous.
 * @returns {{ok: true, plan: object} | {ok: false, refusal: {reason: string, message: string}}}
 */
export function prepareLeanFinal({ problem, source, heartbeats, allowedModels = [] }) {
  try {
    if (!Number.isSafeInteger(heartbeats) || heartbeats < 1) throw new GuardError('Positive heartbeat budget required');
    const frozen = validateProblem(problem, { allowedModels });
    if (typeof source !== 'string') throw new GuardError('Proof source must be text');
    const guarded = validateStandalone(frozen, source, heartbeats);
    return { ok: true, plan: Object.freeze({
      provider: LEAN_PROVIDER_ID, providerVersion: LEAN_PROVIDER_VERSION, theorem: frozen.id,
      statement: frozen.statement, statementSha256: guarded.statementHash, sourceSha256: guarded.sourceHash,
      imports: frozen.imports, opens: frozen.opens, heartbeats, validationPolicy: FINAL_VALIDATION_POLICY,
      freshChecks: REQUIRED_FRESH_CHECKS,
    }) };
  } catch (error) {
    if (error instanceof GuardError) return { ok: false, refusal: { reason: 'guard_rejected', message: error.message } };
    throw error;
  }
}

function allowlistedEnv(source = process.env) {
  const env = {};
  for (const key of COMPILER_ENV_ALLOWLIST) if (typeof source[key] === 'string') env[key] = source[key];
  return env;
}

/**
 * One fresh `lake env lean` process with an allowlisted environment and its
 * own process group. Returns the same shape as compiler.compileLean.
 */
export async function compileLeanFresh(projectRoot, sourceFile, { lake = 'lake', timeoutMs = 30_000, maxOutputBytes = 1_048_576, env } = {}) {
  const start = performance.now();
  const stdout = new OutputExcerpt(maxOutputBytes);
  const stderr = new OutputExcerpt(maxOutputBytes);
  const raw = await new Promise(resolve => {
    let timedOut = false;
    let launchError = null;
    let child;
    try {
      child = spawn(lake, ['env', 'lean', '--json', '-j1', '-M2048', sourceFile], {
        cwd: projectRoot, shell: false, detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'], env: env ?? allowlistedEnv(),
      });
    } catch (error) {
      resolve({ exitCode: null, signal: null, timedOut, launchError: error.message });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      try { killOwnedGroup(child); } catch (error) { launchError = error.message; }
    }, timeoutMs);
    child.stdout.on('data', chunk => stdout.append(chunk));
    child.stderr.on('data', chunk => stderr.append(chunk));
    child.on('error', error => { launchError = error.message; });
    child.on('close', (exitCode, signal) => {
      clearTimeout(timer);
      resolve({ exitCode, signal, timedOut, launchError });
    });
  });
  const result = { ...raw, stdout: stdout.text, stderr: stderr.text, truncated: stdout.truncated || stderr.truncated,
    elapsedMs: Math.round(performance.now() - start) };
  return { ...result, ...parseLeanOutput(result.stdout) };
}

const scrub = (text, scratch) => typeof text === 'string' ? text.split(scratch).join('<scratch>') : text;

/**
 * Run the two required fresh final checks over independent read-only copies.
 * A single failure stops admission. `compile` is injectable for tests and
 * must have the compileLean signature `(projectRoot, file, options)`.
 */
export async function checkLeanFinal(plan, source, { projectRoot, compile = compileLeanFresh, lake, timeoutMs, scratchParent = os.tmpdir(), deadline = null } = {}) {
  if (!plan || plan.provider !== LEAN_PROVIDER_ID) throw new LeanProviderError('invalid_plan', 'A frozen Lean plan is required');
  if (typeof projectRoot !== 'string' || !path.isAbsolute(projectRoot)) throw new LeanProviderError('invalid_plan', 'An absolute trusted project root is required');
  if (sha256Hex(source) !== plan.sourceSha256) return { disposition: 'REFUSED', reason: 'source_changed_after_plan', checks: [] };
  const boundSource = boundFinalSource({ ...plan, id: plan.theorem }, source, plan.heartbeats);
  const checks = [];
  for (let index = 0; index < plan.freshChecks; index++) {
    const kind = index === 0 ? 'final' : 'recheck';
    if (deadline !== null && Date.now() > deadline) return { disposition: 'REJECTED', reason: 'replay_budget_exhausted', checks };
    const scratch = await mkdtemp(path.join(scratchParent, 'fva-lean-check-'));
    try {
      const file = path.join(scratch, `${plan.theorem}.lean`);
      await writeFile(file, boundSource, { flag: 'wx', mode: 0o444 });
      await chmod(file, 0o444);
      const result = await compile(projectRoot, file, { lake, timeoutMs });
      const after = await readFile(file, 'utf8');
      const sourceUnchanged = after === boundSource;
      const assessment = assessBoundFinal(result, plan.theorem);
      const accepted = assessment.accepted && sourceUnchanged;
      checks.push({
        index, kind, backend: 'fresh-lean-cli', accepted, compilerInputSha256: sha256Hex(boundSource),
        reason: !sourceUnchanged ? 'source_changed_during_check' : assessment.reason,
        audit: assessment.audit, permittedWarnings: assessment.permittedWarnings.length,
        rejectedWarnings: assessment.rejectedWarnings.length, exitCode: result.exitCode ?? null,
        signal: result.signal ?? null, timedOut: Boolean(result.timedOut), truncated: Boolean(result.truncated),
        elapsedMs: result.elapsedMs ?? null, sourceUnchanged,
        stdout: scrub(result.stdout ?? '', scratch), stderr: scrub(result.stderr ?? '', scratch),
      });
      if (!accepted) return { disposition: 'REJECTED', reason: checks.at(-1).reason, checks };
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }
  return { disposition: 'ADMITTED', reason: null, checks };
}

/** Convenience wrapper: prepare then check. Refusals never reach the compiler. */
export async function admitLeanFinal({ problem, source, heartbeats, allowedModels = [] }, options) {
  const prepared = prepareLeanFinal({ problem, source, heartbeats, allowedModels });
  if (!prepared.ok) return { disposition: 'REFUSED', reason: prepared.refusal.reason, message: prepared.refusal.message, checks: [] };
  return { plan: prepared.plan, ...await checkLeanFinal(prepared.plan, source, options) };
}

export const isSha256Hex = value => typeof value === 'string' && HEX64.test(value);
