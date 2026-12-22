import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { assessBoundFinal, compileLean, runProcess } from './compiler.mjs';
import { boundFinalSource, referenceSource } from './guard.mjs';
import { localModules, modelBuildIsCurrent } from './models.mjs';
import { missingPackages, NotPreparedError } from './root.mjs';
import { leanCommand } from './sandbox.mjs';

// The step that decides whether a proof counts. See docs/kernel-replay.md.
//
// Lean runs code found inside a proof, so nothing printed by the process that
// compiled the proof can be trusted. Three separate processes are used instead:
//   1. compileLean elaborates the proof and exports its terms as plain text;
//   2. this module elaborates the approved statement alone and exports its type;
//   3. FormalVerify/Checker.lean, which runs neither, sends every exported
//      declaration through the kernel and compares the theorem with the statement.
// Only the answer from process 3 is a verdict.

export const CHECKER = 'FormalVerify/Checker.lean';
export const TRUST_MODULES = Object.freeze(['FormalVerify.Bridge', 'FormalVerify.Export']);
const MAX_EXPORT_BYTES = 256 * 1024 * 1024;
const ALLOWED_AXIOMS = new Set(['propext', 'Classical.choice', 'Quot.sound']);
const sha256 = data => createHash('sha256').update(data).digest('hex');

const objectFile = (projectRoot, module) => path.join(projectRoot, '.lake/build/lib/lean', `${module.split('.').join('/')}.olean`);

/**
 * Lean loads the compiled file of an import and never compares it with the
 * source. Refuse unless every local import was built from the source on disk now.
 * Returns the digest of each compiled file that the check will load.
 */
export async function buildFreshness(projectRoot, imports, { lake = 'lake', timeoutMs = 120000 } = {}) {
  const missing = await missingPackages(projectRoot);
  if (missing.length) return { ok: false, reason: 'not_prepared', artifacts: [], detail: new NotPreparedError(missing).message };
  const modules = [...new Set([...TRUST_MODULES, ...await localModules(projectRoot, imports)])];
  const unsettled = [];
  for (const module of modules) if (!await modelBuildIsCurrent(projectRoot, module)) unsettled.push(module);
  const raw = unsettled.length ? await runProcess(lake, ['build', '--no-build', ...unsettled], { cwd: projectRoot, timeoutMs }) : null;
  if (raw && (raw.exitCode !== 0 || raw.timedOut || raw.launchError))
    return { ok: false, reason: raw.timedOut ? 'timeout' : raw.launchError ? 'environment' : 'stale_build', artifacts: [],
      detail: raw.launchError ?? `The compiled files of ${unsettled.join(', ')} do not all match the source on disk. Build them again: lake build ${unsettled.join(' ')}` };
  const artifacts = [];
  for (const module of modules) {
    const bytes = await readFile(objectFile(projectRoot, module)).catch(() => null);
    if (!bytes) return { ok: false, reason: 'stale_build', artifacts: [], detail: `${module} is not built. Run: lake build ${module}` };
    artifacts.push({ module, oleanSha256: sha256(bytes) });
  }
  return { ok: true, reason: null, detail: '', artifacts };
}

async function exportedFile(file) {
  const info = await lstat(file).catch(() => null);
  if (!info?.isFile()) return 'the compiler wrote no export';
  return info.size > MAX_EXPORT_BYTES ? `the export is larger than ${MAX_EXPORT_BYTES} bytes` : null;
}

function readVerdict(raw, nonce, theorem) {
  let verdict;
  try { verdict = JSON.parse(raw.stdout); } catch { return null; }
  const valid = verdict && typeof verdict === 'object' && verdict.version === 1 && verdict.nonce === nonce && verdict.theorem === theorem &&
    typeof verdict.accepted === 'boolean' && typeof verdict.detail === 'string' && Number.isSafeInteger(verdict.declarations) &&
    ['axioms', 'uses', 'overrides'].every(key => Array.isArray(verdict[key]) && verdict[key].every(x => typeof x === 'string')) &&
    (verdict.accepted ? verdict.reason === null && raw.exitCode === 0 : typeof verdict.reason === 'string' && raw.exitCode === 1);
  return valid ? verdict : null;
}

/**
 * Decide one exported proof. `exportFile` was written by compileLean and is
 * treated as hostile input. Every failure is a refusal with a reason.
 */
export async function replayProof(projectRoot, { problem, heartbeats, exportFile }, { lake, timeoutMs = 120000, maxOutputBytes, scratchParent = os.tmpdir() } = {}) {
  const started = performance.now();
  const base = { engine: 'lean-kernel-replay-v1', isolation: null, axioms: [], declarations: 0, artifacts: [], modelConstants: [], overrides: [], vacuous: false };
  const done = fields => ({ ...base, ...fields, elapsedMs: Math.round(performance.now() - started) });
  const refuse = (reason, detail) => done({ accepted: false, reason, detail: String(detail ?? '').slice(0, 4000) });
  const missing = await exportedFile(exportFile);
  if (missing) return refuse('invalid_export', missing);
  const before = await buildFreshness(projectRoot, problem.imports, { lake, timeoutMs });
  if (!before.ok) return refuse(before.reason, before.detail);
  base.artifacts = before.artifacts;

  const scratch = await mkdtemp(path.join(scratchParent, 'fva-replay-'));
  try {
    const source = path.join(scratch, 'statement.lean');
    const output = await mkdtemp(path.join(scratch, 'out-'));
    const referenceFile = path.join(output, 'statement.txt');
    await writeFile(source, referenceSource(problem, heartbeats), { flag: 'wx', mode: 0o444 });
    const reference = await compileLean(projectRoot, source, { lake, timeoutMs, maxOutputBytes, exportFile: referenceFile });
    base.isolation = reference.isolation;
    const failed = reference.diagnostics.find(d => d.severity === 'error');
    if (reference.timedOut) return refuse('timeout', 'the approved statement did not elaborate in time');
    if (reference.launchError) return refuse(reference.failureCode, reference.launchError);
    if (failed || reference.exitCode !== 0 || await exportedFile(referenceFile))
      return refuse('statement_elaboration', failed?.message ?? reference.stderr);

    base.vacuous = reference.diagnostics.some(d => d.severity === 'information' && d.message.trim() === 'FVA_VACUOUS');
    const nonce = randomBytes(16).toString('hex');
    const launch = await leanCommand(projectRoot, ['-j1', '-M2048', '--run', CHECKER, nonce, problem.id, referenceFile, exportFile,
      ...problem.imports, ...TRUST_MODULES], { lake });
    const raw = await runProcess(launch.command, launch.args, { cwd: projectRoot, env: launch.env, timeoutMs, maxOutputBytes });
    if (raw.timedOut) return refuse('timeout', 'the kernel replay did not finish in time');
    if (raw.launchError) return refuse('environment', raw.launchError);
    const verdict = raw.truncated || raw.stderr.trim() ? null : readVerdict(raw, nonce, problem.id);
    if (!verdict) return refuse('checker_failed', raw.stderr || raw.stdout || `exit ${raw.exitCode ?? raw.signal}`);
    if (!verdict.accepted) return refuse(verdict.reason, verdict.detail);
    if (!verdict.axioms.every(axiom => ALLOWED_AXIOMS.has(axiom))) return refuse('axiom_audit', verdict.axioms.join(', '));

    const after = await buildFreshness(projectRoot, problem.imports, { lake, timeoutMs });
    if (!after.ok || JSON.stringify(after.artifacts) !== JSON.stringify(before.artifacts))
      return refuse('imports_changed_during_check', after.detail || 'a compiled import changed while the proof was being checked');
    return done({ accepted: true, reason: null, detail: '', axioms: verdict.axioms, declarations: verdict.declarations,
      modelConstants: verdict.uses, overrides: verdict.overrides });
  } catch (error) {
    if (error.code === 'guard_rejected') return refuse('guard_rejected', error.message);
    return refuse(error.code === 'sandbox_unavailable' ? error.code : 'environment', error.message);
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

/** What a reader of an accepted statement must know and cannot see in it. */
export function replayWarnings(replay) {
  if (!replay?.accepted) return [];
  return [
    ...(replay.vacuous ? ['VACUOUS: the hypotheses contradict each other, so this theorem holds whatever its conclusion is. Fix the hypotheses.'] : []),
    ...(replay.overrides.length ? [`REDEFINED NOTATION: ${replay.overrides.join(', ')} gives library notation in this statement another meaning on a library type. The statement does not say what it seems to say.`] : []),
  ];
}

/** Check one saved standalone proof from scratch: guard, one fresh compilation, then the replay that decides. */
export async function recheckProof(projectRoot, { problem, source, heartbeats }, { lake, timeoutMs = 120000 } = {}) {
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'fva-recheck-'));
  try {
    const file = path.join(scratch, 'proof.lean');
    await writeFile(file, boundFinalSource(problem, source, heartbeats), { flag: 'wx', mode: 0o444 });
    const exportFile = path.join(await mkdtemp(path.join(scratch, 'out-')), 'proof.txt');
    const compiler = await compileLean(projectRoot, file, { lake, timeoutMs, exportFile });
    const assessment = assessBoundFinal(compiler, problem.id);
    const replay = assessment.accepted ? await replayProof(projectRoot, { problem, heartbeats, exportFile }, { lake, timeoutMs }) : null;
    return { accepted: replay?.accepted === true, reason: replay ? replay.reason : assessment.reason, assessment, replay, compiler };
  } finally { await rm(scratch, { recursive: true, force: true }); }
}
