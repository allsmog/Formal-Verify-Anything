// Exploration state reuse by project, job and import identity (FVA-045).
// No state crosses projects; warm and cold costs are logged separately; state
// keys are hints only and never change outcomes.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { sourcePrefix, validateProblem } from '../src/guard.mjs';
import { runLeanExperiment } from '../src/experiments/lean-experiment.mjs';
import { createOfflineSession, validateWorlds } from '../src/experiments/lean-offline-world.mjs';
import {
  SessionPoolError, createSessionPool, importIdentity, sourceImports, stateKey, summarizeReuse,
} from '../src/experiments/lean-session-pool.mjs';

const HB = 200_000;
const rootA = path.join(os.tmpdir(), 'fva-pool-project-a');
const rootB = path.join(os.tmpdir(), 'fva-pool-project-b');
const goal = { target: 'n + 0 = n', targetHead: 'Eq', hypotheses: [{ name: 'n', type: 'Nat', typeHead: 'Nat' }] };
const worldFor = id => ({ theorem: id, root: 'g0', goals: { g0: goal }, tactics: { g0: { rfl: [] } } });
const worlds = validateWorlds([worldFor('reuse_init'), worldFor('reuse_std')]);
const problems = {
  init: validateProblem({ id: 'reuse_init', statement: 'theorem reuse_init (n : Nat) : n + 0 = n', imports: ['Init'], opens: [] }),
  std: validateProblem({ id: 'reuse_std', statement: 'theorem reuse_std (n : Nat) : n + 0 = n', imports: ['Std'], opens: [] }),
};
const probe = (problem, heartbeats = HB) => ({ source: `${sourcePrefix(problem, heartbeats)}  fva_probe "n0"\n`, sourceFile: 'probe.lean' });

function offlineFactory() {
  const created = [];
  const factory = async context => {
    const session = createOfflineSession({ worlds, costModel: { coldImportMs: 100, elaborationMs: 5, residentBytesPerImport: 1000 } });
    created.push({ context, session });
    return session;
  };
  factory.created = created;
  return factory;
}

test('partitions are keyed by job and ordered import identity within one project', () => {
  const pool = createSessionPool({ projectRoot: rootA, factory: offlineFactory(), toolchain: 'tc' });
  const a = pool.acquire({ jobId: 'job-1', imports: ['Init'] });
  assert.equal(pool.acquire({ jobId: 'job-1', imports: ['Init'] }).partitionKey, a.partitionKey);
  assert.notEqual(pool.acquire({ jobId: 'job-2', imports: ['Init'] }).partitionKey, a.partitionKey);
  assert.notEqual(pool.acquire({ jobId: 'job-1', imports: ['Std'] }).partitionKey, a.partitionKey);
  assert.notEqual(importIdentity(['Init', 'Std']), importIdentity(['Std', 'Init']), 'import order is significant');
  assert.deepEqual(sourceImports(probe(problems.std).source), ['Std'], 'the bridge import is not part of the identity');
  assert.throws(() => pool.acquire({ jobId: '', imports: ['Init'] }), SessionPoolError);
  assert.throws(() => pool.acquire({ jobId: 'j', imports: [''] }), SessionPoolError);
  assert.throws(() => createSessionPool({ projectRoot: 'relative', factory: offlineFactory(), toolchain: 'tc' }), SessionPoolError);
  assert.throws(() => createSessionPool({ projectRoot: rootA, factory: offlineFactory() }), SessionPoolError);
});

test('a warm session never serves another project or a different import identity', async () => {
  const factory = offlineFactory();
  const pool = createSessionPool({ projectRoot: rootA, factory, toolchain: 'tc' });
  const session = pool.acquire({ jobId: 'job', imports: ['Init'] });
  await assert.rejects(session.compile({ ...probe(problems.init), projectRoot: rootB }), { code: 'cross_project_state' });
  await assert.rejects(session.compile({ ...probe(problems.std), projectRoot: rootA }), { code: 'import_identity_mismatch' });
  assert.equal(factory.created.length, 0, 'refused requests never create or touch a session');
  const other = createSessionPool({ projectRoot: rootB, factory, toolchain: 'tc' });
  await session.compile({ ...probe(problems.init), projectRoot: rootA });
  await other.acquire({ jobId: 'job', imports: ['Init'] }).compile({ ...probe(problems.init), projectRoot: rootB });
  assert.equal(factory.created.length, 2);
  assert.notEqual(factory.created[0].session, factory.created[1].session);
  assert.deepEqual(factory.created.map(c => c.context.projectRoot), [path.resolve(rootA), path.resolve(rootB)]);
  assert.notEqual(pool.projectId, other.projectId);
  assert.ok(!JSON.stringify(pool.report()).includes(rootA), 'reports carry no absolute project path');
});

test('cold and warm calls are logged separately, and suspension makes the next call cold', async () => {
  const pool = createSessionPool({ projectRoot: rootA, factory: offlineFactory(), toolchain: 'tc' });
  const session = pool.acquire({ jobId: 'job', imports: ['Init'] });
  for (let i = 0; i < 3; i++) await session.compile({ ...probe(problems.init), projectRoot: rootA });
  await session.suspend();
  await session.compile({ ...probe(problems.init), projectRoot: rootA });
  const [partition] = pool.report().partitions;
  assert.deepEqual(partition.cold, { calls: 2, elapsedMs: 210, importMs: 200 });
  assert.deepEqual(partition.warm, { calls: 2, elapsedMs: 10, importMs: 0 });
  assert.deepEqual([partition.calls, partition.suspensions, partition.generations], [4, 1, 2]);
  assert.deepEqual([partition.costSource, partition.memorySource, partition.peakResidentBytes], ['fixture-simulated', 'fixture-simulated', 1000]);
  assert.equal(partition.hintOnly, true);
  const retained = createSessionPool({ projectRoot: rootA, factory: offlineFactory(), toolchain: 'tc', retainAcrossFinal: true });
  assert.equal(typeof retained.acquire({ jobId: 'job', imports: ['Init'] }).suspend, 'undefined', 'the engine cannot suspend a retained session');
});

test('without cache metadata, a new worker generation is cold; failures are neither warm nor cold', async () => {
  const replies = [
    { generation: 1 }, { generation: 1 }, { generation: 2 }, null,
  ];
  const factory = async () => ({
    async compile() {
      const meta = replies.shift();
      if (meta === null) return { launchError: 'worker exited', elapsedMs: 3, states: [] };
      return { exitCode: 1, elapsedMs: 7, states: [], backendMetadata: meta };
    },
    async close() { throw new Error('close failed'); },
  });
  const pool = createSessionPool({ projectRoot: rootA, factory, toolchain: 'tc' });
  const session = pool.acquire({ jobId: 'job', imports: ['Init'] });
  for (let i = 0; i < 4; i++) await session.compile({ ...probe(problems.init), projectRoot: rootA });
  const report = await pool.close();
  const [p] = report.partitions;
  assert.deepEqual([p.cold.calls, p.warm.calls, p.failed.calls, p.failed.elapsedMs], [2, 1, 1, 3]);
  assert.equal(p.memorySource, 'unavailable', 'memory is never invented when the backend does not report it');
  assert.equal(p.costSource, 'measured');
  assert.equal(p.closeError, 'close failed');
  assert.throws(() => pool.acquire({ jobId: 'job', imports: ['Init'] }), { code: 'pool_closed' });
  await assert.rejects(session.compile({ ...probe(problems.init), projectRoot: rootA }), { code: 'pool_closed' });
});

test('state keys include hypotheses, options and metavariable dependencies; uncertain keys are hints', async () => {
  const base = stateKey(goal, { options: { maxHeartbeats: '200000' } });
  assert.equal(base.certain, false);
  assert.notEqual(stateKey(goal, { options: { maxHeartbeats: '100' } }).key, base.key);
  assert.notEqual(stateKey({ ...goal, hypotheses: [{ name: 'n', type: 'Int' }] }, { options: { maxHeartbeats: '200000' } }).key, base.key);
  assert.equal(stateKey({ ...goal, hypotheses: [{ name: 'n._@.Attempt._hyg.12', type: 'Nat' }] }, { options: { maxHeartbeats: '200000' } }).key,
    stateKey({ ...goal, hypotheses: [{ name: 'n', type: 'Nat' }] }, { options: { maxHeartbeats: '200000' } }).key);
  const withDeps = stateKey({ ...goal, mvarDeps: ['?m.1'] });
  assert.equal(withDeps.certain, true);
  assert.notEqual(stateKey({ ...goal, mvarDeps: ['?m.2'] }).key, withDeps.key);

  const pool = createSessionPool({ projectRoot: rootA, factory: offlineFactory(), toolchain: 'tc' });
  const session = pool.acquire({ jobId: 'job', imports: ['Init'] });
  await session.compile({ ...probe(problems.init), projectRoot: rootA });
  await session.compile({ ...probe(problems.init), projectRoot: rootA });
  await session.compile({ ...probe(problems.init, 100), projectRoot: rootA });
  const { states } = pool.report().partitions[0];
  assert.deepEqual(states, { observed: 3, distinct: 2, repeatedCertain: 0, repeatedUncertain: 1 });
});

test('in the experiment, reuse mode changes simulated cost only, never which tasks are solved', async () => {
  const options = { arms: ['current'] };
  const suspend = (await runLeanExperiment({ ...options, reuse: 'suspend' })).arms[0];
  const retain = (await runLeanExperiment({ ...options, reuse: 'retain' })).arms[0];
  const outcome = arm => arm.rows.map(r => [r.id, r.status, r.charged.compilerCalls, r.proofSha256]);
  assert.deepEqual(outcome(suspend), outcome(retain));
  for (const armReport of [suspend, retain]) {
    const summary = summarizeReuse(armReport.reuse);
    assert.equal(summary.partitions, 2, 'Init and Std tasks occupy separate partitions');
    assert.equal(summary.calls, armReport.rows.reduce((sum, r) => sum + r.charged.explorationCalls, 0), 'final checks never use the pool');
    assert.equal(summary.failedCalls, 0);
  }
  assert.deepEqual([retain.reuse.summary.coldCalls, retain.reuse.summary.suspensions], [2, 0]);
  assert.deepEqual([suspend.reuse.summary.coldCalls, suspend.reuse.summary.suspensions], [4, 3]);
  assert.equal(suspend.reuse.summary.coldMs, 4 * 420);
  assert.equal(retain.reuse.summary.coldMs, 2 * 420);
  assert.ok(retain.reuse.summary.warmCalls > suspend.reuse.summary.warmCalls);
  assert.equal(retain.reuse.retainAcrossFinal, true);
});
