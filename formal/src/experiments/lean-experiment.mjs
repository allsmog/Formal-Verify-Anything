// Offline paired Lean search experiment (FVA-043, FVA-044, FVA-045, FVA-061).
//
// Each arm runs the unchanged engine (solveTheorem) on the same tasks with an
// identical, digested budget. Exploration goes through a partitioned session
// pool; final admission is the engine's own two fresh compiler calls through
// assessBoundFinal, here served by a deterministic offline stand-in. Charged calls
// include every failed attempt and both final calls; a lint repair arm
// reserves its two extra calls inside the same cap. Solved proofs can be
// exported and replayed through the existing bundle and replay modules.
// No live model, network or credential is used anywhere in this module.
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_BUDGET, SYNTHETIC_POLICY, solveTheorem } from '../engine.mjs';
import { validateProblem } from '../guard.mjs';
import { sha256Hex } from '../providers/lean.mjs';
import { exportLeanBundle } from '../receipts/lean-bundle.mjs';
import { replayLeanBundle } from '../receipts/lean-replay.mjs';
import { canonicalDigest } from '../support.mjs';
import { DEFAULT_PREFIX_LENGTH, parseArm, proposerForArm } from './lean-arms.mjs';
import { BUILTIN_SUITE, suiteDigest } from './lean-fixtures.mjs';
import { LINT_REPAIR_CALLS, lintRepairFromEngineResult } from './lean-lint-repair.mjs';
import { createOfflineCompile, createOfflineSession, installOfflineProject, offlineReplay, validateCostModel, validateWorlds } from './lean-offline-world.mjs';
import { DEFAULT_RETRIEVAL_K, createScopedRetriever, runRetrievalBenchmark } from './lean-retrieval.mjs';
import { createSessionPool, summarizeReuse } from './lean-session-pool.mjs';

export const EXPERIMENT_SCHEMA = 'fva.lean-search-experiment/1';
export const REUSE_MODES = Object.freeze(['suspend', 'retain']);
export const DEFAULT_EXPERIMENT_BUDGET = Object.freeze({
  ...DEFAULT_BUDGET, maxCompilerCalls: 12, maxSteps: 32, maxProposalRounds: 2, maxDepth: 4, theoremTimeoutMs: 120_000, maxModelTokens: 1000,
});
export const EXPERIMENT_LIMITATIONS = Object.freeze([
  'Offline mode only: compiler outcomes come from synthetic fixture worlds, not Lean. Results exercise the harness and are not evidence about real search performance.',
  'The scripted model is a fixture with declared token counts. No live provider is called, so token figures are not provider measurements.',
  'Simulated warm and cold costs and resident bytes come from the suite cost model. Peak memory of real sessions is not measured here.',
  'Wall-clock figures depend on the host and are excluded from the deterministic digest.',
  'Replay uses a manifest digest computed by the same process, so it shows bundle round-trip integrity and fresh acceptance, not provenance.',
  'Recognized lint message shapes must be confirmed against the pinned toolchain before results from real Lean runs are interpreted.',
]);
const VOLATILE_KEYS = new Set(['wallMs', 'projectId', 'key', 'partitionKey']);

export class ExperimentError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ExperimentError';
    this.code = code;
  }
}

/** Validate a complete engine budget. Every arm receives exactly this object. */
export function validateExperimentBudget(input = {}, { lint = false } = {}) {
  const budget = { ...DEFAULT_EXPERIMENT_BUDGET, ...input };
  for (const key of Object.keys(DEFAULT_BUDGET)) {
    const floor = ['maxModelTokens', 'maxDepth'].includes(key) ? 0 : 1;
    if (!Number.isSafeInteger(budget[key]) || budget[key] < floor) throw new ExperimentError('invalid_budget', `Invalid budget ${key}`);
  }
  for (const key of Object.keys(budget))
    if (!Object.hasOwn(DEFAULT_BUDGET, key)) throw new ExperimentError('invalid_budget', `Unknown budget field ${key}`);
  const floor = 3 + (lint ? LINT_REPAIR_CALLS : 0);
  if (budget.maxCompilerCalls < floor) throw new ExperimentError('invalid_budget', `maxCompilerCalls must be at least ${floor} for these arms`);
  return Object.freeze(budget);
}

function prepareSuite(suite, only) {
  if (!suite || !Array.isArray(suite.tasks) || !suite.tasks.length) throw new ExperimentError('invalid_suite', 'A suite with tasks is required');
  const worlds = validateWorlds(suite.tasks.map(task => task.world));
  const ids = new Set();
  for (const task of suite.tasks) {
    const problem = validateProblem(task.problem);
    if (ids.has(problem.id)) throw new ExperimentError('invalid_suite', `Duplicate task ${problem.id}`);
    ids.add(problem.id);
    if (worlds[problem.id]?.theorem !== problem.id) throw new ExperimentError('invalid_suite', `Task ${problem.id} has no matching world`);
  }
  if (only !== null) {
    if (!Array.isArray(only) || !only.length) throw new ExperimentError('invalid_suite', 'only must list at least one task');
    for (const id of only) if (!ids.has(id)) throw new ExperimentError('invalid_suite', `Unknown task ${id}`);
  }
  const tasks = only === null ? suite.tasks : suite.tasks.filter(task => only.includes(task.problem.id));
  return { worlds, tasks, costModel: validateCostModel(suite.costModel) };
}

const countKinds = (attempts, kinds) => attempts.filter(a => kinds.includes(a.kind)).length;

function retrievalLog(result) {
  const entries = result.proposerCalls.map(call => call.metadata?.retrieval).filter(Boolean);
  if (!entries.length) return null;
  return {
    calls: entries.length,
    premiseIds: [...new Set(entries.flatMap(entry => entry.premiseIds))],
    comparisons: entries.reduce((sum, entry) => sum + entry.cost.comparisons, 0),
    tokenOps: entries.reduce((sum, entry) => sum + entry.cost.tokenOps, 0),
  };
}

async function replaySolved({ root, task, source, heartbeats, compile, scratchParent }) {
  const before = compile.calls.length;
  const bundleDir = path.join(root, 'bundles', task.problem.id);
  try {
    const exported = await exportLeanBundle(bundleDir, { problem: task.problem, source, heartbeats, projectRoot: root });
    const receipt = await replayLeanBundle({ bundleDir, trustedManifestSha256: exported.manifestSha256, trustedProblems: [task.problem],
      heartbeats, projectRoot: root, compile, replay: offlineReplay, scratchParent });
    return { status: receipt.status, reason: receipt.reason, manifestSha256: exported.manifestSha256, compilerCalls: compile.calls.length - before };
  } catch (error) {
    return { status: 'UNAVAILABLE', reason: error?.code ?? 'export_failed', message: String(error?.message ?? error), compilerCalls: compile.calls.length - before };
  }
}

async function runTask({ arm, task, budget, root, pool, jobId, compile, prefixLength, retrievalK, index, replay, scratchParent }) {
  const problem = task.problem;
  // The guard's defaults define the rendered imports, so identity comes from the validated record.
  const imports = [...validateProblem(problem).imports];
  const engineBudget = arm.lintRetry ? { ...budget, maxCompilerCalls: budget.maxCompilerCalls - LINT_REPAIR_CALLS } : { ...budget };
  const retriever = arm.retrieval && task.retrieval
    ? createScopedRetriever(index, { ...task.retrieval.context, theorem: problem.id, imports }, { k: retrievalK })
    : null;
  const proposer = proposerForArm(arm, { prefixLength, script: task.script ?? null, retriever });
  const session = pool.acquire({ jobId, imports });
  const started = performance.now();
  const result = await solveTheorem(problem, { ...engineBudget, projectRoot: root, outputDir: path.join(root, 'runs', problem.id),
    proposer, explorationSession: session, syntheticFinal: { compile, replay: offlineReplay } });
  let solvedBy = result.status === 'SOLVED' ? 'search' : null;
  let source = solvedBy ? await readFile(path.resolve(root, result.proofFile), 'utf8') : null;
  let repair = null;
  if (!solvedBy && arm.lintRetry) {
    if (performance.now() - started >= budget.theoremTimeoutMs) {
      repair = { status: 'NOT_ATTEMPTED', reason: 'theorem_timeout', chargedCompilerCalls: 0 };
    } else {
      repair = await lintRepairFromEngineResult(result, { problem, heartbeats: budget.heartbeats, projectRoot: root,
        remainingCalls: budget.maxCompilerCalls - result.metrics.compilerCalls, compile, replay: offlineReplay, scratchParent, timeoutMs: budget.callTimeoutMs });
    }
    if (repair.status === 'ADMITTED') { solvedBy = 'lint_repair'; source = repair.source; }
  }
  const wallMs = Math.round(performance.now() - started);
  const repairCalls = repair?.chargedCompilerCalls ?? 0;
  const chargedCalls = result.metrics.compilerCalls + repairCalls;
  if (chargedCalls > budget.maxCompilerCalls)
    throw new ExperimentError('budget_invariant', `${arm.name}/${problem.id} charged ${chargedCalls} calls over a cap of ${budget.maxCompilerCalls}`);
  const rejected = result.finalCandidates.filter(c => c.status === 'REJECTED');
  const row = {
    id: problem.id,
    status: solvedBy ? 'SOLVED' : 'FAILED',
    solvedBy,
    failure: solvedBy ? null : repair && !['NOT_ATTEMPTED'].includes(repair.status) ? `lint_repair_${repair.reason}` : result.failure,
    engineFailure: result.failure,
    engineCompilerCallCap: engineBudget.maxCompilerCalls,
    charged: {
      compilerCalls: chargedCalls, engineCompilerCalls: result.metrics.compilerCalls, repairCompilerCalls: repairCalls,
      explorationCalls: countKinds(result.attempts, ['state', 'candidate']),
      finalCalls: countKinds(result.attempts, ['final', 'recheck']) + repairCalls,
      modelTokens: result.metrics.modelTokens, modelUsageComplete: result.metrics.modelUsageComplete,
      steps: result.metrics.steps, proposerCalls: result.metrics.proposerCalls,
    },
    failures: {
      prunedBranches: result.tree.branches.filter(b => b.status === 'PRUNED').length,
      rejectedFinalCandidates: rejected.length,
      rejectedFinalCalls: rejected.reduce((sum, c) => sum + (c.evidenceIds?.length ?? 0), 0),
    },
    finalCandidates: result.finalCandidates.map(c => ({ id: c.id, status: c.status, reason: c.reason ?? null })),
    policy: result.policy,
    validationPolicy: result.validationPolicy,
    proofSha256: source ? sha256Hex(source) : null,
    lintRepair: repair ? (({ source: _omit, ...rest }) => rest)(repair) : null,
    retrieval: retrievalLog(result),
    replay: null,
    wallMs,
  };
  if (replay && source) row.replay = await replaySolved({ root, task, source, heartbeats: budget.heartbeats, compile, scratchParent });
  return row;
}

function totalsFor(rows) {
  const sum = pick => rows.reduce((total, row) => total + pick(row), 0);
  const replayCounts = {};
  for (const row of rows) if (row.replay) replayCounts[row.replay.status] = (replayCounts[row.replay.status] ?? 0) + 1;
  return {
    tasks: rows.length,
    solved: rows.filter(r => r.status === 'SOLVED').length,
    solvedBySearch: rows.filter(r => r.solvedBy === 'search').length,
    solvedByLintRepair: rows.filter(r => r.solvedBy === 'lint_repair').length,
    compilerCalls: sum(r => r.charged.compilerCalls),
    finalCalls: sum(r => r.charged.finalCalls),
    repairCompilerCalls: sum(r => r.charged.repairCompilerCalls),
    prunedBranches: sum(r => r.failures.prunedBranches),
    rejectedFinalCandidates: sum(r => r.failures.rejectedFinalCandidates),
    rejectedFinalCalls: sum(r => r.failures.rejectedFinalCalls),
    modelTokens: rows.every(r => r.charged.modelTokens !== null) ? sum(r => r.charged.modelTokens) : null,
    steps: sum(r => r.charged.steps),
    wallMs: sum(r => r.wallMs),
    replay: Object.keys(replayCounts).length ? replayCounts : null,
  };
}

async function runArm({ arm, tasks, worlds, costModel, budget, reuse, runId, scratchParent, keep, onTask, ...rest }) {
  const root = await mkdtemp(path.join(scratchParent, `fva-lean-exp-${arm.name.replaceAll('+', '-')}-`));
  try {
    await installOfflineProject(root);
    const toolchain = (await readFile(path.join(root, 'lean-toolchain'), 'utf8')).trim();
    const compile = createOfflineCompile(worlds);
    const pool = createSessionPool({ projectRoot: root, toolchain, retainAcrossFinal: reuse === 'retain',
      factory: () => createOfflineSession({ worlds, costModel }) });
    const jobId = `${runId}:${arm.name}`;
    const rows = [];
    try {
      for (const task of tasks) {
        const row = await runTask({ arm, task, budget, root, pool, jobId, compile, scratchParent, ...rest });
        rows.push(row);
        onTask?.(arm.name, row);
      }
    } finally {
      await pool.close();
    }
    const reuseReport = pool.report();
    return { arm: arm.name, lintRetry: arm.lintRetry, retrieval: arm.retrieval, rows, totals: totalsFor(rows),
      reuse: { ...reuseReport, summary: summarizeReuse(reuseReport) }, ...(keep ? { root } : {}) };
  } finally {
    if (!keep) await rm(root, { recursive: true, force: true });
  }
}

/** Paired per-task comparison of one treatment arm against the baseline. Counts only; no significance test. */
export function pairedComparison(baseline, treatment) {
  const byId = new Map(treatment.rows.map(row => [row.id, row]));
  const counts = { bothSolved: 0, baselineOnly: 0, treatmentOnly: 0, neither: 0 };
  const tasks = baseline.rows.map(b => {
    const t = byId.get(b.id);
    if (!t) throw new ExperimentError('unpaired_task', `Task ${b.id} is missing from ${treatment.arm}`);
    const bs = b.status === 'SOLVED';
    const ts = t.status === 'SOLVED';
    const outcome = bs && ts ? 'bothSolved' : bs ? 'baselineOnly' : ts ? 'treatmentOnly' : 'neither';
    counts[outcome]++;
    return { id: b.id, outcome, baseline: b.status, treatment: t.status,
      compilerCallsDelta: t.charged.compilerCalls - b.charged.compilerCalls,
      modelTokensDelta: t.charged.modelTokens === null || b.charged.modelTokens === null ? null : t.charged.modelTokens - b.charged.modelTokens };
  });
  return {
    baseline: baseline.arm, treatment: treatment.arm, ...counts, discordant: counts.baselineOnly + counts.treatmentOnly,
    totals: {
      solved: { baseline: baseline.totals.solved, treatment: treatment.totals.solved },
      compilerCalls: { baseline: baseline.totals.compilerCalls, treatment: treatment.totals.compilerCalls },
      modelTokens: { baseline: baseline.totals.modelTokens, treatment: treatment.totals.modelTokens },
      wallMs: { baseline: baseline.totals.wallMs, treatment: treatment.totals.wallMs },
    },
    tasks,
  };
}

/** Projection without host-dependent values, used for the reproducibility digest. */
export function deterministicView(value) {
  if (Array.isArray(value)) return value.map(deterministicView);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, child] of Object.entries(value)) if (!VOLATILE_KEYS.has(key) && key !== 'root') out[key] = deterministicView(child);
    return out;
  }
  return value;
}

/**
 * Run every arm over the suite with one matched budget.
 * @returns {Promise<object>} report with arms, paired comparisons, reuse and retrieval sections
 */
export async function runLeanExperiment({
  suite = BUILTIN_SUITE, arms = ['current', 'prefix'], budget = {}, prefixLength = DEFAULT_PREFIX_LENGTH,
  reuse = 'suspend', replay = false, retrievalK = DEFAULT_RETRIEVAL_K, scratchParent = os.tmpdir(), keep = false,
  only = null, onTask = null, runId = 'offline',
} = {}) {
  const parsed = arms.map(parseArm);
  if (!parsed.length) throw new ExperimentError('invalid_arms', 'At least one arm is required');
  if (new Set(parsed.map(a => a.name)).size !== parsed.length) throw new ExperimentError('invalid_arms', 'Arms must be distinct');
  if (!REUSE_MODES.includes(reuse)) throw new ExperimentError('invalid_reuse', `Reuse mode must be one of ${REUSE_MODES.join(', ')}`);
  if (!Number.isSafeInteger(retrievalK) || retrievalK < 1) throw new ExperimentError('invalid_retrieval', 'retrievalK must be a positive integer');
  const matched = validateExperimentBudget(budget, { lint: parsed.some(a => a.lintRetry) });
  const { worlds, tasks, costModel } = prepareSuite(suite, only);
  const results = [];
  for (const arm of parsed) {
    results.push(await runArm({ arm, tasks, worlds, costModel, budget: matched, reuse, runId, scratchParent, keep, onTask,
      prefixLength, retrievalK, index: suite.index ?? { modules: {}, declarations: [] }, replay }));
  }
  const retrieval = runRetrievalBenchmark({ index: suite.index ?? { modules: {}, declarations: [] }, tasks, k: retrievalK });
  const report = {
    schema: EXPERIMENT_SCHEMA,
    mode: 'offline-fixture',
    liveProviders: false,
    suite: { id: suite.id ?? null, sha256: suiteDigest(suite), tasks: tasks.map(t => t.problem.id) },
    budget: { ...matched, sha256: canonicalDigest(matched), lintRepairReserve: LINT_REPAIR_CALLS },
    validationPolicy: SYNTHETIC_POLICY,
    prefixLength, reuse, replay, retrievalK,
    arms: results,
    paired: results.slice(1).map(result => pairedComparison(results[0], result)),
    retrieval,
    limitations: [...EXPERIMENT_LIMITATIONS],
  };
  report.deterministicSha256 = canonicalDigest(deterministicView(report));
  return report;
}

/**
 * Repeat the experiment at several matched compiler-call caps so solved
 * counts can be read at equal total calls. Every cap is a complete rerun.
 */
export async function runBudgetSweep({ caps, budget = {}, ...options }) {
  if (!Array.isArray(caps) || !caps.length || caps.some(c => !Number.isSafeInteger(c) || c < 1))
    throw new ExperimentError('invalid_sweep', 'Sweep caps must be positive integers');
  const points = [];
  for (const cap of [...new Set(caps)].sort((a, b) => a - b)) {
    const report = await runLeanExperiment({ ...options, budget: { ...budget, maxCompilerCalls: cap } });
    points.push({ maxCompilerCalls: cap, budgetSha256: report.budget.sha256, deterministicSha256: report.deterministicSha256,
      arms: report.arms.map(a => ({ arm: a.arm, solved: a.totals.solved, compilerCalls: a.totals.compilerCalls, modelTokens: a.totals.modelTokens })) });
  }
  return { schema: `${EXPERIMENT_SCHEMA}+sweep`, mode: 'offline-fixture', points, limitations: [...EXPERIMENT_LIMITATIONS] };
}
