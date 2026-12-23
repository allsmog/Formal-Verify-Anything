#!/usr/bin/env node
import { realpath, readFile, writeFile, mkdtemp, readdir, rm, access } from 'node:fs/promises';
import { constants } from 'node:fs';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {
  isDefaultAdmittedImport, sha256, validateAllowedModelName,
  validateModelDefinitionSource, validateProblem, boundFinalSource, validateStandalone,
} from './guard.mjs';
import { PROJECT_ROOT, syncWorkspace } from './root.mjs';
import { isMain } from './main.mjs';

const EXPECTED_TOOLCHAIN = 'leanprover/lean4:v4.24.0';
const EXPECTED_MATHLIB = 'f897ebcf72cd16f89ab4577d0c826cd14afaafc7';
const MATHLIB_URL = 'https://github.com/leanprover-community/mathlib4.git';

const HELP = `Formal Verify Anything

Usage:
  node formal/src/cli.mjs setup [--agent claude|codex|other] [--apply]
  node formal/src/cli.mjs prepare
  node formal/src/cli.mjs mcp
  node formal/src/cli.mjs doctor [--proposer claude|codex]
  node formal/src/cli.mjs check-model <provenance.json> [--project DIRECTORY]
  node formal/src/cli.mjs solve <problem-or-dataset.json> [--id ID] [--out DIRECTORY]
      [--allow-model MODULE]
      [--proposer deterministic|claude|codex|command] [--compiler process|worker]
      [--model ID] [--effort LEVEL] [--proposer-command JSON_ARGV] [--model-token-budget N]
      [--max-compiler-calls N] [--max-steps N] [--max-depth N]
      [--timeout-ms N] [--call-timeout-ms N] [--proposer-timeout-ms N]
      [--max-proposal-rounds N] [--heartbeats N]
  node formal/src/cli.mjs verify <problem-or-dataset.json> <proof.lean> [--id ID] [--call-timeout-ms N]
      [--allow-model MODULE]
  node formal/src/cli.mjs gate <finding.json> [--replay]
  node formal/src/cli.mjs witness --decision accept|reject|value|gain [--gain KIND]
      --expect PATTERN [--expect-exit N] [--expect-stderr] --target FILE [--net inherit|loopback-only] [--timeout-ms N]
      [--cwd DIR] [--claim FINDING#CLAIM] -- <command> [args...]
  node formal/src/cli.mjs test-model <comparison.json> --target FILE [--cwd DIR] [--timeout-ms N] -- <command> [args...]
  node formal/src/cli.mjs ledger verify | ledger show <evidenceId> | ledger adopt

solve defaults to deterministic-v2 and fresh Lean processes. Model proposers are
explicit: claude uses the Claude Code CLI (a Claude login or ANTHROPIC_API_KEY) and
codex uses the Codex CLI. Neither silently falls back to another policy.
--effort (claude only) is low, medium, high, xhigh or max.
The worker caches imports for exploration; both final checks remain fresh processes.
A dataset without --id runs all its entries sequentially with a fresh budget each.
--out names a new or empty output directory; complete evidence is retained there.
--allow-model admits one explicit user Lean model module after verifying its
provenance hash and checking that it contains definitions only.
check-model runs a lexical check of a provenance JSON file against its Lean model
and source files. A person must confirm that the model matches the code. Source
paths in the file are relative to --project, by default the folder of the file.
verify matches the original manifest, validates the exact scaffold, compiles an
immutable snapshot in a sandbox and lets a separate kernel replay decide.
prepare downloads the Mathlib build (about 6 GB) and builds the Lean files, once.
doctor checks that Lean, Mathlib, the sandbox and the pins are ready. It installs and
downloads nothing.
With --proposer claude or codex it also checks that CLI and its authentication,
without making a model request. Actual token usage is recorded from the provider
CLI; the token allowance is an admission threshold, not a provider billing cap.

witness runs a reproduction without a shell, records the exact argv, the exit
code and a digest of the output, checks the output against --expect, and seals the
record into the evidence ledger of FVA_ROOT. Run it from your own shell, so your
host approves the command. --net loopback-only lets it
reach only this machine (Linux and macOS). A command that does not start is an
error and is not recorded. Exit 0 when the
run ended with --expect-exit (default 0) and its standard output matched --expect.
--expect-stderr matches standard error instead.

test-model runs a Lean model and the real code on the same boundary and random inputs
and compares the answers. The command reads one JSON object a line, {"function", "args"},
and prints {"value": x} or {"refused": true} for each. The comparison file also lists wrong
versions of each function, and the run must catch them. It exits 0 only for AGREED.
This is testing: nothing is sealed, and agreement covers only the inputs that were tried.

ledger verify checks the length, every link, MAC and digest of the evidence ledger.
ledger adopt seals the length of a ledger made by an older version. Check its
entries first: entries removed before that cannot be detected.

gate runs the filing gate on a finding record (see skills/formal-verify-anything/
security.md). Receipt paths in the record are resolved against the record's
directory, or against its parent when the record is in a findings/ directory
(where fva_record_finding stores it). It exits 0 only for FILEABLE; a HELD
finding exits 1. Only a version-2 finding, which cites sealed evidence, can pass.

setup connects FVA to your agent: it registers the MCP server and installs the
formal-verify-anything skill. Without --apply it only prints the plan.
mcp serves the FVA tools over stdio for an MCP client. The agent writes models and
proofs; fva_verify is the only tool that can call a proof VERIFIED.

Exit codes: 0 = all solved/verified or doctor/check-model checks pass; 1 = unsolved/rejected
or failed check; 2 = malformed input or invocation, or Lean could not run (UNAVAILABLE).

Inspect an experimental receipt offline: inspect-anneal <receipt.json> [--json]
Check a retained worker folder: inspect-anneal-run --run-dir <dir> [--record-sha256 <digest>]
Change review (offline, separate exit contract): demo queue, inspect, compare, contract-diff,
check, explain, replay, export, approve, revoke, doctor --task, gate --base/--head.
Run "node formal/src/cli.mjs help review" for details.
`;

class CliError extends Error {
  constructor(message) { super(message); this.name = 'CliError'; }
}

function parseArguments(argv) {
  if (!argv.length || argv.includes('--help') || argv.includes('-h') || argv[0] === 'help')
    return { command: 'help', positional: [] };
  const [command, ...rest] = argv;
  if (!['doctor', 'check-model', 'solve', 'verify'].includes(command)) throw new CliError(`Unknown command: ${command}`);
  const permitted = command === 'solve'
    ? new Set(['--id', '--out', '--allow-model', '--proposer', '--compiler', '--model', '--effort', '--proposer-command', '--model-token-budget',
      '--max-compiler-calls', '--max-steps', '--max-depth', '--timeout-ms', '--call-timeout-ms',
      '--proposer-timeout-ms', '--max-proposal-rounds', '--heartbeats'])
    : command === 'verify' ? new Set(['--id', '--call-timeout-ms', '--allow-model'])
    : command === 'check-model' ? new Set(['--project']) : new Set(['--proposer']);
  const parsed = { command, positional: [] };
  for (let i = 0; i < rest.length; i++) {
    const word = rest[i];
    if (!word.startsWith('--')) { parsed.positional.push(word); continue; }
    if (!permitted.has(word)) throw new CliError(`Unknown ${command} option: ${word}`);
    if (Object.hasOwn(parsed, word)) throw new CliError(`Repeated option: ${word}`);
    const value = rest[++i];
    if (value === undefined || value.startsWith('--') || !value.length)
      throw new CliError(`Missing value for ${word}`);
    parsed[word] = value;
  }
  const count = { doctor: 0, 'check-model': 1, solve: 1, verify: 2 }[command];
  if (parsed.positional.length !== count)
    throw new CliError(`${command} expects ${count} positional argument${count === 1 ? '' : 's'}; use --help`);
  return parsed;
}

async function loadProblems(filename, allowModel) {
  let document;
  try { document = JSON.parse(await readFile(path.resolve(filename), 'utf8')); }
  catch (error) { throw new CliError(`Cannot read problem JSON: ${error.message}`); }
  const records = Array.isArray(document) ? document
    : document && Array.isArray(document.problems) ? document.problems : [document];
  if (!records.length) throw new CliError('The dataset contains no problems');
  const validateOptions = allowModel ? { allowedModels: [validateAllowedModelName(allowModel)] } : {};
  const problems = records.map(record => validateProblem(record, validateOptions));
  if (new Set(problems.map(problem => problem.id)).size !== problems.length)
    throw new CliError('The dataset contains duplicate theorem identifiers');
  return problems;
}

async function enforceAllowedModelFiles(problems, allowModel) {
  if (!allowModel) return;
  const moduleName = validateAllowedModelName(allowModel);
  for (const problem of problems) {
    if (!problem.imports.includes(moduleName) || isDefaultAdmittedImport(moduleName)) continue;
    const modelPath = problem.provenance?.trustedModelPath;
    const expectedSha = problem.provenance?.trustedModelSha256;
    if (typeof modelPath !== 'string' || !modelPath.trim() ||
        typeof expectedSha !== 'string' || !/^[0-9a-f]{64}$/.test(expectedSha)) {
      throw new CliError(`Problem ${problem.id} uses --allow-model ${moduleName} and requires provenance.trustedModelPath and provenance.trustedModelSha256`);
    }
    if (path.isAbsolute(modelPath)) {
      throw new CliError(`trustedModelPath must be relative to the project root: ${modelPath}`);
    }
    const resolved = path.resolve(PROJECT_ROOT, modelPath);
    if (resolved !== PROJECT_ROOT && !resolved.startsWith(PROJECT_ROOT + path.sep)) {
      throw new CliError(`trustedModelPath escapes the project root: ${modelPath}`);
    }
    const expectedPath = moduleName.split('.').join(path.sep) + '.lean';
    if (path.relative(PROJECT_ROOT, resolved) !== expectedPath ||
        await realpath(resolved) !== path.join(await realpath(PROJECT_ROOT), expectedPath))
      throw new CliError('trustedModelPath must identify exactly the requested local module');
    const source = await readFile(resolved, 'utf8');
    const actualSha = sha256(source);
    if (actualSha !== expectedSha) {
      throw new CliError(`Allowed model SHA-256 mismatch for ${modelPath}: expected ${expectedSha}, got ${actualSha}`);
    }
    validateModelDefinitionSource(source, modelPath);
  }
}

function selectProblems(problems, id) {
  if (id === undefined) return problems;
  const selected = problems.filter(problem => problem.id === id);
  if (selected.length !== 1) throw new CliError(`The original manifest has no unique theorem named ${id}`);
  return selected;
}

async function runtimeModule(name) {
  return import(`./${name}.mjs`);
}

async function doctor(args) {
  if (args['--proposer'] !== undefined && !['claude', 'codex'].includes(args['--proposer']))
    throw new CliError('doctor supports only the optional --proposer claude or --proposer codex check');
  const { runProcess } = await runtimeModule('compiler');
  const ready = await (await runtimeModule('tools')).doctor({ root: PROJECT_ROOT });
  const checks = [...ready.checks];
  for (const command of ['lake']) {
    const result = await runProcess(command, ['--version'], { cwd: PROJECT_ROOT, timeoutMs: 10000 });
    const text = (result.stdout + result.stderr).trim();
    const matches = /Lean version 4\.24\.0(?:\)|\s|$)/.test(text);
    checks.push({ name: `${command} --version`, ok: result.exitCode === 0 && !result.timedOut &&
      !result.launchError && !result.truncated && matches, observed: text || result.launchError || null });
  }
  try {
    const value = (await readFile(path.join(PROJECT_ROOT, 'lean-toolchain'), 'utf8')).trim();
    checks.push({ name: 'lean-toolchain pin', ok: value === EXPECTED_TOOLCHAIN, expected: EXPECTED_TOOLCHAIN, observed: value });
  } catch (error) { checks.push({ name: 'lean-toolchain pin', ok: false, error: error.message }); }
  try {
    const manifest = JSON.parse(await readFile(path.join(PROJECT_ROOT, 'lake-manifest.json'), 'utf8'));
    const entries = manifest.packages?.filter(item => item.name === 'mathlib') ?? [];
    const value = entries[0];
    checks.push({ name: 'mathlib manifest pin', ok: entries.length === 1 && value.rev === EXPECTED_MATHLIB &&
      value.url === MATHLIB_URL, expected: EXPECTED_MATHLIB, observed: value?.rev ?? null, repository: value?.url ?? null });
  } catch (error) { checks.push({ name: 'mathlib manifest pin', ok: false, error: error.message }); }
  if (args['--proposer'] === 'claude') {
    const version = await runProcess('claude', ['--version'], { cwd: PROJECT_ROOT, timeoutMs: 10000, maxOutputBytes: 4096 });
    checks.push({ name: 'Claude Code CLI', ok: version.exitCode === 0 && !version.timedOut && !version.truncated,
      observed: version.stdout.trim() || version.launchError,
      remedy: version.exitCode === 0 ? null : 'Install Claude Code: https://code.claude.com/docs' });
    const auth = await runProcess('claude', ['auth', 'status'], { cwd: PROJECT_ROOT, timeoutMs: 10000, maxOutputBytes: 65536 });
    let status = null;
    try { status = JSON.parse(auth.stdout); } catch { status = null; }
    const signedIn = auth.exitCode === 0 && status?.loggedIn === true;
    const hasKey = typeof process.env.ANTHROPIC_API_KEY === 'string' && process.env.ANTHROPIC_API_KEY.length > 0;
    checks.push({ name: 'Claude authentication', ok: signedIn || hasKey,
      observed: signedIn ? `signed in (${status.authMethod ?? 'unknown method'})` : hasKey ? 'ANTHROPIC_API_KEY is set' : 'not signed in',
      remedy: signedIn || hasKey ? null : 'Run claude auth login, or set ANTHROPIC_API_KEY.' });
  }
  if (args['--proposer'] === 'codex') {
    const version = await runProcess('codex', ['--version'], { cwd: PROJECT_ROOT, timeoutMs: 10000, maxOutputBytes: 4096 });
    checks.push({ name: 'Codex CLI', ok: version.exitCode === 0 && !version.timedOut && !version.truncated,
      observed: version.stdout.trim() || version.launchError });
    const auth = await runProcess('codex', ['login', 'status'], { cwd: PROJECT_ROOT, timeoutMs: 10000, maxOutputBytes: 4096 });
    checks.push({ name: 'Codex authentication', ok: auth.exitCode === 0 && !auth.timedOut && !auth.truncated,
      observed: (auth.stdout + auth.stderr).trim() || auth.launchError });
    const runtimeHome = process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex');
    const writable = await access(runtimeHome, constants.W_OK).then(() => true, () => false);
    checks.push({ name: 'Codex runtime directory writable', ok: writable,
      observed: runtimeHome, remedy: writable ? null : 'Run Codex from an environment with a writable authenticated runtime directory; a writable project alone is insufficient.' });
  }
  const ok = checks.every(check => check.ok);
  console.log(JSON.stringify({ status: ok ? 'READY' : 'NOT_READY', projectRoot: PROJECT_ROOT, checks,
    next: ok ? 'Lean is ready.' : 'Follow the remedy of each check that has ok: false.' }, null, 2));
  return ok ? 0 : 1;
}

async function ensureEmpty(directory) {
  try {
    if ((await readdir(directory)).length) throw new CliError(`Output directory is not empty: ${directory}`);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
}

async function solve(args) {
  const { solveTheorem, DEFAULT_BUDGET } = await runtimeModule('engine');
  const problems = selectProblems(await loadProblems(args.positional[0], args['--allow-model']), args['--id']);
  await enforceAllowedModelFiles(problems, args['--allow-model']);
  const { assertModelImports } = await runtimeModule('models');
  for (const problem of problems) {
    try { await assertModelImports(PROJECT_ROOT, problem.imports ?? []); }
    catch (error) { throw new CliError(error.message); }
  }
  const root = path.resolve(args['--out'] ?? path.join(PROJECT_ROOT, '.fva', 'runs',
    `${problems.length === 1 ? problems[0].id : 'batch'}-${randomUUID()}`));
  await ensureEmpty(root);
  const options = { projectRoot: PROJECT_ROOT };
  if (args['--allow-model']) options.allowedModels = [validateAllowedModelName(args['--allow-model'])];
  const numeric = {
    '--max-compiler-calls': ['maxCompilerCalls', 3], '--max-steps': ['maxSteps', 1], '--max-depth': ['maxDepth', 0],
    '--timeout-ms': ['theoremTimeoutMs', 1], '--call-timeout-ms': ['callTimeoutMs', 1],
    '--max-proposal-rounds': ['maxProposalRounds', 1], '--heartbeats': ['heartbeats', 1],
  };
  const numberOption = (flag, minimum = 0) => {
    const value = args[flag];
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < minimum)
      throw new CliError(`${flag} must be a safe integer at least ${minimum}`);
    return Number(value);
  };
  for (const [flag, [key, minimum]] of Object.entries(numeric))
    if (args[flag] !== undefined) options[key] = numberOption(flag, minimum);
  const provider = args['--proposer'] ?? (args['--proposer-command'] ? 'command' : 'deterministic');
  if (!['deterministic', 'claude', 'codex', 'command'].includes(provider))
    throw new CliError('Unknown proposer; choose deterministic, claude, codex, or command');
  if (args['--model'] !== undefined && !['claude', 'codex'].includes(provider)) throw new CliError('--model requires --proposer claude or codex');
  if (args['--effort'] !== undefined && provider !== 'claude') throw new CliError('--effort requires --proposer claude');
  if (args['--effort'] !== undefined && !['low', 'medium', 'high', 'xhigh', 'max'].includes(args['--effort']))
    throw new CliError('--effort must be low, medium, high, xhigh, or max');
  if (args['--proposer-command'] !== undefined && provider !== 'command') throw new CliError('--proposer-command requires the command proposer');
  if (provider === 'command' && args['--proposer-command'] === undefined) throw new CliError('The command proposer requires --proposer-command JSON_ARGV');
  const compiler = args['--compiler'] ?? 'process';
  if (!['process', 'worker'].includes(compiler)) throw new CliError('Unknown compiler; choose process or worker');
  if (compiler === 'worker') options.explorationSessionFactory = (await runtimeModule('lean-session')).createLeanSession;
  // A Claude turn on a hard goal can think for longer than a Codex turn; both stay bounded.
  const proposerTimeoutMs = args['--proposer-timeout-ms'] === undefined ? (provider === 'claude' ? 120000 : 60000)
    : numberOption('--proposer-timeout-ms', 1);
  if (args['--model-token-budget'] !== undefined) {
    options.maxModelTokens = numberOption('--model-token-budget');
  }
  if (provider === 'claude') {
    options.maxModelTokens ??= 200000;
    if (!options.maxModelTokens) throw new CliError('Claude requires a positive --model-token-budget');
    options.proposer = (await runtimeModule('claude-proposer')).makeClaudeProposer({
      model: args['--model'], effort: args['--effort'], timeoutMs: proposerTimeoutMs });
  }
  if (provider === 'codex') {
    options.maxModelTokens ??= 50000;
    if (!options.maxModelTokens) throw new CliError('Codex requires a positive --model-token-budget');
    options.proposer = (await runtimeModule('codex-proposer')).makeCodexProposer({ model: args['--model'], timeoutMs: proposerTimeoutMs });
  }
  if (args['--proposer-command'] !== undefined) {
    let argv;
    try { argv = JSON.parse(args['--proposer-command']); }
    catch { throw new CliError('--proposer-command must be a JSON argv array, such as ["node","/absolute/proposer.mjs"]'); }
    const { commandProposer } = await runtimeModule('proposers');
    options.proposer = commandProposer(argv, { timeoutMs: proposerTimeoutMs });
  }
  // Say why before a search starts, instead of after each theorem fails.
  const { ok, checks } = await (await runtimeModule('tools')).doctor({ root: PROJECT_ROOT }).then(r => ({ ok: r.status === 'READY', checks: r.checks }));
  if (!ok) throw new CliError(`Lean is not ready. ${checks.filter(c => !c.ok).map(c => `${c.name}: ${c.remedy}`).join(' | ')}`);
  const results = [];
  const providerCleanup = [];
  let explorationCleanupBlocked = false;
  for (const [index, problem] of problems.entries()) {
    const outputDir = problems.length === 1 ? root : path.join(root, problem.id);
    process.stderr.write(`[${index + 1}/${problems.length}] Proving ${problem.id}\n`);
    const result = await solveTheorem(problem, { ...options, outputDir });
    if (typeof result.retryExplorationCleanup === 'function') {
      try { await result.retryExplorationCleanup(); }
      catch (error) {
        result.exploration.cleanup.status = 'failed';
        result.exploration.cleanup.retryError = { message: error.message };
      }
    }
    explorationCleanupBlocked = result.exploration.cleanup.status === 'failed';
    const summary = { id: result.id, status: result.status, failure: result.failure,
      policy: result.policy, metrics: result.metrics, budget: result.budget,
      proofFile: result.proofFile && path.resolve(PROJECT_ROOT, result.proofFile), resultFile: path.join(outputDir, 'result.json'),
      verification: result.verification, exploration: result.exploration };
    results.push(summary);
    process.stderr.write(`${result.id}: ${result.status}${result.failure ? ` (${result.failure})` : ''}\n`);
    if (options.proposer?.retryCleanup) {
      const retried = await options.proposer.retryCleanup();
      providerCleanup.push(...retried);
      if (retried.some(item => item.status === 'failed')) break;
    }
    if (explorationCleanupBlocked) break;
  }
  const solved = results.filter(result => result.status === 'SOLVED').length;
  const complete = solved === problems.length && !explorationCleanupBlocked && !providerCleanup.some(item => item.status === 'failed');
  const summary = { status: complete ? 'SOLVED' : 'INCOMPLETE', solved,
    total: problems.length, attempted: results.length, outputDir: root, provider, compiler, providerCleanup,
    explorationCleanupBlocked, defaultBudget: DEFAULT_BUDGET, results };
  await writeFile(path.join(root, 'summary.json'), JSON.stringify(summary, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify(summary, null, 2));
  return complete ? 0 : 1;
}

async function verify(args) {
  const { compileLean, assessBoundFinal, UNAVAILABLE_REASONS } = await runtimeModule('compiler');
  const { DEFAULT_BUDGET } = await runtimeModule('engine');
  const proofFile = path.resolve(args.positional[1]);
  const source = await readFile(proofFile, 'utf8');
  const suffix = source.match(/\n\n#fva_audit ([A-Za-z_][A-Za-z0-9_']*)\n$/);
  const selected = selectProblems(await loadProblems(args.positional[0], args['--allow-model']), args['--id'] ?? suffix?.[1]);
  if (selected.length !== 1) throw new CliError('Use --id to select the original theorem for verification');
  await enforceAllowedModelFiles(selected, args['--allow-model']);
  const problem = selected[0];
  const budgetLines = [...source.matchAll(/^set_option maxHeartbeats ([1-9]\d*)$/gm)];
  let heartbeats, guard;
  try {
    if (budgetLines.length !== 1 || !Number.isSafeInteger(Number(budgetLines[0][1])))
      throw new CliError('The proof must contain one positive, safe heartbeat budget in its fixed scaffold');
    heartbeats = Number(budgetLines[0][1]);
    guard = validateStandalone(problem, source, heartbeats);
    guard.models = await (await runtimeModule('models')).assertModelImports(PROJECT_ROOT, problem.imports ?? []);
  } catch (error) {
    if (error.code !== 'guard_rejected' && !(error instanceof CliError)) throw error;
    console.log(JSON.stringify({ status: 'REJECTED', id: problem.id, proofFile,
      reason: error.message, compilerCalled: false }, null, 2));
    return 1;
  }
  const directory = await mkdtemp(path.join(os.tmpdir(), 'fva-verify-'));
  const { replayProof } = await runtimeModule('kernel-replay');
  let result, assessment, replayed = null;
  try {
    const snapshot = path.join(directory, `${problem.id}.lean`);
    await writeFile(snapshot, boundFinalSource(problem, source, heartbeats), { flag: 'wx', mode: 0o444 });
    const timeoutMs = args['--call-timeout-ms'] === undefined ? DEFAULT_BUDGET.callTimeoutMs : Number(args['--call-timeout-ms']);
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new CliError('--call-timeout-ms must be a positive integer');
    // The proof can write only to this directory, so it cannot touch the snapshot beside it.
    const exportFile = path.join(await mkdtemp(path.join(directory, 'out-')), 'proof.txt');
    result = await compileLean(PROJECT_ROOT, snapshot, { timeoutMs, exportFile });
    assessment = assessBoundFinal(result, problem.id, { allowStyle: true });
    if (assessment.accepted) replayed = await replayProof(PROJECT_ROOT, { problem, heartbeats, exportFile }, { timeoutMs });
  } finally { await rm(directory, { recursive: true, force: true }); }
  const unchanged = await readFile(proofFile, 'utf8').then(text => text === source, () => false);
  const verified = unchanged && assessment.accepted && replayed?.accepted === true;
  const { replayWarnings } = await runtimeModule('kernel-replay');
  const warnings = replayWarnings(replayed);
  const reason = assessment.accepted ? replayed?.reason : assessment.reason;
  const unavailable = !verified && UNAVAILABLE_REASONS.includes(reason);
  console.log(JSON.stringify({ status: verified ? 'VERIFIED' : unavailable ? 'UNAVAILABLE' : 'REJECTED', id: problem.id,
    ...(unavailable ? { unavailable: `Lean did not judge this proof: ${result.launchError ?? replayed?.detail ?? reason}. ${reason === 'timeout' ? 'Free some memory, then verify again.' : 'Run doctor.'}` } : {}),
    ...(warnings.length ? { warnings } : {}),
    proofFile, ...guard, heartbeats, fileUnchanged: unchanged, exitCode: result.exitCode,
    timedOut: result.timedOut, launchError: result.launchError, truncated: result.truncated,
    assessment, replay: replayed,
    diagnostics: result.diagnostics, unparsed: result.unparsed, stderr: result.stderr }, null, 2));
  return verified ? 0 : unavailable ? 2 : 1;
}

async function gateV2(finding, fvaRoot, replayFlag) {
  const { openLedger } = await runtimeModule('ledger');
  const { gateFindingV2 } = await runtimeModule('claims');
  const ledger = await openLedger(fvaRoot);
  const result = await gateFindingV2(finding, ledger);
  if (replayFlag) {
    const { replay } = await runtimeModule('witness');
    const runs = Object.values(result.claims).flatMap(c => c.evidence).filter(e => e.qualifies).map(e => e.id);
    result.replays = [];
    for (const id of [...new Set(runs)]) {
      const got = await ledger.get(id);
      if (got.ok && got.record.predicateType === 'fva.reproduction') result.replays.push(await replay(got.record));
    }
    const failed = result.replays.filter(r => !r.matched);
    if (failed.length) { result.fileableAs = null; result.readiness.push(`replay: ${failed.length} reproduction(s) no longer match`); }
  }
  console.log(JSON.stringify(result, null, 2));
  return result.fileableAs ? 0 : 1;
}

async function witnessCommand(args, fvaRoot) {
  const split = args.indexOf('--');
  if (split < 0) throw new CliError('witness needs -- before the command');
  const flags = args.slice(0, split), argv = args.slice(split + 1);
  const known = new Set(['--decision', '--gain', '--expect', '--target', '--net', '--timeout-ms', '--cwd', '--claim', '--expect-exit']);
  const options = {};
  const stderrAt = flags.indexOf('--expect-stderr');
  if (stderrAt >= 0) flags.splice(stderrAt, 1);
  for (let i = 0; i < flags.length; i += 2) {
    if (!known.has(flags[i]) || flags[i + 1] === undefined) throw new CliError(`Unknown or incomplete witness option: ${flags[i]}`);
    options[flags[i]] = flags[i + 1];
  }
  const { witness } = await runtimeModule('witness');
  const { openLedger } = await runtimeModule('ledger');
  const timeout = options['--timeout-ms'] === undefined ? 120000 : Number(options['--timeout-ms']);
  const record = await witness({ argv, cwd: path.resolve(options['--cwd'] ?? process.cwd()), expect: options['--expect'],
    decision: options['--decision'], gain: options['--gain'], target: options['--target'] && path.resolve(options['--target']),
    network: options['--net'] ?? 'inherit', timeoutMs: timeout,
    expectExit: options['--expect-exit'] === undefined ? 0 : Number(options['--expect-exit']), expectStderr: stderrAt >= 0, claimRef: options['--claim'] ?? null });
  await (await openLedger(fvaRoot, { create: true })).append(record);
  const p = record.payload;
  console.log(JSON.stringify({ status: 'RECORDED', evidenceId: record.evidenceId, matched: p.matched, confidence: record.confidence,
    exitCode: p.exitCode, timedOut: p.timedOut, isolation: record.environment.isolation, stdoutHead: p.stdoutHead.slice(0, 1000),
    stderrHead: p.stderrHead.slice(0, 1000) }, null, 2));
  return p.matched ? 0 : 1;
}

async function testModelCommand(args, fvaRoot) {
  const split = args.indexOf('--');
  if (split < 0) throw new CliError('test-model needs -- before the command');
  const [file, ...flags] = args.slice(0, split);
  if (!file || file.startsWith('--')) throw new CliError('test-model expects one comparison.json');
  const options = {};
  for (let i = 0; i < flags.length; i += 2) {
    if (!['--target', '--cwd', '--timeout-ms'].includes(flags[i]) || flags[i + 1] === undefined) throw new CliError(`Unknown or incomplete test-model option: ${flags[i]}`);
    options[flags[i]] = flags[i + 1];
  }
  let comparison;
  try { comparison = JSON.parse(await readFile(path.resolve(file), 'utf8')); }
  catch (error) { throw new CliError(`cannot read ${file}: ${error.message}`); }
  const { conformance } = await runtimeModule('conformance');
  const report = await conformance({ comparison, argv: args.slice(split + 1), cwd: path.resolve(options['--cwd'] ?? process.cwd()),
    target: options['--target'] && path.resolve(options['--target']),
    ...(options['--timeout-ms'] === undefined ? {} : { timeoutMs: Number(options['--timeout-ms']) }) }, { root: fvaRoot });
  console.log(JSON.stringify(report, null, 2));
  return report.status === 'AGREED' ? 0 : 1;
}

async function ledgerCommand(args, fvaRoot) {
  const { openLedger } = await runtimeModule('ledger');
  const known = (['verify', 'adopt'].includes(args[0]) && args.length === 1) || (args[0] === 'show' && args.length === 2);
  if (!known) throw new CliError('ledger takes: verify | show <evidenceId> | adopt');
  let ledger;
  try { ledger = await openLedger(fvaRoot); }
  catch (error) {
    if (error.code !== 'empty_ledger') throw error;
    console.log(JSON.stringify({ status: 'EMPTY', message: error.message }, null, 2));
    return args[0] === 'show' ? 1 : 0;
  }
  if (args[0] === 'verify' && args.length === 1) {
    const result = await ledger.verify();
    console.log(JSON.stringify({ status: result.ok ? 'INTACT' : 'DAMAGED', ...result }, null, 2));
    return result.ok ? 0 : 1;
  }
  if (args[0] === 'show' && args.length === 2) {
    const got = await ledger.get(args[1]);
    console.log(JSON.stringify(got.ok ? { status: 'FOUND', record: got.record, seq: got.entry.seq } : { status: 'NOT_VALID', reason: got.reason }, null, 2));
    return got.ok ? 0 : 1;
  }
  if (args[0] === 'adopt' && args.length === 1) {
    console.log(JSON.stringify(await ledger.adopt(), null, 2));
    return 0;
  }
  throw new CliError('ledger takes: verify | show <evidenceId> | adopt');
}

/** The only command that downloads. Lake and Lean print their own progress. */
async function prepare() {
  const { spawn } = await import('node:child_process');
  const { managed } = await syncWorkspace(PROJECT_ROOT);
  if (managed) process.stderr.write(`Using the FVA workspace ${PROJECT_ROOT}\n`);
  for (const args of [['exe', 'cache', 'get'], ['build']]) {
    process.stderr.write(`Running: lake ${args.join(' ')}\n`);
    const code = await new Promise(resolve => {
      const child = spawn('lake', args, { cwd: PROJECT_ROOT, stdio: ['ignore', 2, 2] });
      child.on('error', error => { process.stderr.write(`Could not start lake: ${error.message}. Install elan first: https://github.com/leanprover/elan\n`); resolve(127); });
      child.on('close', resolve);
    });
    if (code !== 0) throw new CliError(`lake ${args.join(' ')} failed (exit ${code}). Fix the message above, then run prepare again.`);
  }
  return doctor({});
}

async function checkModel(args) {
  const { checkModelProvenance } = await runtimeModule('provenance');
  const report = await checkModelProvenance(args.positional[0], { projectRoot: PROJECT_ROOT, cwd: process.cwd(),
    ...(args['--project'] === undefined ? {} : { sourceBase: path.resolve(args['--project']) }) });
  console.log(JSON.stringify(report, null, 2));
  return report.ok ? 0 : 1;
}

export async function main(argv = process.argv.slice(2)) {
  if (argv[0] === '--version') {
    if (argv.length > 2 || argv.length === 2 && argv[1] !== '--json') throw new CliError('Usage: --version [--json]');
    const { default: m } = await import('../release.json', { with: { type: 'json' } });
    console.log(argv.length === 2 ? JSON.stringify(m)
      : ['FVA', m.product, m.channel, m.protocols.cli, m.protocols.bundle].join(' '));
    return 0;
  }
  // Every command answers --help. Words after `--` belong to the witnessed command.
  const own = argv.slice(0, argv.includes('--') ? argv.indexOf('--') : argv.length);
  if (['setup', 'prepare', 'gate', 'witness', 'test-model', 'ledger', 'mcp', 'inspect-anneal', 'inspect-anneal-run'].includes(argv[0]) &&
      (own.includes('--help') || own.includes('-h')) && !own.includes('--base') && !own.includes('--head')) {
    process.stdout.write(HELP);
    return 0;
  }
  if (argv[0] === 'inspect-anneal-run') {
    const postflight = await import('../scripts/anneal-postflight.mjs');
    return postflight.main(argv.slice(1));
  }
  if (argv[0] === 'inspect-anneal') {
    if (!argv[1] || argv[1].startsWith('-') || argv.length > 3 || (argv[2] && argv[2] !== '--json'))
      throw new CliError('Usage: inspect-anneal <receipt.json> [--json]');
    const { inspectAnneal } = await import('./providers/anneal/read.mjs');
    const report = await inspectAnneal(argv[1]);
    const { kind, decision, presentation, findings, input } = report;
    if (argv[2]) console.log(JSON.stringify({ kind, decision, presentation, findings, sha256: input.sha256, admitted: false }));
    else {
      console.log(presentation.headline);
      console.log('Capture SHA256', presentation.compilerCapture?.captureSha256 ?? 'unavailable');
      console.log('No local verification. No deployment or whole-program claim.');
      for (const item of findings.slice(0, 8)) console.log(item.code, item.message);
    }
    return decision === 'reject' ? 64 : 2;
  }
  // Review commands (demo, inspect, compare, check, explain, replay, export,
  // approve, revoke, doctor --task, gate --base/--head) use their own exit contract.
  const review = await import('./review/cli.mjs');
  if (review.isReviewInvocation(argv)) return review.runReviewCli(argv);
  if (argv[0] === 'help' && argv[1] === 'review') { process.stdout.write(review.REVIEW_HELP); return 0; }
  if (argv[0] === 'mcp') {
    if (argv.length !== 1) throw new CliError('mcp takes no options');
    await (await runtimeModule('mcp-server')).serve();
    return new Promise(() => {});
  }
  if (argv[0] === 'setup') {
    const rest = argv.slice(1);
    let agent = 'claude', apply = false;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--apply') apply = true;
      else if (rest[i] === '--agent' && rest[i + 1]) agent = rest[++i];
      else throw new CliError(rest[i] === '--agent' ? 'Missing value for --agent: claude, codex, or other' : `Unknown setup option: ${rest[i]}`);
    }
    if (!['claude', 'codex', 'other'].includes(agent)) throw new CliError('--agent must be claude, codex, or other');
    const report = await (await runtimeModule('setup')).setup({ agent, apply });
    console.log(JSON.stringify(report, null, 2));
    return ['PLANNED', 'APPLIED'].includes(report.status) ? 0 : 1;
  }
  if (argv[0] === 'prepare') {
    if (argv.length > 1) throw new CliError('prepare takes no arguments');
    return prepare();
  }
  const fvaRoot = PROJECT_ROOT;
  if (argv[0] === 'witness') return witnessCommand(argv.slice(1), fvaRoot);
  if (argv[0] === 'test-model') return testModelCommand(argv.slice(1), fvaRoot);
  if (argv[0] === 'ledger') return ledgerCommand(argv.slice(1), fvaRoot);
  if (argv[0] === 'gate') {
    const replayFlag = argv.includes('--replay');
    const rest = argv.slice(1).filter(word => word !== '--replay');
    if (rest.length !== 1) throw new CliError('gate expects one finding.json');
    const file = path.resolve(rest[0]);
    let finding;
    try { finding = JSON.parse(await readFile(file, 'utf8')); }
    catch (error) { throw new CliError(`cannot read ${rest[0]}: ${error.message}`); }
    if (finding === null || typeof finding !== 'object' || Array.isArray(finding)) throw new CliError(`${rest[0]} must hold one finding object`);
    const input = finding.finding ?? finding;
    if (input?.schemaVersion === 2) return gateV2(input, fvaRoot, replayFlag);
    if (replayFlag) throw new CliError('--replay needs a version-2 finding');
    const { gateFinding } = await runtimeModule('findings');
    // fva_record_finding resolves receipts against exportDir and stores the record in
    // <exportDir>/findings/, so a record in a findings/ folder resolves against its parent.
    const directory = path.dirname(file);
    const baseDir = path.basename(directory) === 'findings' ? path.dirname(directory) : directory;
    const result = await gateFinding(finding.finding ?? finding, { baseDir });
    console.log(JSON.stringify(result, null, 2));
    return 1;
  }
  const args = parseArguments(argv);
  if (args.command === 'help') { process.stdout.write(HELP); return 0; }
  if (args.command === 'doctor') return doctor(args);
  if (args.command === 'check-model') return checkModel(args);
  if (args.command === 'solve') return solve(args);
  return verify(args);
}

if (isMain(import.meta.url)) {
  main().then(code => { process.exitCode = code; }).catch(error => {
    process.stderr.write(JSON.stringify({ status: 'ERROR', code: error.code ?? 'invalid_invocation', message: error.message }) + '\n');
    process.exitCode = 2;
  });
}
