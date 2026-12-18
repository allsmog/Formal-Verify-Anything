// Dependency-scoped lemma lookup (FVA-061). No future declaration, benchmark
// solution, held-out family member, unimported module or the goal itself may
// be returned, and cost is compared with deterministic matching. The
// declaration index is synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { BUILTIN_SUITE } from '../src/experiments/lean-fixtures.mjs';
import {
  RetrievalError, createScopedRetriever, deterministicMatch, importClosure, premiseProposals, rankedLookup,
  runRetrievalBenchmark, scopeDeclarations, verifyScope,
} from '../src/experiments/lean-retrieval.mjs';

const index = BUILTIN_SUITE.index;
const context = { theorem: 'exp_retrieval_double', imports: ['Init'], module: 'FvaFixture.Goals', order: 20, heldOutFamilies: ['heldout-double'] };
const goal = { target: '2 * n = n + n', hypotheses: [{ name: 'n', type: 'Nat' }] };
const FORBIDDEN = ['Fixture.later_double', 'Fixture.exp_retrieval_double_solution', 'Fixture.heldout_double', 'Fixture.std_double'];

test('scope keeps only imported and earlier declarations and counts each exclusion', () => {
  const scope = scopeDeclarations(index, context);
  assert.deepEqual(scope.visible.map(d => d.name),
    ['Fixture.early_goal_lemma', 'Fixture.add_zero_right', 'Fixture.two_mul_left', 'Fixture.mul_comm_any', 'Fixture.mul_one_right']);
  assert.deepEqual(scope.excluded, { malformed: 0, self: 0, solution: 1, heldOut: 1, future: 1, unimported: 1 });
  assert.deepEqual(scope.closure, ['Init']);
  assert.deepEqual(importClosure(index, ['Std']).modules, ['Init', 'Std'], 'closure is transitive');
  assert.deepEqual(importClosure(index, ['Mathlib']).unknown, ['Mathlib'], 'unknown imports contribute nothing');
  const withoutHeldOut = scopeDeclarations(index, { ...context, heldOutFamilies: [] });
  assert.ok(withoutHeldOut.visible.some(d => d.name === 'Fixture.heldout_double'), 'held-out exclusion is driven by the context');
});

test('a perfect future match is reachable without scoping but never returned with it', () => {
  const unscoped = deterministicMatch(goal, index.declarations).premises;
  for (const name of ['Fixture.later_double', 'Fixture.exp_retrieval_double_solution', 'Fixture.heldout_double', 'Fixture.std_double'])
    assert.ok(unscoped.includes(name), `fixture sanity: ${name} would match if leaked`);
  const { visible } = scopeDeclarations(index, context);
  for (const found of [deterministicMatch(goal, visible).premises, rankedLookup(goal, visible, { k: 10 }).premises])
    for (const name of FORBIDDEN) assert.ok(!found.includes(name), `${name} leaked`);
  assert.deepEqual(deterministicMatch(goal, visible).premises, ['Fixture.two_mul_left']);
});

test('a separately written verifier flags every out-of-scope premise kind', () => {
  const indexWithSelf = { ...index, declarations: [...index.declarations,
    { name: 'exp_retrieval_double', module: 'FvaFixture.Goals', order: 20, type: '2 * m = m + m', params: ['m'] }] };
  const violations = verifyScope([...FORBIDDEN, 'Fixture.unknown', 'exp_retrieval_double', 'Fixture.two_mul_left'], indexWithSelf, context);
  assert.deepEqual(violations.map(v => [v.name, v.reason]), [
    ['Fixture.later_double', 'future_declaration'],
    ['Fixture.exp_retrieval_double_solution', 'solution'],
    ['Fixture.heldout_double', 'held_out'],
    ['Fixture.std_double', 'not_imported'],
    ['Fixture.unknown', 'unknown_or_ambiguous'],
    ['exp_retrieval_double', 'self'],
  ]);
  assert.equal(scopeDeclarations(indexWithSelf, context).excluded.self, 1);
});

test('a declaration at the goal position is future, and malformed or duplicate entries fail closed', () => {
  const atGoal = { name: 'Fixture.same_position', module: 'FvaFixture.Goals', order: 20, type: '2 * m = m + m', params: ['m'] };
  const malformed = [
    { name: 'Fixture.no_order', module: 'Init', type: '2 * m = m + m' },
    { name: 'Fixture.negative', module: 'Init', order: -1, type: '2 * m = m + m' },
    { name: 'bad name', module: 'Init', order: 1, type: '2 * m = m + m' },
    { name: 'Fixture.dup', module: 'Init', order: 7, type: '2 * m = m + m' },
    { name: 'Fixture.dup', module: 'Init', order: 8, type: '2 * m = m + m' },
    null,
  ];
  const extended = { ...index, declarations: [...index.declarations, atGoal, ...malformed] };
  const scope = scopeDeclarations(extended, context);
  assert.equal(scope.excluded.future, 2);
  assert.equal(scope.excluded.malformed, 6);
  assert.ok(!scope.visible.some(d => ['Fixture.same_position', 'Fixture.dup', 'Fixture.no_order'].includes(d.name)));
  assert.deepEqual(verifyScope(['Fixture.dup', 'Fixture.same_position'], extended, context).map(v => v.reason), ['unknown_or_ambiguous', 'future_declaration']);
  for (const bad of [null, {}, { ...context, order: 1.5 }, { ...context, imports: 'Init' }])
    assert.throws(() => scopeDeclarations(index, bad), RetrievalError);
  assert.throws(() => rankedLookup(goal, [], { k: 0 }), RetrievalError);
});

test('ranked lookup is deterministic, ties break by code-unit order, and only guard-valid proposals are emitted', () => {
  const { visible } = scopeDeclarations(index, context);
  const ranked = rankedLookup(goal, visible, { k: 3 });
  assert.deepEqual(ranked.premises, ['Fixture.two_mul_left', 'Fixture.early_goal_lemma', 'Fixture.mul_comm_any']);
  assert.deepEqual(rankedLookup(goal, [...visible].reverse(), { k: 3 }).premises, ranked.premises);
  assert.deepEqual(premiseProposals(['Fixture.ok']).map(p => p.tactic), ['simp [Fixture.ok]', 'rw [Fixture.ok]']);
  assert.deepEqual(premiseProposals(['Fixture.sorry', 'Lean.Elab.x', 'Fixture.admit']), []);
});

test('the scoped retriever logs premise IDs and cost per call', () => {
  const retriever = createScopedRetriever(index, context, { k: 3 });
  const first = retriever.retrieve(goal);
  assert.deepEqual(first.premiseIds, ['Fixture.two_mul_left', 'Fixture.early_goal_lemma', 'Fixture.mul_comm_any']);
  assert.deepEqual(first.exact, ['Fixture.two_mul_left']);
  assert.equal(first.cost.comparisons, 10, 'both methods scan the five visible declarations');
  retriever.retrieve({ target: '2 * n = n * 2', hypotheses: [{ name: 'n', type: 'Nat' }] });
  assert.equal(retriever.log.length, 2);
});

test('benchmark compares ranked lookup cost with deterministic matching on the same scope', () => {
  const report = runRetrievalBenchmark({ index, tasks: BUILTIN_SUITE.tasks, k: 3 });
  assert.deepEqual([report.status, report.scopeViolations], ['OK', 0]);
  assert.deepEqual(report.rows.map(r => r.id), ['exp_retrieval_double', 'exp_retrieval_comm']);
  assert.deepEqual([report.deterministic.hitRate, report.ranked.hitRate], [0.5, 1]);
  assert.deepEqual([report.deterministic.comparisons, report.ranked.comparisons], [10, 10]);
  assert.ok(report.ranked.tokenOps > report.deterministic.tokenOps);
  assert.equal(report.additionalCost.tokenOps, report.ranked.tokenOps - report.deterministic.tokenOps);
  const comm = report.rows.find(r => r.id === 'exp_retrieval_comm');
  assert.deepEqual([comm.deterministic.premiseIds, comm.ranked.premiseIds],
    [[], ['Fixture.two_mul_left', 'Fixture.mul_comm_any', 'Fixture.mul_one_right']]);
  for (const row of report.rows) for (const method of ['deterministic', 'ranked'])
    for (const name of FORBIDDEN) assert.ok(!row[method].premiseIds.includes(name));
});

test('task fixtures cannot widen scope by overriding imports or the theorem identity', () => {
  const task = BUILTIN_SUITE.tasks.find(t => t.id === 'exp_retrieval_double' || t.problem.id === 'exp_retrieval_double');
  const widened = { ...task, retrieval: { ...task.retrieval, context: { ...task.retrieval.context, imports: ['Std'], theorem: 'other' } } };
  const report = runRetrievalBenchmark({ index, tasks: [widened], k: 10 });
  assert.equal(report.status, 'OK');
  assert.ok(!report.rows[0].ranked.premiseIds.includes('Fixture.std_double'), 'pinned problem imports win over fixture overrides');
  assert.equal(report.rows[0].excluded.unimported, 1);
});
