// FVA-019/020/021 bounded stage execution and host-side diagnosis for the native worker.
//
// Every process goes through the administrator-provisioned sandbox launcher with a
// direct argument array (never a shell), an environment built from nothing, a new
// process group, a wall clock and bounded output. Cancellation and timeout kill the
// whole group. The callers in run.mjs only reach this after a ready preflight.

import { spawn as nodeSpawn } from 'node:child_process';
import { safeText, sha256Hex } from '../../formal/src/providers/anneal/json.mjs';
import { SCALAR_ARGV } from '../../formal/src/providers/anneal/plan.mjs';
import { buildChildEnvironment, validateArgv } from '../supervisor/controls.mjs';
import { LAUNCHER_TOKENS } from './native-config.mjs';
import { SCALAR_FIXTURE } from '../../formal/src/providers/anneal/schema.mjs';
import { REQUIRED_EXECUTABLES } from '../anneal/pins.mjs';

export const STAGES = Object.freeze(['verify', 'inspect']);
export const MAX_STAGE_OUTPUT = 4 * 1024 * 1024;
export const KILL_GRACE_MS = 2000;
const FIXED_ENV = Object.freeze({ PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', TZ: 'UTC' });

// Child environment: only fixed supervisor values, nothing inherited from this process.
export function childEnvironment() {
  const { env, refused } = buildChildEnvironment({ allow: [], inherit: {}, fixed: FIXED_ENV });
  if (refused.length) throw new Error('fixed environment refused');
  return env;
}

// Resolve the reviewed logical argv for one stage into the launcher command line.
// Only the plan's argv is used; nothing comes from the caller.
export function buildStageCommand(config, stage, { inputDir, outDir }) {
  if (!STAGES.includes(stage)) return { ok: false, reason: `unknown stage ${safeText(stage)}` };
  const logical = [...SCALAR_ARGV[stage]];
  const check = validateArgv(logical, REQUIRED_EXECUTABLES);
  if (!check.ok) return { ok: false, reason: check.reason };
  const resolved = [config.executables[logical[0]].path, ...logical.slice(1)];
  const launcherArgs = config.launcher.args.map((a) => {
    if (a === LAUNCHER_TOKENS.input) return inputDir;
    if (a === LAUNCHER_TOKENS.out) return outDir;
    return a;
  });
  return { ok: true, file: config.launcher.path, args: [...launcherArgs, ...resolved], logical };
}

// Run one command. Resolves with a structured result; never rejects. A stopped run
// settles within killGraceMs even when a descendant that left the process group still
// holds the output pipes. That descendant is outside this process's reach: only the
// launcher's PID namespace ends it.
export function runStage({
  file, args, cwd, env, wallMs, maxOutputBytes = MAX_STAGE_OUTPUT, signal,
  killGraceMs = KILL_GRACE_MS, spawnImpl = nodeSpawn, killGroup = (pid, sig) => process.kill(-pid, sig),
}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const out = { stdout: [], stderr: [], bytes: { stdout: 0, stderr: 0 } };
    let child;
    let settled = false;
    let reason = null;
    let timer = null;
    let grace = null;
    const finish = (extra) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      signal?.removeEventListener?.('abort', onAbort);
      resolve({
        exitCode: null,
        signal: null,
        spawnError: null,
        ...extra,
        stopped: reason,
        wallMs: Date.now() - started,
        stdout: Buffer.concat(out.stdout),
        stderr: Buffer.concat(out.stderr),
      });
    };
    const stop = (why) => {
      if (reason) return;
      reason = why;
      try { if (child?.pid) killGroup(child.pid, 'SIGKILL'); } catch { /* group already gone */ }
      if (child) {
        grace = setTimeout(() => {
          child.stdout?.destroy?.();
          child.stderr?.destroy?.();
          child.unref?.();
          finish({ exitCode: child.exitCode ?? null, signal: child.signalCode ?? null });
        }, killGraceMs);
      }
    };
    const onAbort = () => stop('cancelled');
    if (signal?.aborted) { reason = 'cancelled'; finish({}); return; }
    try {
      child = spawnImpl(file, args, {
        cwd, env, shell: false, detached: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      finish({ spawnError: safeText(error?.code ?? error?.message ?? 'spawn failed') });
      return;
    }
    signal?.addEventListener?.('abort', onAbort, { once: true });
    timer = setTimeout(() => stop('timed_out'), wallMs);
    const collect = (name) => (chunk) => {
      out.bytes[name] += chunk.length;
      if (out.bytes[name] > maxOutputBytes) { stop('output_overflow'); return; }
      out[name].push(chunk);
    };
    child.stdout?.on('data', collect('stdout'));
    child.stderr?.on('data', collect('stderr'));
    child.on('error', (error) => { stop('spawn_error'); finish({ spawnError: safeText(error?.code ?? error?.message) }); });
    child.on('close', (code, sig) => {
      // Reap any remaining members of the group even on a normal exit.
      try { killGroup(child.pid, 'SIGKILL'); } catch { /* already reaped */ }
      finish({ exitCode: code, signal: sig });
    });
  });
}

const tail = (buf, n = 2048) => safeText(buf.subarray(Math.max(0, buf.length - n)).toString('utf8'), n);

export function summarizeStage(stage, result) {
  return {
    stage,
    exitCode: result.exitCode,
    signal: result.signal,
    stopped: result.stopped,
    spawnError: result.spawnError,
    wallMs: result.wallMs,
    stdoutSha256: sha256Hex(result.stdout),
    stderrSha256: sha256Hex(result.stderr),
    stdoutBytes: result.stdout.length,
    stderrBytes: result.stderr.length,
    stderrTail: tail(result.stderr),
  };
}

// Map a stage result to a journal non-pass kind, or null when the stage completed.
// A non-zero native exit is a recorded native outcome, not an infrastructure failure.
export function terminalKind(result) {
  if (result.stopped === 'cancelled') return 'cancelled';
  if (result.stopped === 'timed_out') return 'timed_out';
  if (result.stopped === 'output_overflow') return 'infrastructure_failed';
  if (result.spawnError) return 'infrastructure_failed';
  if (result.exitCode === null) return 'lost_worker';
  return null;
}

// Problems that keep a receipt from standing for the hashed inputs. The receipt states
// its own subject, so each statement is compared with what this host hashed.
function receiptBindingProblems(decoded, inputs) {
  const problems = [];
  const hashed = new Map((inputs ?? []).map((x) => [x.name, x.sha256]));
  const same = (sha, name) => typeof sha === 'string' && sha === hashed.get(name);
  const claim = decoded?.claim;
  if (JSON.stringify(claim?.roots) !== JSON.stringify([SCALAR_FIXTURE.root])) problems.push('receipt names another root');
  if (claim?.expected !== SCALAR_FIXTURE.expected) problems.push('receipt names another expected claim');
  const sources = decoded?.sources ?? [];
  if (sources.length !== 1 || sources[0].relative_path !== 'lib.rs' || !same(sources[0].sha256, 'lib.rs')) {
    problems.push('receipt sources differ from the hashed inputs');
  }
  for (const module of ['Spec', 'Proof']) {
    const found = (decoded?.auditSources ?? []).filter((s) => s.module === module);
    if (found.length !== 1 || !same(found[0].sourceSha256, `${module}.lean`)) problems.push(`receipt ${module} module differs from the hashed inputs`);
  }
  return problems;
}

// Host-side diagnosis. Interprets only facts it can establish: stage exits, receipt
// inspection by the existing reader, and whether inputs or executables changed. It never upgrades
// a native success into an FVA result and never claims qualification.
export function diagnose({
  variant, stages, receipt, inputs, inputsUnchanged, executablesUnchanged, nativeInspectParsed,
}) {
  const notes = [];
  const verify = stages.find((s) => s.stage === 'verify');
  const inspect = stages.find((s) => s.stage === 'inspect');
  const claim = receipt?.decoded?.claim ?? null;
  const status = typeof claim?.status === 'string' ? claim.status : receipt?.failure?.status ?? null;
  if (!inputsUnchanged) notes.push('input snapshot altered during the run');
  if (executablesUnchanged !== true) notes.push('an executable changed during the run or was not rechecked');
  if (!verify) notes.push('verify stage did not run');
  else if (verify.exitCode !== 0) notes.push(`native verify exited ${safeText(verify.exitCode)}`);
  if (!receipt) notes.push('no receipt retained');
  else if (receipt.decision === 'reject') notes.push('receipt rejected by the strict reader');
  if (!inspect) notes.push('native inspect did not run');
  else if (inspect.exitCode !== 0) notes.push(`native inspect exited ${safeText(inspect.exitCode)}`);
  if (inspect && !nativeInspectParsed) notes.push('native inspect output is not strict JSON');

  let finding;
  if (!inputsUnchanged || executablesUnchanged !== true) finding = 'altered-snapshot';
  else if (!verify || verify.exitCode === null) finding = 'incomplete-output';
  else if (variant) {
    // FVA-021: a changed return must never certify zero. A rejection alone is inconclusive.
    if (status === 'selected_unit_verified' || status === 'verified') finding = 'variant-certified-zero';
    else if (status === 'proof_failed') finding = 'variant-rejected-needs-attribution';
    else finding = 'variant-inconclusive';
  } else if (verify.exitCode === 0 && status === 'selected_unit_verified' && inspect?.exitCode === 0 && nativeInspectParsed) {
    const unbound = receiptBindingProblems(receipt.decoded, inputs);
    notes.push(...unbound);
    finding = unbound.length ? 'receipt-subject-mismatch' : 'native-run-completed';
  } else if (status && status !== 'selected_unit_verified') {
    finding = 'native-not-verified';
  } else {
    finding = 'incomplete-output';
  }
  return {
    finding,
    receiptStatus: status ? safeText(status) : null,
    notes,
    wording: finding === 'native-run-completed' ? 'inspection completed' : 'external claim not established',
    promotable: false,
  };
}
