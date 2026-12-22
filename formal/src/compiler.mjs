import { spawn } from 'node:child_process';
import path from 'node:path';
import { OutputExcerpt } from './support.mjs';
import { killOwnedGroup } from './process-group.mjs';
import { leanCommand } from './sandbox.mjs';

export const FINAL_VALIDATION_POLICY = 'lean-kernel-v4-model-replay';

// Match the complete pinned Lean linter diagnostic. Warnings outside this
// specific shape remain disqualifying; substrings never authorize admission.
const unusedVariableWarning = /^unused variable `[^`\r\n]+`\n\nNote: This linter can be disabled with `set_option linter\.unusedVariables false`$/u;

// Linter notes and deprecations. The replay decides whether a proof is right, so the final
// gate for users accepts these and quotes them. The search and the recorded benchmarks keep
// the strict rule they were measured with. `sorry` and unknown warnings are refused by both.
const styleWarning = /(?:This linter can be disabled with `set_option linter\.|\bhas been deprecated\b)/u;
const isStyle = diagnostic => styleWarning.test(diagnostic.message) && !/\bsorry\b/u.test(diagnostic.message);
export function warningDisposition(diagnostic) {
  if (diagnostic?.severity !== 'warning') return null;
  return unusedVariableWarning.test(diagnostic.message)
    ? 'benign_unused_variable' : 'rejected_warning';
}

export async function runProcess(command, args, { cwd, timeoutMs = 10000, maxOutputBytes = 1048576, input, env } = {}) {
  const start = performance.now();
  const stdout = new OutputExcerpt(maxOutputBytes);
  const stderr = new OutputExcerpt(maxOutputBytes);
  return new Promise(resolve => {
    let timedOut = false;
    let launchError = null, release = null;
    const child = spawn(command, args, { cwd, shell: false, detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'], ...(env ? { env } : {}) });
    const timer = setTimeout(() => {
      timedOut = true;
      try { killOwnedGroup(child); } catch (error) { launchError = error.message; }
      // A descendant that left the group can hold the pipes open. Do not wait for it.
      release = setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); finish(null, 'SIGKILL'); }, 2000);
    }, timeoutMs);
    child.stdout.on('data', chunk => stdout.append(chunk));
    child.stderr.on('data', chunk => stderr.append(chunk));
    child.on('error', error => { launchError = error.message; });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    const finish = (exitCode, signal) => {
      clearTimeout(timer);
      clearTimeout(release);
      resolve({ exitCode, signal, timedOut, launchError, stdout: stdout.text, stderr: stderr.text,
        truncated: stdout.truncated || stderr.truncated, elapsedMs: Math.round(performance.now() - start) });
    };
    child.on('close', finish);
  });
}

export function classifyMessage(message) {
  if (/FVA_PROBE_STOP:/.test(message)) return 'probe_stop';
  if (message.startsWith('FVA_BIND_REJECTED:')) return 'statement_binding_mismatch';
  if (/FVA_AUDIT_REJECTED/.test(message)) return 'axiom_audit';
  if (/maximum.*heartbeat|deterministic timeout|maxRecDepth|maximum recursion/i.test(message)) return 'heartbeat_limit';
  if (/unknown tactic|unexpected token|unknown identifier|unknown constant/i.test(message)) return 'unknown_tactic_or_identifier';
  if (/unsolved goals/i.test(message)) return 'unsolved_goals';
  if (/type mismatch|application type mismatch/i.test(message)) return 'type_mismatch';
  if (/assumption.*failed|no applicable|failed to synthesize/i.test(message)) return 'missing_hypothesis_or_instance';
  if (/object file|unknown module|no such file|unknown package/i.test(message)) return 'environment';
  return 'compiler_error';
}

export function parseLeanOutput(stdout) {
  const diagnostics = [], states = [], closed = [], audits = [], unparsed = [];
  for (const line of stdout.split('\n').filter(x => x.trim())) {
    let item;
    try { item = JSON.parse(line); } catch { unparsed.push(line); continue; }
    if (!item || typeof item !== 'object' || Array.isArray(item) || typeof item.data !== 'string' ||
        !['error', 'warning', 'information'].includes(item.severity)) {
      unparsed.push(line); continue;
    }
    const diagnostic = { severity: item.severity, message: item.data, file: item.fileName ?? null,
      start: item.pos ?? null, end: item.endPos ?? null, category: classifyMessage(item.data) };
    diagnostics.push(diagnostic);
    for (const [prefix, destination] of [['FVA_STATE:', states], ['FVA_CLOSED:', closed], ['FVA_AUDIT:', audits]]) {
      if (item.severity === 'information' && item.data.startsWith(prefix)) {
        try {
          const payload = JSON.parse(item.data.slice(prefix.length));
          const object = payload && typeof payload === 'object' && !Array.isArray(payload);
          const node = object && typeof payload.node_id === 'string';
          const valid = prefix === 'FVA_AUDIT:'
            ? object && typeof payload.declaration === 'string' && Array.isArray(payload.axioms) && payload.axioms.every(x => typeof x === 'string')
            : prefix === 'FVA_CLOSED:' ? node
            : node && Array.isArray(payload.goals) && payload.goals.every(g => g && typeof g.target === 'string' &&
                typeof g.targetHead === 'string' && Array.isArray(g.hypotheses) &&
                g.hypotheses.every(h => h && typeof h.name === 'string' && typeof h.type === 'string'));
          if (!valid) throw new Error('Invalid bridge payload');
          destination.push(payload);
        }
        catch { unparsed.push(item.data); }
      }
    }
  }
  return { diagnostics, states, closed, audits, unparsed };
}

/**
 * One fresh, sandboxed Lean process. `exportFile` names where the source's
 * `#fva_export` command writes; its directory is then the only writable one.
 * The result describes what that process printed. It is never a verdict on its
 * own, because the source it compiled may have printed it. See kernel-replay.mjs.
 */
export async function compileLean(projectRoot, sourceFile, { lake, timeoutMs, maxOutputBytes, exportFile } = {}) {
  let launch;
  try {
    launch = await leanCommand(projectRoot, ['--json', '-j1', '-M2048', sourceFile], { lake,
      writable: exportFile ? [path.dirname(exportFile)] : [], env: exportFile ? { FVA_EXPORT_FILE: exportFile } : {} });
  } catch (error) {
    return { exitCode: null, signal: null, timedOut: false, launchError: error.message, failureCode: ['sandbox_unavailable', 'not_prepared'].includes(error.code) ? error.code : 'environment',
      stdout: '', stderr: '', truncated: false, elapsedMs: 0, isolation: null, ...parseLeanOutput('') };
  }
  const raw = await runProcess(launch.command, launch.args, { cwd: projectRoot, env: launch.env, timeoutMs, maxOutputBytes });
  return { ...raw, isolation: launch.isolation, ...parseLeanOutput(raw.stdout) };
}

/** Reasons that say Lean did not judge the proof. They must never be reported as a rejected proof. */
export const UNAVAILABLE_REASONS = Object.freeze(['environment', 'not_prepared', 'sandbox_unavailable', 'stale_build', 'timeout', 'checker_failed']);

export function observationFor(result, targetNodeId, generatedNodeIds) {
  if (result.timedOut || result.launchError || result.truncated || result.unparsed.length || result.stderr.trim())
    return { valid: false, failure: result.timedOut ? 'timeout' : result.launchError ? 'environment' : 'invalid_compiler_output' };
  // Every error must be one of our exact generated sentinels. A message that
  // merely contains the sentinel (or a state printed before an error) is not evidence.
  const errors = result.diagnostics.filter(x => x.severity === 'error');
  const unexpected = errors.filter(x => !generatedNodeIds.some(id => x.message === `FVA_PROBE_STOP:${id}`));
  if (unexpected.length) return { valid: false, failure: unexpected[0].category };
  const matching = result.states.filter(x => x.node_id === targetNodeId);
  if (result.exitCode !== 1 || matching.length !== 1 ||
      !errors.some(x => x.message === `FVA_PROBE_STOP:${targetNodeId}`) || !Array.isArray(matching[0].goals))
    return { valid: false, failure: 'invalid_observation' };
  return { valid: true, goals: matching[0].goals };
}

/**
 * Read what a compilation reported: transport completeness, errors, warnings and
 * the in-process audit. The proof ran in that process, so acceptance here is
 * necessary and never sufficient. `replayProof` decides.
 */
export function assessFinal(result, theoremName, { allowStyle = false } = {}) {
  const audit = result.audits.filter(x => x.version === 1 && x.declaration === theoremName && x.kind === 'theorem' && x.kernel_checked === true && x.passed === true);
  const allowed = new Set(['propext', 'Classical.choice', 'Quot.sound']);
  const warnings = result.diagnostics.filter(x => x.severity === 'warning');
  const permitted = x => warningDisposition(x) === 'benign_unused_variable' || (allowStyle && isStyle(x));
  const permittedWarnings = warnings.filter(permitted);
  const rejectedWarnings = warnings.filter(x => !permitted(x));
  const errors = result.diagnostics.filter(x => x.severity === 'error');
  const details = { policy: FINAL_VALIDATION_POLICY, permittedWarnings, rejectedWarnings };
  const refused = reason => ({ accepted: false, reason, audit: null, ...details });
  if (result.timedOut) return refused('timeout');
  if (result.launchError) return refused(result.failureCode ?? 'environment');
  if (result.truncated || result.unparsed.length || result.stderr.trim()) return refused('invalid_compiler_output');
  if (errors.length) return refused(errors[0].category ?? 'compiler_error');
  if (result.exitCode !== 0) return refused('compiler_exit');
  if (rejectedWarnings.length) return refused('rejected_warning');
  if (audit.length !== 1 || !Array.isArray(audit[0].axioms) || !audit[0].axioms.every(x => allowed.has(x)))
    return refused('axiom_audit');
  return { accepted: true, reason: null, audit: audit[0], ...details };
}

/** Also require the bridge's report that the approved type was bound. Necessary, never sufficient. */
export function assessBoundFinal(result, theoremName, options) {
  const assessment = assessFinal(result, theoremName, options);
  const markers = result.diagnostics.filter(d => d.severity === 'information' && d.message.startsWith('FVA_BOUND:'));
  if (!assessment.accepted) return assessment;
  if (markers.length !== 1 || markers[0].message !== `FVA_BOUND:${theoremName}`) {
    return { ...assessment, accepted: false, reason: 'statement_binding_mismatch', audit: null };
  }
  return { ...assessment, audit: { ...assessment.audit, statementBinding: 'lean-expr-v1' } };
}

/** Backwards-compatible Boolean projection for CLI/recheck consumers. */
export const finalAcceptance = (result, theoremName) => assessFinal(result, theoremName).accepted;
