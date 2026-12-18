// Offline paired search experiment (FVA-043) and its integration with the
// unchanged engine, final admission, bundle export and replay. All compiler
// outcomes come from synthetic fixture worlds; nothing here runs Lean or a
// model provider.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { observationFor, assessFinal } from '../src/compiler.mjs';
import { renderStandalone, sourcePrefix, validateProblem } from '../src/guard.mjs';
import { deterministicProposer } from '../src/proposers.mjs';
import {
  ArmError, MAX_PREFIX_LENGTH, parseArm, prefixProposer, proposerForArm, scriptedModelProposer,
} from '../src/experiments/lean-arms.mjs';
import {
  DEFAULT_EXPERIMENT_BUDGET, ExperimentError, deterministicView, runBudgetSweep, runLeanExperiment, validateExperimentBudget,
} from '../src/experiments/lean-experiment.mjs';
import { BUILTIN_SUITE } from '../src/experiments/lean-fixtures.mjs';
import {
  OfflineWorldError, parseRenderedSource, runOfflineLeanCli, simulateLean, validateWorld, validateWorlds,
} from '../src/experiments/lean-offline-world.mjs';
import { formatSummary, parseExperimentArgs } from '../scripts/lean-experiment.mjs';

const formalRoot = fileURLToPath(new URL('../', import.meta.url));
const HB = DEFAULT_EXPERIMENT_BUDGET.heartbeats;
const ORDER = ['exp_add_zero', 'exp_late_close', 'exp_std_partition', 'exp_lint_simp', 'exp_false_closure', 'exp_have_split',
  'exp_retrieval_double', 'exp_retrieval_comm'];

let fullRun;
const full = () => (fullRun ??= runLeanExperiment({ arms: ['current', 'prefix', 'prefix+lint', 'prefix+retrieval'] }));
const arm = (report, name) => report.arms.find(a => a.arm === name);
const byTask = (armReport, pick) => Object.fromEntries(armReport.rows.map(row => [row.id, pick(row)]));

// Arms and proposers.

test('arm specs parse to canonical names and reject unknown, repeated or unsafe combinations', () => {
  assert.deepEqual(parseArm('current'), { name: 'current', base: 'current', lintRetry: false, retrieval: false });
  assert.equal(parseArm('prefix+lint+retrieval').name, 'prefix+lint+retrieval');
  assert.equal(parseArm('prefix+retrieval+lint').name, 'prefix+lint+retrieval');
  for (const bad of ['', 'live', 'prefix+model', 'prefix+lint+lint', 'current+retrieval', 'Prefix', 'prefix lint', null])
    assert.throws(() => parseArm(bad), ArmError, String(bad));
});

test('the current arm is exactly the existing deterministic proposer', () => {
  assert.equal(proposerForArm(parseArm('current')), deterministicProposer);
  assert.equal(proposerForArm(parseArm('current+lint')), deterministicProposer);
  assert.notEqual(proposerForArm(parseArm('prefix')), deterministicProposer);
});

const goal = { target: 'n * 1 = n', targetHead: 'Eq', hypotheses: [{ name: 'n', type: 'Nat', typeHead: 'Nat' }] };
const request = (feedback = []) => Object.freeze({ protocol: 1, goal, imports: ['Init'], budget: {}, feedback });

test('prefix proposer returns the untried prefix first and consults the model only after it is exhausted', async () => {
  const ordered = deterministicProposer({ goal }).proposals;
  const model = scriptedModelProposer({ 'n * 1 = n': [{ proposals: [{ tactic: 'aesop' }], modelTokens: 7 }] });
  const proposer = prefixProposer({ prefixLength: 3, model });
  const first = await proposer(request());
  assert.deepEqual(first.proposals, ordered.slice(0, 3));
  assert.equal(first.modelTokens, 0);
  assert.equal(model.consulted.size, 0, 'model is not consulted while prefix proposals remain');
  const partial = await proposer(request([{ proposal: ordered[0] }]));
  assert.deepEqual(partial.proposals, ordered.slice(1, 3));
  const second = await proposer(request(ordered.slice(0, 3).map(proposal => ({ proposal }))));
  assert.deepEqual([second.proposals, second.modelTokens, second.metadata.source], [[{ tactic: 'aesop' }], 7, 'model']);
  const third = await proposer(request(ordered.slice(0, 3).map(proposal => ({ proposal }))));
  assert.deepEqual([third.proposals, third.modelTokens], [[], 0], 'a script past its end costs nothing and ends rounds');
  const alone = prefixProposer({ prefixLength: 2 });
  assert.deepEqual((await alone(request(ordered.slice(0, 2).map(proposal => ({ proposal }))))).proposals, []);
});

test('prefix proposer validates its length and the combined first round never exceeds the feedback window', async () => {
  assert.throws(() => prefixProposer({ prefixLength: MAX_PREFIX_LENGTH + 1 }), ArmError);
  assert.throws(() => prefixProposer({ prefixLength: -1 }), ArmError);
  assert.throws(() => prefixProposer({ model: 'not a function' }), ArmError);
  const retriever = { retrieve: () => ({ premiseIds: ['A.a', 'A.b', 'A.c', 'A.d', 'A.e', 'A.f'], cost: { comparisons: 6, tokenOps: 6 } }) };
  const proposer = prefixProposer({ prefixLength: 4, retriever });
  const response = await proposer(request());
  assert.equal(response.proposals.length, MAX_PREFIX_LENGTH);
  assert.deepEqual(response.metadata.retrieval.premiseIds, ['A.a', 'A.b', 'A.c', 'A.d', 'A.e', 'A.f']);
  assert.throws(() => scriptedModelProposer({ t: [{ proposals: [], modelTokens: -1 }] }), ArmError);
  assert.throws(() => scriptedModelProposer([]), ArmError);
});

// Offline stand-in.

test('offline stand-in produces observations the unchanged engine rules accept, and fails closed otherwise', async () => {
  const task = BUILTIN_SUITE.tasks[0];
  const worlds = validateWorlds([task.world]);
  const problem = validateProblem(task.problem);
  const probe = `${sourcePrefix(problem, HB)}  fva_probe "n0"\n`;
  const observed = observationFor(simulateLean(worlds, probe, 'exploration'), 'n0', ['n0']);
  assert.equal(observed.valid, true);
  assert.equal(observed.goals[0].target, 'n + 0 = n');
  const closed = observationFor(simulateLean(worlds, `${sourcePrefix(problem, HB)}  rfl\n  fva_done "n0"\n`, 'exploration'), 'n0', ['n0']);
  assert.deepEqual([closed.valid, closed.goals.length], [true, 0]);
  const failed = observationFor(simulateLean(worlds, `${sourcePrefix(problem, HB)}  omega\n  fva_done "n0"\n`, 'exploration'), 'n0', ['n0']);
  assert.equal(failed.valid, false);
  assert.equal(assessFinal(simulateLean(worlds, renderStandalone(problem, 'rfl', HB), 'final'), problem.id).accepted, true);
  assert.equal(assessFinal(simulateLean(worlds, renderStandalone(problem, 'omega', HB), 'final'), problem.id).reason, 'compiler_error');
  const other = validateProblem({ ...task.problem, id: 'exp_unknown', statement: 'theorem exp_unknown (n : Nat) : n + 0 = n' });
  assert.equal(assessFinal(simulateLean(worlds, renderStandalone(other, 'rfl', HB), 'final'), 'exp_unknown').accepted, false);
  for (const inherited of ['constructor', 'toString', '__proto__']) {
    const probeInherited = simulateLean(worlds, `${sourcePrefix(problem, HB)}  ${inherited}\n  fva_done "n0"\n`, 'exploration');
    assert.equal(observationFor(probeInherited, 'n0', ['n0']).valid, false, `${inherited} must not resolve through Object.prototype`);
  }
  const garbled = simulateLean(worlds, `${sourcePrefix(problem, HB)}rfl\n`, 'final');
  assert.equal(garbled.exitCode, 1, 'unsupported source shapes are errors, never silent successes');
  assert.throws(() => parseRenderedSource('no theorem here'), OfflineWorldError);
  await assert.rejects(runOfflineLeanCli(formalRoot, ['lean', '--run', 'x.lean']), { code: 'unsupported_invocation' });
});

test('malformed fixture worlds are rejected before any run', () => {
  const base = BUILTIN_SUITE.tasks[0].world;
  assert.throws(() => validateWorld({ ...base, root: 'missing' }), OfflineWorldError);
  assert.throws(() => validateWorld({ ...base, tactics: { g0: { rfl: ['nowhere'] } } }), OfflineWorldError);
  assert.throws(() => validateWorld({ ...base, tactics: { g0: { rfl: { closes: true } } } }), OfflineWorldError);
  assert.throws(() => validateWorld({ ...base, theorem: 'bad name' }), OfflineWorldError);
  assert.throws(() => validateWorlds([base, base]), OfflineWorldError);
});

// Matched budgets and paired results on the built-in suite.

test('every arm runs under one matched budget that includes all failures and both final calls', async () => {
  const report = await full();
  assert.equal(report.mode, 'offline-fixture');
  assert.equal(report.liveProviders, false);
  assert.equal(report.budget.maxCompilerCalls, 12);
  assert.match(report.budget.sha256, /^[0-9a-f]{64}$/);
  for (const a of report.arms) {
    assert.deepEqual(a.rows.map(r => r.id), ORDER);
    for (const row of a.rows) {
      assert.ok(row.charged.compilerCalls <= report.budget.maxCompilerCalls, `${a.arm}/${row.id}`);
      assert.equal(row.engineCompilerCallCap, a.lintRetry ? 10 : 12, 'the lint arm reserves its repair inside the same cap');
      assert.equal(row.charged.compilerCalls, row.charged.explorationCalls + row.charged.finalCalls);
      if (row.status === 'SOLVED') assert.equal(row.charged.finalCalls - row.failures.rejectedFinalCalls, 2);
      assert.equal(row.validationPolicy, report.validationPolicy, 'final admission policy is unchanged');
    }
  }
  assert.deepEqual(byTask(arm(report, 'current'), r => r.charged.compilerCalls),
    { exp_add_zero: 5, exp_late_close: 10, exp_std_partition: 6, exp_lint_simp: 10, exp_false_closure: 10, exp_have_split: 9, exp_retrieval_double: 10, exp_retrieval_comm: 10 });
  assert.deepEqual(byTask(arm(report, 'prefix'), r => r.charged.compilerCalls),
    { exp_add_zero: 5, exp_late_close: 8, exp_std_partition: 6, exp_lint_simp: 7, exp_false_closure: 7, exp_have_split: 10, exp_retrieval_double: 5, exp_retrieval_comm: 5 });
  assert.deepEqual(byTask(arm(report, 'prefix+lint'), r => r.charged.compilerCalls),
    { exp_add_zero: 5, exp_late_close: 8, exp_std_partition: 6, exp_lint_simp: 9, exp_false_closure: 7, exp_have_split: 8, exp_retrieval_double: 5, exp_retrieval_comm: 5 });
  assert.deepEqual(byTask(arm(report, 'prefix+retrieval'), r => r.charged.compilerCalls),
    { exp_add_zero: 5, exp_late_close: 8, exp_std_partition: 6, exp_lint_simp: 7, exp_false_closure: 7, exp_have_split: 10, exp_retrieval_double: 8, exp_retrieval_comm: 11 });
  assert.deepEqual(report.arms.map(a => [a.arm, a.totals.solved, a.totals.compilerCalls, a.totals.modelTokens]),
    [['current', 3, 70, 0], ['prefix', 3, 53, 550], ['prefix+lint', 4, 53, 550], ['prefix+retrieval', 5, 62, 550]]);
});

test('failed attempts are counted, never refunded, and rejected finals stay visible', async () => {
  const prefix = arm(await full(), 'prefix');
  const lint = prefix.rows.find(r => r.id === 'exp_lint_simp');
  assert.deepEqual([lint.status, lint.failure, lint.failures.rejectedFinalCandidates, lint.failures.rejectedFinalCalls], ['FAILED', 'final_rejected_warning', 1, 1]);
  assert.deepEqual(lint.finalCandidates, [{ id: 'c0', status: 'REJECTED', reason: 'rejected_warning' }]);
  assert.equal(lint.failures.prunedBranches, 5, 'four prefix failures plus the lint-rejected branch');
  const falseClosure = prefix.rows.find(r => r.id === 'exp_false_closure');
  assert.deepEqual([falseClosure.failure, falseClosure.charged.modelTokens], ['final_unsolved_goals', 80]);
  const have = prefix.rows.find(r => r.id === 'exp_have_split');
  assert.deepEqual([have.status, have.failure, have.charged.modelTokens], ['FAILED', 'compiler_budget', 200]);
});

test('paired comparison reports per-task outcomes against the baseline with no significance claim', async () => {
  const report = await full();
  const pair = report.paired.find(p => p.treatment === 'prefix');
  assert.deepEqual([pair.baseline, pair.bothSolved, pair.baselineOnly, pair.treatmentOnly, pair.neither, pair.discordant], ['current', 2, 1, 1, 4, 2]);
  assert.equal(pair.tasks.find(t => t.id === 'exp_have_split').outcome, 'baselineOnly');
  assert.equal(pair.tasks.find(t => t.id === 'exp_late_close').outcome, 'treatmentOnly');
  assert.equal(pair.tasks.find(t => t.id === 'exp_late_close').compilerCallsDelta, -2);
  assert.ok(!JSON.stringify(report.paired).match(/p[-_ ]?value|significan/iu));
  assert.equal(report.paired.length, 3);
});

test('lint arm admits only the repaired package; a non-lint final failure is never repaired', async () => {
  const lintArm = arm(await full(), 'prefix+lint');
  const repaired = lintArm.rows.find(r => r.id === 'exp_lint_simp');
  assert.deepEqual([repaired.status, repaired.solvedBy, repaired.charged.repairCompilerCalls], ['SOLVED', 'lint_repair', 2]);
  assert.equal(repaired.lintRepair.status, 'ADMITTED');
  assert.deepEqual(repaired.lintRepair.edits.map(e => [e.kind, e.removed]), [['remove_simp_argument', 'Fixture.zero_add']]);
  assert.notEqual(repaired.lintRepair.repaired.packageId, repaired.lintRepair.original.packageId);
  assert.equal(repaired.lintRepair.supersedes, repaired.lintRepair.original.packageId);
  assert.equal(repaired.proofSha256, repaired.lintRepair.repaired.sourceSha256);
  assert.ok(!('source' in repaired.lintRepair), 'proof text is not duplicated into the report');
  const falseClosure = lintArm.rows.find(r => r.id === 'exp_false_closure');
  assert.deepEqual([falseClosure.status, falseClosure.lintRepair.status, falseClosure.lintRepair.reason, falseClosure.charged.repairCompilerCalls],
    ['FAILED', 'NOT_ATTEMPTED', 'no_lint_rejected_candidate', 0]);
  assert.equal(lintArm.totals.solvedByLintRepair, 1);
});

test('retrieval arm proposes only scoped premises and logs premise IDs with cost', async () => {
  const retrievalArm = arm(await full(), 'prefix+retrieval');
  const double = retrievalArm.rows.find(r => r.id === 'exp_retrieval_double');
  assert.equal(double.status, 'SOLVED');
  assert.deepEqual(double.retrieval.premiseIds, ['Fixture.two_mul_left', 'Fixture.early_goal_lemma', 'Fixture.mul_comm_any']);
  const comm = retrievalArm.rows.find(r => r.id === 'exp_retrieval_comm');
  assert.deepEqual(comm.retrieval.premiseIds, ['Fixture.two_mul_left', 'Fixture.mul_comm_any', 'Fixture.mul_one_right']);
  const forbidden = ['Fixture.later_double', 'Fixture.exp_retrieval_double_solution', 'Fixture.heldout_double', 'Fixture.std_double'];
  for (const row of retrievalArm.rows) for (const name of forbidden) assert.ok(!(row.retrieval?.premiseIds ?? []).includes(name), `${row.id} leaked ${name}`);
  assert.ok(double.retrieval.comparisons > 0 && double.retrieval.tokenOps > 0);
  assert.equal(retrievalArm.rows.find(r => r.id === 'exp_add_zero').retrieval, null, 'tasks without a retrieval context are unchanged');
});

test('sublemma, continuation and backtracking stay the engine semantics: matched caps change who solves', async () => {
  const sweep = await runBudgetSweep({ caps: [16, 8, 12, 12], arms: ['current', 'prefix'], only: ['exp_have_split'] });
  assert.deepEqual(sweep.points.map(p => p.maxCompilerCalls), [8, 12, 16]);
  assert.deepEqual(sweep.points.map(p => p.arms.map(a => a.solved)), [[0, 0], [1, 0], [1, 1]]);
  assert.deepEqual(sweep.points[2].arms.map(a => a.compilerCalls), [9, 16]);
  assert.ok(new Set(sweep.points.map(p => p.budgetSha256)).size === 3);
  await assert.rejects(runBudgetSweep({ caps: [0] }), ExperimentError);
});

test('reports are reproducible: identical inputs give an identical deterministic digest', async () => {
  const options = { arms: ['current', 'prefix+lint'], only: ['exp_add_zero', 'exp_lint_simp'] };
  const [a, b] = [await runLeanExperiment(options), await runLeanExperiment(options)];
  assert.equal(a.deterministicSha256, b.deterministicSha256);
  assert.match(a.deterministicSha256, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(deterministicView(a)).includes('wallMs'));
  const changed = await runLeanExperiment({ ...options, budget: { maxCompilerCalls: 13 } });
  assert.notEqual(changed.deterministicSha256, a.deterministicSha256);
});

test('solved proofs, including a repaired package, pass bundle export and trusted replay', async () => {
  const report = await runLeanExperiment({ arms: ['prefix+lint'], only: ['exp_add_zero', 'exp_lint_simp', 'exp_false_closure'], replay: true });
  const rows = report.arms[0].rows;
  assert.deepEqual(rows.map(r => r.replay?.status ?? null), ['VERIFIED', 'VERIFIED', null]);
  assert.ok(rows.slice(0, 2).every(r => r.replay.compilerCalls === 2 && /^[0-9a-f]{64}$/.test(r.replay.manifestSha256)));
  assert.equal(rows[1].charged.compilerCalls, 9, 'replay calls are an audit and are not charged to the arm');
  assert.deepEqual(report.arms[0].totals.replay, { VERIFIED: 2 });
});

test('invalid budgets, arms, reuse modes and task filters are refused before any run', async () => {
  assert.throws(() => validateExperimentBudget({ maxCompilerCalls: 4 }, { lint: true }), ExperimentError);
  assert.equal(validateExperimentBudget({ maxCompilerCalls: 5 }, { lint: true }).maxCompilerCalls, 5);
  assert.throws(() => validateExperimentBudget({ lake: 'x' }), ExperimentError);
  assert.throws(() => validateExperimentBudget({ maxModelTokens: -1 }), ExperimentError);
  await assert.rejects(runLeanExperiment({ arms: ['prefix+lint'], budget: { maxCompilerCalls: 4 } }), { code: 'invalid_budget' });
  await assert.rejects(runLeanExperiment({ arms: ['current', 'current'] }), { code: 'invalid_arms' });
  await assert.rejects(runLeanExperiment({ arms: [] }), { code: 'invalid_arms' });
  await assert.rejects(runLeanExperiment({ arms: ['current'], reuse: 'shared' }), { code: 'invalid_reuse' });
  await assert.rejects(runLeanExperiment({ arms: ['current'], only: ['nope'] }), { code: 'invalid_suite' });
  await assert.rejects(runLeanExperiment({ arms: ['current'], only: [] }), { code: 'invalid_suite' });
  const broken = { ...BUILTIN_SUITE, tasks: [{ ...BUILTIN_SUITE.tasks[0], world: { ...BUILTIN_SUITE.tasks[0].world, theorem: 'exp_other' } }] };
  await assert.rejects(runLeanExperiment({ arms: ['current'], suite: broken }), { code: 'invalid_suite' });
});

// CLI.

test('CLI parsing has no live or provider options and rejects malformed values', () => {
  const parsed = parseExperimentArgs(['--arms', 'current,prefix+lint', '--prefix', '3', '--max-compiler-calls', '14', '--reuse', 'retain',
    '--only', 'exp_add_zero', '--only', 'exp_lint_simp', '--replay', '--sweep', '8,12', '--output', '/tmp/x.json']);
  assert.deepEqual(parsed.arms, ['current', 'prefix+lint']);
  assert.deepEqual([parsed.prefixLength, parsed.budget.maxCompilerCalls, parsed.reuse, parsed.replay], [3, 14, 'retain', true]);
  assert.deepEqual(parsed.only, ['exp_add_zero', 'exp_lint_simp']);
  assert.deepEqual(parsed.sweep, [8, 12]);
  for (const argv of [['--provider', 'codex'], ['--live'], ['--model', 'x'], ['--prefix'], ['--prefix', '-1'], ['--prefix', '2.5'],
    ['--reuse', 'shared'], ['--arms', ''], ['--sweep', '8,x'], ['--output']])
    assert.throws(() => parseExperimentArgs(argv), undefined, argv.join(' '));
});

test('the human summary labels results as synthetic', async () => {
  const text = formatSummary(await full());
  assert.match(text, /^SYNTHETIC OFFLINE FIXTURE RESULTS\. Not evidence about real Lean or model performance\./u);
  assert.match(text, /paired current vs prefix: both 2, baseline only 1, treatment only 1, neither 4/u);
});

test('experiment code imports no network, provider, MCP or setup modules', async () => {
  const forbiddenModules = /(?:codex-proposer|claude-proposer|mcp-server|setup|tools)\.mjs$/u;
  const forbiddenBuiltins = /^node:(?:http|https|http2|net|dgram|dns|tls|worker_threads|vm)$/u;
  const seen = new Set();
  const visit = async file => {
    if (seen.has(file)) return;
    seen.add(file);
    const text = await readFile(file, 'utf8');
    assert.ok(!/\bfetch\s*\(|\beval\s*\(|new Function\b/u.test(text), `dynamic code or fetch in ${file}`);
    for (const [, spec] of text.matchAll(/(?:from\s+|import\s*\(\s*)['"]([^'"]+)['"]/gu)) {
      assert.ok(!forbiddenBuiltins.test(spec), `${file} imports ${spec}`);
      if (!spec.startsWith('.')) continue;
      const target = path.resolve(path.dirname(file), spec);
      assert.ok(!forbiddenModules.test(target), `${file} imports ${spec}`);
      await visit(target);
    }
  };
  for (const entry of ['src/experiments/lean-experiment.mjs', 'scripts/lean-experiment.mjs']) await visit(path.join(formalRoot, entry));
  assert.ok([...seen].some(file => file.endsWith('engine.mjs')), 'the unchanged engine is exercised');
  assert.ok(seen.size >= 15);
});
