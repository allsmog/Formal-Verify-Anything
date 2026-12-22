import test from 'node:test';
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { readCounterexample, readSearch } from '../src/refute.mjs';
import { PROJECT_ROOT, refuteTool, writeModelTool } from '../src/tools.mjs';

const integration = process.env.FVA_INTEGRATION === '1';
const hit = '\n===================\nFound a counter-example!\nstock := 1\nxs := [(0, 1), (2, 1)]\nguard: 1 ≤ 1\nissue: 2 ≤ 1 does not hold\n(0 shrinks)\n-------------------\n';
const run = (diagnostics, extra = {}) => ({ exitCode: 0, timedOut: false, diagnostics, ...extra });
const error = message => ({ severity: 'error', message });

test('the report of a search gives the values and the claim that fails', () => {
  const found = readCounterexample(hit);
  assert.deepEqual(found.values, [{ name: 'stock', value: '1' }, { name: 'xs', value: '[(0, 1), (2, 1)]' }]);
  assert.equal(found.fails, '2 ≤ 1');
  assert.equal(readCounterexample('type mismatch'), null);
});

test('each way a search can end has its own status, and none says that a statement is proved', () => {
  assert.equal(readSearch(run([error(hit)], { exitCode: 1 })).status, 'COUNTEREXAMPLE');
  assert.equal(readSearch(run([{ severity: 'information', message: hit }])).status, 'NONE_FOUND', 'only an error from the search can report a hit');
  assert.equal(readSearch(run([{ severity: 'information', message: 'Unable to find a counter-example' }])).status, 'NONE_FOUND');
  assert.equal(readSearch(run([{ severity: 'warning', message: 'Gave up after failing to generate values that fulfill the preconditions 9 times.' }])).status, 'GAVE_UP');
  assert.equal(readSearch(run([error('Failed to create a `testable` instance for `x`')], { exitCode: 1 })).status, 'NOT_TESTABLE');
  assert.equal(readSearch(run([error('unknown identifier')], { exitCode: 1 })).status, 'ERROR');
  assert.equal(readSearch(run([], { exitCode: 1 })).status, 'ERROR', 'a failed run is never a quiet success');
  assert.equal(readSearch(run([], { timedOut: true, exitCode: null })).status, 'TIMEOUT');
  assert.equal(readSearch(run([], { launchError: 'no lake', exitCode: null })).status, 'ERROR');
});

test('the search refuses bad limits and proof shortcuts before Lean starts', async () => {
  const problem = { id: 't', statement: 'theorem t (a : Nat) : a = 0', imports: ['Init'] };
  for (const [args, pattern] of [[{ tests: 0 }, /tests/], [{ maxSize: 1.5 }, /maxSize/], [{ seed: 'x' }, /seed/], [{ setup: 'sorry' }, /forbidden/], [{ setup: 'run_tac x' }, /forbidden/]])
    await assert.rejects(refuteTool({ problem, ...args }), pattern);
});

// The seat pool of a small shop. Step (k, id): k = 0 holds a seat, 1 pays for a hold, 2 fires its timer.
const pool = fixed => `import Init
namespace FormalVerify.Models.FvaTestPool
structure Pool where
  free : Nat
  held : List Nat
  sold : List Nat
  next : Nat
  paid : Nat
def step (p : Pool) (s : Nat × Nat) : Pool :=
  match s.1 % 3 with
  | 0 => if p.free = 0 then p else { p with free := p.free - 1, held := p.next :: p.held, next := p.next + 1 }
  | 1 => if s.2 ∈ p.held then { p with held := p.held.erase s.2, sold := s.2 :: p.sold, paid := p.paid + 1 } else p
  | _ => if s.2 ∈ p.held then { p with held := p.held.erase s.2, free := p.free + 1 }
         else if ${fixed ? 'False' : 's.2 ∈ p.sold'} then { p with sold := p.sold.erase s.2, free := p.free + 1 } else p
def run (capacity : Nat) (steps : List (Nat × Nat)) : Pool := steps.foldl step ⟨capacity, [], [], 0, 0⟩
end FormalVerify.Models.FvaTestPool
`;

test('real Lean finds the call sequence that oversells, and none after the fix', { skip: !integration, timeout: 600000 }, async t => {
  t.after(() => rm(path.join(PROJECT_ROOT, 'FormalVerify/Models/FvaTestPool.lean'), { force: true }));
  const problem = { id: 't', statement: 'theorem t (steps : List (Nat × Nat)) : (run 1 steps).paid ≤ 1',
    imports: ['FormalVerify.Models.FvaTestPool'], opens: ['FormalVerify.Models.FvaTestPool'] };
  const search = { problem, tests: 20000, maxSize: 12 };
  assert.equal((await writeModelTool({ name: 'FvaTestPool', source: pool(false) })).status, 'BUILT');
  const found = await refuteTool(search);
  assert.equal(found.status, 'COUNTEREXAMPLE', JSON.stringify(found));
  assert.equal(found.counterexample.values[0].name, 'steps');
  t.diagnostic(`${found.counterexample.values[0].value} breaks ${found.counterexample.fails}`);
  assert.equal(found.evidenceId, undefined, 'a search is never evidence');
  assert.equal((await writeModelTool({ name: 'FvaTestPool', source: pool(true) })).status, 'BUILT');
  assert.equal((await refuteTool(search)).status, 'NONE_FOUND');
});
