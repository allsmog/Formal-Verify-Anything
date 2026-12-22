import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ReuseCache, THEORY, assessCheck, buildSource, deterministicMatch, goalShape, guardTactic, parseLeanOutput, planLintRepair,
  prefixOrder, reportedAxioms, retrieveLemmas, sha256, statementIn, statementLine, visibleLemmas,
} from '../src/experiments/live-lean-core.mjs';
import { createLeanExecutor, formatSummary, runLiveExperiment } from '../src/experiments/live-lean.mjs';

const LINT_NOTE = 'Note: This linter can be disabled with `set_option linter.unusedSimpArgs false`';
const lintMessage = arg => `This simp argument is unused:\n  ${arg}\n\nHint: Omit it from the simp argument list.\n\n${LINT_NOTE}`;
const json = (severity, data, line = 3) => JSON.stringify({ severity, pos: { line, column: 2 }, endPos: { line, column: 9 }, data, fileName: 'x.lean' });

/** Offline stand-in for Lean: outcomes come from a table keyed by `name|tactic body`. */
function fakeExecutor(table) {
  const calls = [];
  return {
    calls,
    description: 'fake',
    version: async () => ({ exitCode: 0, stdout: 'Lean (version 4.24.0, fake)\n', stderr: '', timedOut: false, ms: 1 }),
    async check(source, label) {
      calls.push({ source, label });
      const printed = [...source.matchAll(/^#print axioms (\S+)$/gmu)].map(m => m[1]);
      if (source.includes('prelude\n')) {
        return { exitCode: 0, timedOut: false, ms: 1, stderr: '', file: `${calls.length}.lean`,
          stdout: printed.map(name => json('information', `'${name}' does not depend on any axioms`)).join('\n') };
      }
      const name = printed.at(-1);
      const lines = source.split('\n');
      const start = lines.findIndex(line => line.startsWith(`theorem ${name} `));
      const body = [];
      for (let i = start + 1; i < lines.length && lines[i] !== ''; i++) body.push(lines[i].slice(2));
      const outcome = table[`${name}|${body.join('\n')}`] ?? 'error';
      const axioms = json('information', `'${name}' depends on axioms: [propext]`, 20);
      const base = { timedOut: false, ms: 1, stderr: '', file: `${calls.length}.lean` };
      if (outcome === 'ok') return { ...base, exitCode: 0, stdout: axioms };
      if (outcome.startsWith('lint:')) return { ...base, exitCode: 0, stdout: `${json('warning', lintMessage(outcome.slice(5)))}\n${axioms}` };
      if (outcome === 'timeout') return { ...base, exitCode: null, timedOut: true, stdout: '' };
      return { ...base, exitCode: 1, stdout: json('error', 'unsolved goals') };
    },
  };
}

async function tempProject(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fva-lean-live-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, 'lean-toolchain'), 'leanprover/lean4:v4.24.0\n');
  return dir;
}

const JOB = Object.freeze({ id: 'add_comm', name: 'fva_live_add_comm', signature: '(a b : Nat) : a + b = b + a',
  proposals: Object.freeze(['simp [Nat.add_comm, Nat.mul_comm]', 'decide', 'omega']) });

test('tactic guard refuses placeholders, options, declarations and comments', () => {
  for (const tactic of ['omega', 'simp [Nat.add_comm]', 'exact Nat.le_trans h1 h2', 'constructor\n· omega\n· simp'])
    assert.equal(guardTactic(tactic).ok, true, tactic);
  for (const tactic of ['sorry', 'admit', 'native_decide', 'set_option maxHeartbeats 0 in omega', 'omega\n#print axioms x',
    'omega -- note', 'exact (by exact?)\n/- x', 'omega\ntheorem evil : False := sorry', '', 'run_tac pure ()', '`(tactic| omega)'])
    assert.equal(guardTactic(tactic).ok, false, tactic);
});

test('source rendering fixes the statement and audit footer', () => {
  const source = buildSource({ job: JOB, tactic: 'omega' });
  assert.equal(statementIn(source, JOB), statementLine(JOB));
  assert.match(source, /\n {2}omega\n\n#print axioms fva_live_add_comm\n$/u);
});

test('Lean output parsing handles JSON and multi-line text diagnostics', () => {
  const parsed = parseLeanOutput(`${json('warning', lintMessage('Nat.mul_comm'))}\n${json('information', "'t' depends on axioms: [propext]")}`);
  assert.deepEqual(parsed.map(d => d.severity), ['warning', 'information']);
  assert.equal(reportedAxioms(parsed, 't').join(), 'propext');
  const text = parseLeanOutput("/tmp/a.lean:4:2: error: unsolved goals\na b : Nat\n⊢ a = b\n/tmp/a.lean:6:0: info: 't' does not depend on any axioms\n");
  assert.equal(text.length, 2);
  assert.match(text[0].message, /⊢ a = b$/u);
  assert.deepEqual(reportedAxioms(text, 't'), []);
});

test('fixed admission rejects errors, warnings, timeouts, missing reports and nonstandard axioms', () => {
  const info = data => ({ severity: 'information', message: data });
  const ok = info("'t' depends on axioms: [propext, Quot.sound]");
  assert.equal(assessCheck({ name: 't', exitCode: 0, diagnostics: [ok] }).admitted, true);
  assert.equal(assessCheck({ name: 't', exitCode: 0, diagnostics: [ok, { severity: 'warning', message: 'w' }] }).reason, 'warning');
  assert.equal(assessCheck({ name: 't', exitCode: 1, diagnostics: [{ severity: 'error', message: 'e' }] }).reason, 'error');
  assert.equal(assessCheck({ name: 't', exitCode: null, timedOut: true, diagnostics: [] }).reason, 'timeout');
  assert.equal(assessCheck({ name: 't', exitCode: 0, diagnostics: [] }).reason, 'axiom_report_missing');
  assert.equal(assessCheck({ name: 't', exitCode: 0, diagnostics: [info("'t' depends on axioms: [sorryAx]")] }).reason, 'disallowed_axiom');
  assert.equal(assessCheck({ name: 't', exitCode: 0, diagnostics: [info("'other' does not depend on any axioms")] }).reason, 'axiom_report_missing');
});

test('a printed axiom line cannot stand in for the real report', () => {
  const info = data => ({ severity: 'information', message: data });
  const clean = info("'t' does not depend on any axioms");
  const real = info("'t' depends on axioms: [Lean.ofReduceBool]");
  for (const diagnostics of [[clean, real], [real, clean], [clean, clean]]) {
    const result = assessCheck({ name: 't', exitCode: 0, diagnostics });
    assert.equal(result.admitted, false);
    assert.equal(result.reason, 'axiom_report_missing');
  }
  for (const tactic of ['trace "x"\nomega', 'decide +native', 'decide (config := { native := true })'])
    assert.equal(guardTactic(tactic).ok, false, tactic);
});

test('lint repair is deletion-only and keeps the theorem statement', () => {
  const warning = { severity: 'warning', message: lintMessage('Nat.mul_comm') };
  const plan = planLintRepair({ job: JOB, tactic: 'simp [Nat.add_comm, Nat.mul_comm]', diagnostics: [warning] });
  assert.equal(plan.status, 'PLANNED');
  assert.equal(plan.tactic, 'simp [Nat.add_comm]');
  assert.equal(plan.statementSha256, sha256(statementLine(JOB)));
  assert.notEqual(plan.sourceSha256, plan.supersedes);
  const emptied = planLintRepair({ job: JOB, tactic: 'simp only [Nat.sub_self]', diagnostics: [{ severity: 'warning', message: lintMessage('Nat.sub_self') }] });
  assert.equal(emptied.tactic, 'simp only');
  assert.equal(planLintRepair({ job: JOB, tactic: 'simp [Nat.mul_comm]\nsimp [Nat.mul_comm]', diagnostics: [warning] }).reason, 'ambiguous_argument');
  assert.equal(planLintRepair({ job: JOB, tactic: 'omega', diagnostics: [warning] }).reason, 'argument_not_found');
  assert.equal(planLintRepair({ job: JOB, tactic: 'simp [Nat.mul_comm]', diagnostics: [{ severity: 'warning', message: 'declaration uses sorry' }] }).reason, 'unrecognized_warning');
  assert.equal(planLintRepair({ job: JOB, tactic: 'simp [Nat.mul_comm]', diagnostics: [warning, { severity: 'error', message: 'e' }] }).reason, 'errors_present');
  assert.equal(planLintRepair({ job: JOB, tactic: 'simp [Nat.mul_comm]', diagnostics: [warning], priorRepairs: 1 }).reason, 'repair_limit');
  // A shape without the linter note is not recognized.
  assert.equal(planLintRepair({ job: JOB, tactic: 'simp [Nat.mul_comm]', diagnostics: [{ severity: 'warning', message: 'This simp argument is unused:\n  Nat.mul_comm' }] }).reason, 'unrecognized_warning');
});

test('prefix order puts the deterministic prefix first and keeps the rest of the current order', () => {
  assert.deepEqual(prefixOrder(['simp', 'omega', 'rfl', 'decide', 'exact h'], ['omega', 'decide']).map(p => `${p.origin}:${p.tactic}`),
    ['prefix:omega', 'prefix:decide', 'baseline:simp', 'baseline:rfl', 'baseline:exact h']);
});

test('lookup is dependency-scoped and never proposes a future declaration', () => {
  const target = THEORY.find(entry => entry.id === 'ret_right_comm');
  const visible = visibleLemmas(THEORY, target.name);
  assert.ok(!visible.some(lemma => lemma.name === 'fva_live_lib_mul_right_comm'));
  assert.ok(!retrieveLemmas(target, visible, 10).some(item => item.name === 'fva_live_lib_mul_right_comm'));
  assert.deepEqual(deterministicMatch(target, visible), []);
  const distrib = THEORY.find(entry => entry.id === 'ret_distrib');
  assert.deepEqual(deterministicMatch(distrib, visibleLemmas(THEORY, distrib.name)), ['fva_live_lib_add_mul']);
  assert.equal(retrieveLemmas(distrib, visibleLemmas(THEORY, distrib.name), 1)[0].name, 'fva_live_lib_add_mul');
  assert.deepEqual(goalShape('(x : Nat) (h : x < 3) : x + 1 ≤ 3'), ['_', '+', '_', '≤', '_']);
});

test('reuse cache logs cold and warm separately and refuses another project', async () => {
  const cache = new ReuseCache('project-a');
  const partition = { projectIdentity: 'project-a', jobId: 'j', toolchain: 'tc', importDigest: 'imp', options: {}, sourceSha256: 's' };
  let computed = 0;
  const compute = async () => { computed += 1; return { completed: true, admitted: true }; };
  assert.equal((await cache.lookup(partition, compute)).reused, false);
  assert.equal((await cache.lookup(partition, compute)).reused, true);
  assert.equal(computed, 1);
  assert.deepEqual(cache.log.map(e => e.event), ['cold', 'warm']);
  assert.equal(cache.peek({ ...partition, importDigest: 'other' }), false);
  assert.equal(cache.peek({ ...partition, jobId: 'k' }), false);
  await assert.rejects(cache.lookup({ ...partition, projectIdentity: 'project-b' }, compute), /cross_project_state_refused/u);
  const timeouts = new ReuseCache('p');
  const p2 = { ...partition, projectIdentity: 'p' };
  await timeouts.lookup(p2, async () => ({ completed: false }));
  assert.equal(timeouts.peek(p2), false);
});

test('arms charge failures and both final checks under matched budgets', async t => {
  const projectRoot = await tempProject(t);
  const executor = fakeExecutor({
    'fva_live_add_comm|simp [Nat.add_comm, Nat.mul_comm]': 'lint:Nat.mul_comm',
    'fva_live_add_comm|simp [Nat.add_comm]': 'ok',
    'fva_live_add_comm|omega': 'ok',
    'fva_live_ret_distrib|apply fva_live_lib_add_mul': 'ok',
  });
  const evidence = await runLiveExperiment({ executor, projectRoot, theorems: [JOB], budget: 8 });
  assert.equal(evidence.status, 'completed');
  const arm = name => evidence.arms.results.find(r => r.arm === name);
  assert.deepEqual([arm('baseline').solved, arm('baseline').leanCalls, arm('baseline').failedCalls, arm('baseline').finalCalls], [true, 5, 2, 2]);
  assert.deepEqual([arm('prefix').solved, arm('prefix').leanCalls, arm('prefix').failedCalls], [true, 3, 0]);
  const repaired = arm('baseline_lint_repair');
  assert.deepEqual([repaired.solved, repaired.leanCalls, repaired.failedCalls, repaired.admittedOrigin], [true, 4, 1, 'repair']);
  assert.equal(repaired.repairs[0].repairedTactic, 'simp [Nat.add_comm]');
  // Every Lean call is recorded and the arm statements are unchanged.
  assert.equal(evidence.totalLeanCalls, executor.calls.length);
  for (const call of executor.calls.filter(c => c.label.startsWith('arms-')))
    assert.equal(statementIn(call.source, JOB), statementLine(JOB));

  const retrieval = evidence.retrieval;
  assert.equal(retrieval.prelude.ok, true);
  const ret = (arm, job) => retrieval.results.find(r => r.arm === arm && r.job === job);
  assert.equal(ret('tactics_only', 'ret_distrib').solved, false);
  assert.equal(ret('deterministic_match', 'ret_distrib').solved, true);
  assert.equal(ret('retrieval', 'ret_distrib').premise, 'fva_live_lib_add_mul');
  assert.deepEqual(retrieval.retrievalOnlySolved, ['ret_distrib']);
  const lookup = retrieval.lookups.find(l => l.target === 'ret_right_comm');
  assert.deepEqual(lookup.futureExcluded, ['fva_live_lib_mul_right_comm']);
  for (const call of executor.calls.filter(c => c.label.includes('ret_right_comm')))
    assert.ok(!call.source.includes('fva_live_lib_mul_right_comm'));

  assert.equal(evidence.reuse.records.length, 1);
  const [record] = evidence.reuse.records;
  assert.deepEqual([record.cold.reused, record.warm.reused, record.crossProject, record.otherProjectHit], [false, true, 'refused', false]);
  assert.equal(executor.calls.filter(c => c.label.startsWith('reuse-')).length, 1);
  assert.match(formatSummary(evidence), /arms\/prefix/u);
});

test('a candidate is not admitted when the budget cannot cover both final checks', async () => {
  const executor = fakeExecutor({ 'fva_live_add_comm|omega': 'ok' });
  const ctxEvidence = await runLiveExperiment({ executor, projectRoot: '/', theorems: [JOB], budget: 3, phases: ['arms'],
    identity: { leanVersion: 'fake', toolchain: 'tc', projectIdentity: 'p', importDigest: 'i', options: {} } });
  const baseline = ctxEvidence.arms.results.find(r => r.arm === 'baseline');
  assert.deepEqual([baseline.solved, baseline.leanCalls, baseline.finalCalls, baseline.stop], [false, 3, 0, 'budget']);
  assert.equal(ctxEvidence.arms.results.find(r => r.arm === 'prefix').solved, true);
});

test('timeouts are charged as failures', async () => {
  const executor = fakeExecutor({ 'fva_live_add_comm|omega': 'timeout', 'fva_live_add_comm|decide': 'ok' });
  const evidence = await runLiveExperiment({ executor, projectRoot: '/', theorems: [JOB], budget: 8, phases: ['arms'],
    identity: { leanVersion: 'fake', toolchain: 'tc', projectIdentity: 'p', importDigest: 'i', options: {} } });
  const prefix = evidence.arms.results.find(r => r.arm === 'prefix');
  assert.deepEqual([prefix.solved, prefix.failedCalls, prefix.leanCalls], [true, 1, 4]);
  assert.equal(evidence.attempts.find(a => a.tactic === 'omega').admission.reason, 'timeout');
});

test('missing Lean is reported without running any search', async t => {
  const projectRoot = await tempProject(t);
  const executor = { description: 'missing', version: async () => ({ exitCode: null, spawnError: 'ENOENT', stdout: '', stderr: '', timedOut: false }),
    check: async () => { throw new Error('must not run'); } };
  const evidence = await runLiveExperiment({ executor, projectRoot });
  assert.equal(evidence.status, 'lean_unavailable');
  assert.equal(evidence.attempts.length, 0);
});

const live = process.env.FVA_LEAN_LIVE === '1';
test('live Lean: prefix arm admits omega for a + b = b + a', { skip: !live && 'set FVA_LEAN_LIVE=1 to run against local lake/Lean' }, async t => {
  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const scratchDir = await mkdtemp(path.join(os.tmpdir(), 'fva-lean-live-run-'));
  t.after(() => rm(scratchDir, { recursive: true, force: true }));
  const executor = createLeanExecutor({ projectRoot, scratchDir, runner: process.env.FVA_LEAN_RUNNER ?? 'lake', timeoutMs: 60_000 });
  const evidence = await runLiveExperiment({ executor, projectRoot, theorems: [JOB], phases: ['arms'], budget: 8 });
  assert.equal(evidence.status, 'completed', JSON.stringify(evidence.identity.versionCheck));
  const prefix = evidence.arms.results.find(r => r.arm === 'prefix');
  assert.equal(prefix.solved, true, JSON.stringify(evidence.attempts.filter(a => a.arm === 'prefix').map(a => a.diagnostics)));
  assert.equal(prefix.admittedTactic, 'omega');
  assert.equal(evidence.totalLeanCalls, evidence.attempts.length);
});
