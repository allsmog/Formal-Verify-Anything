import { access, cp, mkdir, readFile, readdir, rm, writeFile, chmod } from 'node:fs/promises';
import { constants } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GuardError, renderStandalone, sha256, sourcePrefix, validateProblem, validateStandalone, validateTactic } from './guard.mjs';
import { assessFinal, compileLean, runProcess } from './compiler.mjs';
import { assertModelImports, MODEL_DIRECTORY, writeModel } from './models.mjs';

// The agent-facing operations behind the MCP server. Each one returns plain JSON.
// The agent proposes; Lean checks; only fva_verify can call a proof VERIFIED.
export const PROJECT_ROOT = path.resolve(process.env.FVA_ROOT ?? fileURLToPath(new URL('../../', import.meta.url)));
export const TOOL_VERSION = 1;
const DEFAULT_HEARTBEATS = 400000;
const CHECK_TIMEOUT_MS = 120000;
const FINAL_TIMEOUT_MS = 180000;
const LEAN = 'leanprover/lean4:v4.24.0';

const exists = file => access(file, constants.F_OK).then(() => true, () => false);
const heartbeatsFrom = value => {
  if (value === undefined) return DEFAULT_HEARTBEATS;
  if (!Number.isSafeInteger(value) || value < 1 || value > 4000000) throw new GuardError('heartbeats must be an integer from 1 to 4000000');
  return value;
};
const indent = body => body.split('\n').map(line => `  ${line}`).join('\n');
const proofText = proof => {
  if (proof === undefined || proof === null || proof === '') return '';
  if (typeof proof !== 'string') throw new GuardError('proof must be a string of tactic lines');
  return validateTactic(proof.replace(/\r\n/gu, '\n').replace(/^\s*by\s*\n/u, '').replace(/\s+$/u, ''));
};

async function scratchFile(root, name) {
  const directory = path.join(root, '.fva', 'mcp');
  await mkdir(directory, { recursive: true });
  return path.join(directory, `${name}-${randomUUID()}.lean`);
}

/** Map Lean positions back to lines of the agent's proof text. */
function locate(diagnostic, prefixLines) {
  const line = diagnostic.start?.line;
  return {
    severity: diagnostic.severity, category: diagnostic.category,
    proofLine: Number.isSafeInteger(line) && line > prefixLines ? line - prefixLines : null,
    column: Number.isSafeInteger(diagnostic.start?.column) ? Math.max(0, diagnostic.start.column - 2) : null,
    message: diagnostic.message.slice(0, 4000),
  };
}

export async function doctor({ root = PROJECT_ROOT } = {}) {
  const checks = [];
  const lean = await runProcess('lean', ['--version'], { cwd: root, timeoutMs: 10000 });
  checks.push({ name: 'Lean 4.24.0', ok: lean.exitCode === 0 && /version 4\.24\.0/u.test(lean.stdout),
    observed: lean.stdout.trim() || lean.launchError,
    remedy: `Install elan, then run: elan toolchain install ${LEAN}` });
  const mathlib = await exists(path.join(root, '.lake/packages/mathlib/.lake/build/lib/lean/Mathlib.olean'));
  checks.push({ name: 'Mathlib build cache', ok: mathlib, remedy: `cd ${root} && lake exe cache get` });
  const bridge = await exists(path.join(root, '.lake/build/lib/lean/FormalVerify/Bridge.olean'));
  checks.push({ name: 'FVA Lean bridge', ok: bridge, remedy: `cd ${root} && lake build` });
  let models = [];
  try {
    models = (await readdir(path.join(root, MODEL_DIRECTORY))).filter(x => x.endsWith('.lean')).map(x => x.slice(0, -5));
  } catch { models = []; }
  const ok = checks.every(check => check.ok);
  return { status: ok ? 'READY' : 'NOT_READY', root, checks: checks.map(c => c.ok ? { name: c.name, ok: true, observed: c.observed } : c),
    models: models.map(name => `FormalVerify.Models.${name}`) };
}

export async function writeModelTool({ name, source }, { root = PROJECT_ROOT } = {}) {
  const result = await writeModel(root, name, source);
  return { status: result.built ? 'BUILT' : 'BUILD_FAILED', module: result.module, path: result.path,
    sha256: result.sha256, messages: result.messages,
    next: result.built ? `Import ${result.module} in a problem, then call fva_check.` : 'Fix the messages and write the model again.' };
}

export async function readModelTool({ name }, { root = PROJECT_ROOT } = {}) {
  const [model] = await assertModelImports(root, [`FormalVerify.Models.${name}`]);
  return { ...model, source: await readFile(path.join(root, model.path), 'utf8') };
}

/** Split Lean's "unsolved goals" message into one pretty-printed goal for each case. */
function unsolvedGoals(message) {
  return message.replace(/^unsolved goals\n?/u, '').split(/\n\n(?=(?:case [^\n]+\n)?[^\n]*(?:⊢| : ))/u).map(x => x.trim()).filter(Boolean);
}

/** Elaborate the statement plus a partial or complete proof, and report the goals that remain. */
export async function check({ problem: input, proof, heartbeats }, { root = PROJECT_ROOT } = {}) {
  const problem = validateProblem(input);
  const models = await assertModelImports(root, problem.imports);
  const body = proofText(proof);
  const budget = heartbeatsFrom(heartbeats);
  const prefix = sourcePrefix(problem, budget);
  const prefixLines = prefix.split('\n').length - 1;
  // Lean reports the goals that a proof leaves open as one "unsolved goals" error at the
  // declaration. Its normal printer is easier for an agent to read than the bridge's full names.
  const source = prefix + indent(body || 'skip') + '\n';
  const file = await scratchFile(root, problem.id);
  let result;
  try {
    await writeFile(file, source, { flag: 'wx' });
    result = await compileLean(root, file, { timeoutMs: CHECK_TIMEOUT_MS });
  } finally { await rm(file, { force: true }); }
  const errors = result.diagnostics.filter(x => x.severity === 'error');
  const warnings = result.diagnostics.filter(x => x.severity === 'warning');
  const openGoals = errors.filter(x => x.category === 'unsolved_goals' && /^unsolved goals/u.test(x.message) &&
    (x.start?.line ?? 0) <= prefixLines);
  const otherErrors = errors.filter(x => !openGoals.includes(x));
  const status = result.timedOut ? 'TIMEOUT' : otherErrors.length ? 'ERROR' : openGoals.length ? 'OPEN'
    : result.exitCode === 0 ? 'CLOSED' : 'ERROR';
  return {
    status, id: problem.id, models: models.map(m => ({ module: m.module, sha256: m.sha256 })),
    goals: status === 'OPEN' ? openGoals.flatMap(x => unsolvedGoals(x.message)) : [],
    errors: otherErrors.map(x => locate(x, prefixLines)).slice(0, 20),
    warnings: warnings.map(x => locate(x, prefixLines)).slice(0, 20),
    next: status === 'CLOSED' ? 'No goals remain. Call fva_verify with the same problem and proof.'
      : status === 'OPEN' ? 'The proof so far is valid. Add tactics for the goals shown.'
      : status === 'TIMEOUT' ? 'Lean ran out of time. Split the proof or raise heartbeats.'
      : 'Read the errors. proofLine counts lines of your proof text from 1.',
    note: 'fva_check is exploration only. A proof counts only after fva_verify accepts it.',
  };
}

/** The final gate: two fresh compilations of the standalone proof and the kernel audit. */
const ROLES = ['property', 'counterexample'];

export async function verify({ problem: input, proof, heartbeats, exportDir, role = 'property' }, { root = PROJECT_ROOT } = {}) {
  if (!ROLES.includes(role)) throw new GuardError('role must be "property" or "counterexample"');
  const problem = validateProblem(input);
  const models = await assertModelImports(root, problem.imports);
  const body = proofText(proof);
  if (!body) throw new GuardError('fva_verify needs a complete proof');
  const budget = heartbeatsFrom(heartbeats);
  const source = renderStandalone(problem, body, budget);
  const guard = validateStandalone(problem, source, budget);
  const receiptDir = path.join(root, '.fva', 'receipts', `${problem.id}-${guard.sourceHash.slice(0, 12)}`);
  await rm(receiptDir, { recursive: true, force: true });
  await mkdir(receiptDir, { recursive: true });
  const proofFile = path.join(receiptDir, `${problem.id}.lean`);
  await writeFile(proofFile, source, { flag: 'wx' });
  await chmod(proofFile, 0o444);
  const checks = [];
  for (const kind of ['final', 'recheck']) {
    // Each check compiles its own read-only copy in a fresh Lean process.
    const copy = await scratchFile(root, `${problem.id}-${kind}`);
    try {
      await writeFile(copy, source, { flag: 'wx', mode: 0o444 });
      const result = await compileLean(root, copy, { timeoutMs: FINAL_TIMEOUT_MS });
      const assessment = assessFinal(result, problem.id);
      checks.push({ kind, exitCode: result.exitCode, accepted: assessment.accepted, reason: assessment.reason,
        audit: assessment.audit, permittedWarnings: assessment.permittedWarnings.map(x => x.message),
        errors: result.diagnostics.filter(x => x.severity === 'error').map(x => x.message.slice(0, 2000)).slice(0, 10) });
    } finally { await rm(copy, { force: true }); }
    if (!checks.at(-1).accepted) break;
  }
  const modelsAfter = await assertModelImports(root, problem.imports);
  const modelsUnchanged = JSON.stringify(models.map(m => m.sha256)) === JSON.stringify(modelsAfter.map(m => m.sha256));
  const verified = checks.length === 2 && checks.every(c => c.accepted) && modelsUnchanged;
  const receipt = {
    schemaVersion: 1, tool: 'fva_verify', toolVersion: TOOL_VERSION, status: verified ? 'VERIFIED' : 'REJECTED',
    id: problem.id, statement: problem.statement, statementHash: guard.statementHash, sourceHash: guard.sourceHash,
    imports: problem.imports, opens: problem.opens, heartbeats: budget, checks, modelsUnchanged,
    models: models.map(m => ({ module: m.module, path: m.path, sha256: m.sha256, reviewed: false })),
    role,
    ...(role === 'counterexample' ? { evidence: 'model-only',
      evidenceNote: 'This proves a counterexample about the model. It is not a confirmed defect until the real code shows the same wrong decision with a harmless input. Record the finding with fva_record_finding.' } : {}),
    trust: 'The kernel checked this proof about the models listed. A person must still review that each model matches the real code.',
    verifiedAt: new Date().toISOString(),
  };
  await writeFile(path.join(receiptDir, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
  // The manifest lets anyone recheck the proof later with: node formal/src/cli.mjs verify problem.json <id>.lean
  await writeFile(path.join(receiptDir, 'problem.json'), JSON.stringify({ id: problem.id, statement: problem.statement,
    imports: problem.imports, opens: problem.opens, statementSha256: guard.statementHash }, null, 2) + '\n');
  let exported = null;
  if (exportDir !== undefined) {
    if (typeof exportDir !== 'string' || !path.isAbsolute(exportDir)) throw new GuardError('exportDir must be an absolute path');
    const destination = path.join(exportDir, problem.id);
    await mkdir(path.join(destination, 'models'), { recursive: true });
    await cp(receiptDir, destination, { recursive: true, force: true });
    for (const model of models) await cp(path.join(root, model.path), path.join(destination, 'models', path.basename(model.path)), { force: true });
    exported = destination;
  }
  return { ...receipt, proofFile: path.relative(root, proofFile), receiptFile: path.relative(root, path.join(receiptDir, 'receipt.json')), exported };
}

/** Run the built-in bounded search. It needs no model account and solves easy goals. */
export async function solve({ problem: input, maxCompilerCalls = 48, timeoutMs = 240000 }, { root = PROJECT_ROOT } = {}) {
  const { solveTheorem } = await import('./engine.mjs');
  const { deterministicProposer } = await import('./proposers.mjs');
  const problem = validateProblem(input);
  await assertModelImports(root, problem.imports);
  const outputDir = path.join(root, '.fva', 'runs', `mcp-${problem.id}-${randomUUID()}`);
  const result = await solveTheorem(problem, { projectRoot: root, outputDir, proposer: deterministicProposer,
    maxCompilerCalls, theoremTimeoutMs: timeoutMs, heartbeats: DEFAULT_HEARTBEATS });
  let proof = null;
  if (result.status === 'SOLVED') {
    const text = await readFile(result.proofFile, 'utf8');
    const prefix = sourcePrefix(problem, DEFAULT_HEARTBEATS);
    proof = text.slice(prefix.length).replace(/\n\n#fva_audit [^\n]+\n$/u, '').split('\n').map(x => x.slice(2)).join('\n');
  }
  return { status: result.status, id: problem.id, failure: result.failure?.reason ?? result.failure ?? null, proof,
    compilerCalls: result.metrics.compilerCalls, runDirectory: path.relative(root, outputDir),
    next: proof ? 'The search passed the final gate. Call fva_verify with this proof to record a receipt.'
      : 'The bounded search failed. That says nothing about truth. Write the proof yourself with fva_check.' };
}

/** Record a security finding and run the filing gate on it. Receipts are resolved against exportDir. */
export async function recordFinding({ finding, exportDir }, { root = PROJECT_ROOT } = {}) {
  if (typeof exportDir !== 'string' || !path.isAbsolute(exportDir)) throw new GuardError('exportDir must be an absolute path');
  const { gateFinding } = await import('./findings.mjs');
  const result = await gateFinding(finding, { baseDir: exportDir });
  const directory = path.join(exportDir, 'findings');
  await mkdir(directory, { recursive: true });
  const file = path.join(directory, `${result.finding.id}.json`);
  await writeFile(file, JSON.stringify({ ...result, gatedAt: new Date().toISOString(), toolVersion: TOOL_VERSION }, null, 2) + '\n');
  return { ...result, file: path.relative(exportDir, file),
    next: result.status === 'FILEABLE' ? 'The finding passed the filing gate. A person still decides whether to report it.'
      : `Held as ${result.classification}. Fix what the reasons name, or report it as what it is (hardening, documentation, configuration note), not as a vulnerability.` };
}

export { sha256 };
