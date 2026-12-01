#!/usr/bin/env node
// Runs the n8n concurrency-queue tasks through the proof search.
// Phase 1 uses the default deterministic policy with no guidance.
// Phase 2 gives hand-specified proof strategies to the tasks that phase 1 did
// not solve. Phase 2 is a guided demonstration, not autonomous discovery.
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { solveTheorem } from '../../formal/src/engine.mjs';
import { assessFinal } from '../../formal/src/compiler.mjs';
import { deterministicProposer } from '../../formal/src/proposers.mjs';
import { sha256, validateProblem, validateStandalone } from '../../formal/src/guard.mjs';

const projectRoot = fileURLToPath(new URL('../../', import.meta.url));
const exampleRoot = path.join(projectRoot, 'examples/n8n-concurrency');
const guidedPolicy = 'guided-n8n-concurrency-v1';
const budget = Object.freeze({
  maxCompilerCalls: 64, maxSteps: 64, maxProposalRounds: 3, maxDepth: 8,
  callTimeoutMs: 60000, theoremTimeoutMs: 300000, heartbeats: 400000, maxModelTokens: 0,
});

const witness = `refine ⟨removeCurrent 2 (enqueue 3 (enqueue 2 (enqueue 1 (initial 1)))), ?_, by decide⟩
exact .step (.step (.step (.step .initial (.enqueue _ 1)) (.enqueue _ 2)) (.enqueue _ 3)) (.remove _ 2)`;

const helperLemmas = `have total : ∀ q : Queue,
    (resolveNext q).capacity + (resolveNext q).running + ((resolveNext q).waiting.length : Int)
      = q.capacity + q.running + q.waiting.length := by
  intro q
  unfold resolveNext
  split <;> (simp_all; try omega)
have erased : ∀ (l : List Nat) (id : Nat), l.contains id = true →
    ((l.erase id).length : Int) = l.length - 1 := by
  intro l id h
  have mem : id ∈ l := by simpa using h
  have pos : 0 < l.length := List.length_pos_of_mem mem
  rw [List.length_erase_of_mem mem]
  omega`;

const accounting = `${helperLemmas}
induction reach with
| initial => simp [initial]
| @step q _ _ step ih =>
  cases step with
  | enqueue id =>
    unfold enqueue; split <;> (simp_all; try omega)
  | dequeue busy =>
    unfold dequeue
    rw [total]
    dsimp only
    omega
  | remove id =>
    cases v <;> simp only [remove, removeCurrent, removeFixed] <;> split
    · rename_i h
      have := erased _ _ h
      rw [total]
      dsimp only
      omega
    · exact ih
    · rename_i h
      have := erased _ _ h
      dsimp only
      omega
    · exact ih`;

const safeType = `∀ q : Queue, Reachable .fixed limit q →
  q.capacity + q.running + q.waiting.length = limit ∧ q.running ≤ limit ∧
    (q.waiting ≠ [] → q.running = limit)`;

const safeProof = `intro q reach
have erased : ∀ (l : List Nat) (id : Nat), l.contains id = true →
    ((l.erase id).length : Int) = l.length - 1 := by
  intro l id h
  have mem : id ∈ l := by simpa using h
  have pos : 0 < l.length := List.length_pos_of_mem mem
  rw [List.length_erase_of_mem mem]
  omega
induction reach with
| initial => simp [initial]
| @step q _ _ step ih =>
  obtain ⟨acct, le, full⟩ := ih
  cases step with
  | enqueue id =>
    unfold enqueue
    cases hw : q.waiting with
    | nil =>
      simp only [hw, List.length_nil, Nat.cast_zero, add_zero] at acct
      split
      · simp only [List.nil_append, List.length_singleton]
        exact ⟨by push_cast; omega, le, fun _ => by omega⟩
      · rename_i h
        refine ⟨?_, ?_, fun h => (h rfl).elim⟩
        · simp only [List.length_nil, Nat.cast_zero, add_zero]; push_cast; omega
        · show q.running + 1 ≤ limit; omega
    | cons head rest =>
      have run_full : q.running = limit := full (by simp [hw])
      simp only [hw, List.length_cons] at acct
      have neg : q.capacity - 1 < 0 := by push_cast at acct; omega
      simp only [neg, if_true, List.length_append, List.length_cons, List.length_nil]
      exact ⟨by push_cast at acct ⊢; omega, le, fun _ => run_full⟩
  | dequeue busy =>
    unfold dequeue resolveNext
    cases hw : q.waiting with
    | nil =>
      simp only [hw, List.length_nil, Nat.cast_zero, add_zero] at acct ⊢
      exact ⟨by omega, by omega, fun h => (h rfl).elim⟩
    | cons head rest =>
      have run_full : q.running = limit := full (by simp [hw])
      simp only [hw, List.length_cons] at acct ⊢
      exact ⟨by push_cast at acct ⊢; omega, by omega, fun _ => by omega⟩
  | remove id =>
    simp only [remove, removeFixed]
    split
    · rename_i h
      have := erased _ _ h
      refine ⟨by simp only at this ⊢; omega, le, fun _ => full ?_⟩
      intro hnil
      simp [hnil] at h
    · exact ⟨acct, le, full⟩`;

function guidedProposer(problemId) {
  const proposer = context => {
    let proposal;
    if (problemId === 'current_queue_exceeds_limit') {
      proposal = { kind: 'tactic', tactic: witness };
    } else if (problemId === 'capacity_accounting') {
      proposal = { kind: 'tactic', tactic: accounting };
    } else if (context.budget.depth === 0) {
      proposal = { kind: 'have', name: 'safe', type: safeType };
    } else if (context.goal.hypotheses.some(h => h.name === 'safe')) {
      proposal = { kind: 'tactic', tactic: 'exact (safe q reach).2.1' };
    } else {
      proposal = { kind: 'tactic', tactic: safeProof };
    }
    return { proposals: [proposal], modelTokens: 0, policy: guidedPolicy,
      provider: 'static-guided-policy', metadata: { manualGuidance: true, benchmarkEligible: false } };
  };
  proposer.policy = guidedPolicy;
  return proposer;
}

async function hashes() {
  const files = [
    'examples/n8n-concurrency/run.mjs', 'examples/n8n-concurrency/problems.json',
    'FormalVerify/Examples/ConcurrencyQueueModel.lean',
    '.lake/build/lib/lean/FormalVerify/Examples/ConcurrencyQueueModel.olean',
    'FormalVerify/Bridge.lean', 'formal/src/engine.mjs', 'formal/src/compiler.mjs',
    'formal/src/guard.mjs', 'formal/src/proposers.mjs', 'lean-toolchain', 'lake-manifest.json',
  ];
  return Object.fromEntries(await Promise.all(files.map(async file =>
    [file, sha256(await readFile(path.join(projectRoot, file)))])));
}

const relative = file => file ? path.relative(projectRoot, path.resolve(projectRoot, file)).split(path.sep).join('/') : null;

async function checkSolved(problem, result) {
  if (result.status !== 'SOLVED') return false;
  const source = await readFile(path.resolve(projectRoot, result.proofFile), 'utf8');
  const guard = validateStandalone(problem, source, budget.heartbeats);
  const checks = result.attempts.filter(attempt => ['final', 'recheck'].includes(attempt.kind));
  return checks.length === 2 && checks.every(check => check.backend === 'fresh-lean-cli' &&
    assessFinal(check, problem.id).accepted) && guard.sourceHash === result.verification.sourceHash;
}

async function run(outputDir) {
  const runId = `${new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-')}-n8n`;
  const directory = path.resolve(outputDir ?? path.join(exampleRoot, 'runs', runId));
  await mkdir(directory, { recursive: false });
  const before = await hashes();
  const { problems } = JSON.parse(await readFile(path.join(exampleRoot, 'problems.json'), 'utf8'));
  const rows = [];
  for (const raw of problems) {
    const problem = validateProblem(raw);
    if (problem.provenance.trustedModelSha256 !== before[problem.provenance.trustedModelPath])
      throw new Error(`The recorded model hash differs from the source: ${problem.id}`);
    for (const [phase, proposer] of [['autonomous', deterministicProposer], ['guided', guidedProposer(problem.id)]]) {
      if (phase === 'guided' && rows.at(-1)?.status === 'SOLVED') break;
      process.stdout.write(`[${phase}] ${problem.id}\n`);
      const theoremDir = path.join(directory, phase, problem.id);
      const result = await solveTheorem(problem, { ...budget, projectRoot, outputDir: theoremDir, proposer });
      const verified = await checkSolved(problem, result);
      rows.push({
        id: problem.id, phase, status: result.status, verified,
        failure: result.failure?.reason ?? result.failure ?? null, metrics: result.metrics,
        proofFile: relative(result.proofFile), detailsFile: relative(path.join(theoremDir, 'result.json')),
      });
      process.stdout.write(`  ${result.status}${verified ? ' (two fresh audited checks)' : ''}; calls=${result.metrics.compilerCalls}; depth=${result.metrics.maxDepth}\n`);
    }
  }
  const after = await hashes();
  const report = {
    schemaVersion: 1, runId, budget, guidedPolicy, rows,
    executionBytesUnchanged: JSON.stringify(before) === JSON.stringify(after), hashes: before,
  };
  await writeFile(path.join(directory, 'results.json'), JSON.stringify(report, null, 2) + '\n');
  const link = row => row.proofFile ? `[proof](${path.relative(directory, path.join(projectRoot, row.proofFile))})` : '';
  const lines = [
    '# n8n ConcurrencyQueue proof run', '',
    'Each task first runs with the default deterministic policy (no model, no guidance).',
    'A task that fails then runs with a hand-specified proof strategy (`' + guidedPolicy + '`).',
    'Guided rows show that the supplied proofs pass the final gate. They are not autonomous discovery.', '',
    '| Theorem | Phase | Status | Two fresh audited checks | Compiler calls | Depth | Evidence |',
    '| --- | --- | --- | --- | ---: | ---: | --- |',
    ...rows.map(row => `| ${row.id} | ${row.phase} | ${row.status}${row.failure ? ` (${row.failure})` : ''} | ${row.verified ? 'yes' : 'no'} | ${row.metrics.compilerCalls} | ${row.metrics.maxDepth} | ${link(row)} |`), '',
    `Input and execution bytes unchanged during the run: **${report.executionBytesUnchanged}**.`, '',
  ];
  await writeFile(path.join(directory, 'results.md'), lines.join('\n'));
  process.stdout.write(`Report: ${path.join(directory, 'results.md')}\n`);
  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 2 || args[0] !== '--out')) {
    process.stderr.write('Usage: node examples/n8n-concurrency/run.mjs [--out NEW_DIRECTORY]\n');
    process.exitCode = 2;
  } else {
    await mkdir(path.join(exampleRoot, 'runs'), { recursive: true });
    const report = await run(args[1]);
    const solved = new Set(report.rows.filter(row => row.verified).map(row => row.id));
    if (solved.size !== new Set(report.rows.map(row => row.id)).size || !report.executionBytesUnchanged) process.exitCode = 1;
  }
}
