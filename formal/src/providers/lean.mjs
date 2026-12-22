// Typed Lean final-check provider (FVA-015).
//
// Final admission requires both source and elaborated statement checks:
// `validateProblem` and `validateStandalone` from guard.mjs bind the exact
// theorem, imports, opens, heartbeat budget and audit scaffold, and
// `assessBoundFinal` from compiler.mjs reads each fresh compiler result. Admission
// requires two fresh processes over read-only scratch copies, stops on the first
// failure, and is then decided by `replayProof`: a separate process that never
// runs the proof and sends its exported terms through the kernel.
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { GuardError, leanImports, validateModelDefinitionSource, validateProblem, boundFinalSource, validateStandalone } from '../guard.mjs';
import { FINAL_VALIDATION_POLICY, assessBoundFinal, compileLean } from '../compiler.mjs';
import { replayProof } from '../kernel-replay.mjs';

export { COMPILER_ENV_ALLOWLIST } from '../sandbox.mjs';

export const LEAN_PROVIDER_ID = 'fva.lean-final';
export const LEAN_PROVIDER_VERSION = 2;
export const REQUIRED_FRESH_CHECKS = 2;
export const ALLOWED_AXIOMS = Object.freeze(['propext', 'Classical.choice', 'Quot.sound']);
/** Repository files that pin the Lean toolchain, Mathlib, the audit bridge and the checker. */
export const PINNED_ENVIRONMENT_FILES = Object.freeze(['lean-toolchain', 'lakefile.toml', 'lake-manifest.json',
  'FormalVerify/Bridge.lean', 'FormalVerify/Export.lean', 'FormalVerify/Checker.lean']);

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
      'Lean runs in an operating-system sandbox without network access, other programs or writes outside one scratch directory. The operator can turn this off, and the replay then records isolation "none".',
      'Installed toolchain and package bytes under .lake and the elan home are trusted, not re-hashed.',
    ]),
  });
}

/** Map a local FormalVerify module to its repository-relative source file. */
export function localModulePath(moduleName) {
  if (typeof moduleName !== 'string' || !/^FormalVerify(?:\.[A-Za-z][A-Za-z0-9_]*)*$/.test(moduleName))
    throw new LeanProviderError('invalid_model', `Not a local FormalVerify module: ${moduleName}`);
  return `${moduleName.split('.').join('/')}.lean`;
}

/** Imports whose source bytes live in this repository rather than in a pinned package. */
export const localModuleImports = imports => imports.filter(name => name === 'FormalVerify' || name.startsWith('FormalVerify.')).sort();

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
    for (const name of localModuleImports(leanImports(source))) pending.add(name);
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

/** One fresh, sandboxed Lean process with an allowlisted environment and its own process group. */
export const compileLeanFresh = compileLean;

const scrub = (text, scratch) => typeof text === 'string' ? text.split(scratch).join('<scratch>') : text;

/**
 * Run the two required fresh final checks over independent read-only copies, then
 * the kernel replay that decides. A single failure stops admission. `compile` and
 * `replay` are injectable for tests and must have the signatures of compileLean
 * and replayProof.
 */
export async function checkLeanFinal(plan, source, { projectRoot, compile = compileLeanFresh, replay = replayProof, lake, timeoutMs, scratchParent = os.tmpdir(), deadline = null } = {}) {
  if (!plan || plan.provider !== LEAN_PROVIDER_ID) throw new LeanProviderError('invalid_plan', 'A frozen Lean plan is required');
  if (typeof projectRoot !== 'string' || !path.isAbsolute(projectRoot)) throw new LeanProviderError('invalid_plan', 'An absolute trusted project root is required');
  if (sha256Hex(source) !== plan.sourceSha256) return { disposition: 'REFUSED', reason: 'source_changed_after_plan', checks: [] };
  const problem = { ...plan, id: plan.theorem };
  const boundSource = boundFinalSource(problem, source, plan.heartbeats);
  let replayed = null;
  const checks = [];
  for (let index = 0; index < plan.freshChecks; index++) {
    const kind = index === 0 ? 'final' : 'recheck';
    if (deadline !== null && Date.now() > deadline) return { disposition: 'REJECTED', reason: 'replay_budget_exhausted', checks };
    const scratch = await mkdtemp(path.join(scratchParent, 'fva-lean-check-'));
    try {
      const file = path.join(scratch, `${plan.theorem}.lean`);
      await writeFile(file, boundSource, { flag: 'wx', mode: 0o444 });
      await chmod(file, 0o444);
      const exportFile = path.join(await mkdtemp(path.join(scratch, 'out-')), 'proof.txt');
      const result = await compile(projectRoot, file, { lake, timeoutMs, exportFile });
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
      if (index === plan.freshChecks - 1) {
        replayed = await replay(projectRoot, { problem, heartbeats: plan.heartbeats, exportFile }, { lake, timeoutMs, scratchParent });
        if (replayed.accepted !== true) return { disposition: 'REJECTED', reason: replayed.reason, checks, replay: replayed };
      }
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }
  if (replayed === null) return { disposition: 'REJECTED', reason: 'no_kernel_replay', checks };
  return { disposition: 'ADMITTED', reason: null, checks, replay: replayed };
}

/** Convenience wrapper: prepare then check. Refusals never reach the compiler. */
export async function admitLeanFinal({ problem, source, heartbeats, allowedModels = [] }, options) {
  const prepared = prepareLeanFinal({ problem, source, heartbeats, allowedModels });
  if (!prepared.ok) return { disposition: 'REFUSED', reason: prepared.refusal.reason, message: prepared.refusal.message, checks: [] };
  return { plan: prepared.plan, ...await checkLeanFinal(prepared.plan, source, options) };
}

export const isSha256Hex = value => typeof value === 'string' && HEX64.test(value);
