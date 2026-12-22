// Built-in synthetic suite for the offline Lean search experiment.
//
// Every outcome below is fixture data chosen to exercise one mechanism:
// ordering, scripted model fallback, lint repair, false closure, sublemma
// decomposition, import partitions and scoped retrieval. None of it is a
// claim about how real Lean, Mathlib or any model behaves, and solved counts
// produced from this suite are not evidence about real search performance.
// Declaration names use the `Fixture.` prefix and do not exist in any library.
import { canonicalDigest } from '../support.mjs';

const deepFreeze = value => {
  if (value && typeof value === 'object') { Object.values(value).forEach(deepFreeze); Object.freeze(value); }
  return value;
};

const nat = name => ({ name, type: 'Nat', typeHead: 'Nat' });
const eqGoal = (target, hypotheses) => ({ target, targetHead: 'Eq', hypotheses });

/** Fixture message in the recognized unused-simp-argument shape. */
export const unusedSimpArgumentMessage = name =>
  `This simp argument is unused:\n  ${name}\n\nHint: Omit it from the simp argument list.\n\nNote: This linter can be disabled with \`set_option linter.unusedSimpArgs false\``;

const LINT_TACTIC = 'simp [Fixture.mul_one, Fixture.add_zero, Fixture.zero_add]';
const HELD_OUT = ['heldout-double'];

export const BUILTIN_SUITE = deepFreeze({
  id: 'fva-offline-search-v1',
  description: 'Synthetic offline tasks. Outcomes are fixture data, not Lean or model results.',
  costModel: { coldImportMs: 400, elaborationMs: 20, residentBytesPerImport: 64 * 1024 * 1024 },
  index: {
    modules: {
      Init: { imports: [] },
      Std: { imports: ['Init'] },
      'FvaFixture.Goals': { imports: ['Init'] },
      'FvaFixture.Solutions': { imports: ['Init'] },
    },
    declarations: [
      { name: 'Fixture.add_zero_right', module: 'Init', order: 1, type: 'm + 0 = m', params: ['m'], family: 'arith' },
      { name: 'Fixture.two_mul_left', module: 'Init', order: 2, type: '2 * m = m + m', params: ['m'], family: 'arith' },
      { name: 'Fixture.mul_comm_any', module: 'Init', order: 3, type: 'a * b = b * a', params: ['a', 'b'], family: 'arith' },
      { name: 'Fixture.mul_one_right', module: 'Init', order: 4, type: 'm * 1 = m', params: ['m'], family: 'arith' },
      { name: 'Fixture.heldout_double', module: 'Init', order: 5, type: '2 * m = m + m', params: ['m'], family: 'heldout-double' },
      { name: 'Fixture.std_double', module: 'Std', order: 1, type: '2 * m = m + m', params: ['m'], family: 'arith' },
      { name: 'Fixture.early_goal_lemma', module: 'FvaFixture.Goals', order: 10, type: 'm + m = m + m', params: ['m'], family: 'arith' },
      { name: 'Fixture.later_double', module: 'FvaFixture.Goals', order: 30, type: '2 * m = m + m', params: ['m'], family: 'arith' },
      { name: 'Fixture.exp_retrieval_double_solution', module: 'FvaFixture.Solutions', order: 1, type: '2 * m = m + m',
        params: ['m'], role: 'benchmark-solution', solutionFor: 'exp_retrieval_double' },
    ],
  },
  tasks: [
    {
      // Closed early in the shared deterministic order; both arms should match.
      problem: { id: 'exp_add_zero', statement: 'theorem exp_add_zero (n : Nat) : n + 0 = n', imports: ['Init'], opens: [] },
      world: { theorem: 'exp_add_zero', root: 'g0', goals: { g0: eqGoal('n + 0 = n', [nat('n')]) }, tactics: { g0: { rfl: [] } } },
    },
    {
      // Only a tactic late in the current order closes it; the scripted model proposes it.
      problem: { id: 'exp_late_close', statement: 'theorem exp_late_close (n : Nat) : n * 1 = n', imports: ['Init'], opens: [] },
      world: { theorem: 'exp_late_close', root: 'g0', goals: { g0: eqGoal('n * 1 = n', [nat('n')]) }, tactics: { g0: { aesop: [] } } },
      script: { 'n * 1 = n': [{ proposals: [{ tactic: 'aesop' }], modelTokens: 120 }] },
    },
    {
      // Different import identity, so it occupies its own session partition.
      problem: { id: 'exp_std_partition', statement: 'theorem exp_std_partition (n : Nat) : 0 + n = n', imports: ['Std'], opens: [] },
      world: { theorem: 'exp_std_partition', root: 'g0', goals: { g0: eqGoal('0 + n = n', [nat('n')]) }, tactics: { g0: { simp_all: [] } } },
    },
    {
      // Exploration closes, final admission rejects an unused simp argument.
      problem: { id: 'exp_lint_simp', statement: 'theorem exp_lint_simp (n : Nat) : n * 1 + 0 = n', imports: ['Init'], opens: [] },
      world: {
        theorem: 'exp_lint_simp', root: 'g0', goals: { g0: eqGoal('n * 1 + 0 = n', [nat('n')]) },
        tactics: { g0: { [LINT_TACTIC]: [], 'simp [Fixture.mul_one, Fixture.add_zero]': [] } },
        finalWarnings: { g0: { [LINT_TACTIC]: [{ message: unusedSimpArgumentMessage('Fixture.zero_add'), span: 'Fixture.zero_add' }] } },
      },
      script: { 'n * 1 + 0 = n': [{ proposals: [{ tactic: LINT_TACTIC }], modelTokens: 150 }] },
    },
    {
      // Exploration closes, final admission reports an error. Not lint, so never repaired.
      problem: { id: 'exp_false_closure', statement: 'theorem exp_false_closure (n : Nat) : n + n = 2 * n', imports: ['Init'], opens: [] },
      world: {
        theorem: 'exp_false_closure', root: 'g0', goals: { g0: eqGoal('n + n = 2 * n', [nat('n')]) },
        tactics: { g0: { decide: [] } }, falseClosures: { g0: ['decide'] },
      },
      script: { 'n + n = 2 * n': [{ proposals: [{ tactic: 'decide' }], modelTokens: 80 }] },
    },
    {
      // Current order closes it directly; the prefix arm takes a sublemma route
      // through the engine's own have/continuation semantics, which costs more calls.
      problem: { id: 'exp_have_split', statement: 'theorem exp_have_split (a b : Nat) : a + b = b + a', imports: ['Init'], opens: [] },
      world: {
        theorem: 'exp_have_split', root: 'g0',
        goals: {
          g0: eqGoal('a + b = b + a', [nat('a'), nat('b')]),
          g1: eqGoal('b + a = a + b', [nat('a'), nat('b')]),
          g2: eqGoal('a + b = b + a', [nat('a'), nat('b'), { name: 'hswap', type: 'b + a = a + b', typeHead: 'Eq' }]),
        },
        tactics: { g0: { ring: [] }, g1: { omega: [] }, g2: { simp_all: [] } },
        haves: { g0: { 'b + a = a + b': ['g1', 'g2'] } },
      },
      script: { 'a + b = b + a': [{ proposals: [{ kind: 'have', name: 'hswap', type: 'b + a = a + b' }], modelTokens: 200 }] },
    },
    {
      // A visible imported lemma closes it. A later declaration and a benchmark
      // solution would also close it; both must stay out of retrieval.
      problem: { id: 'exp_retrieval_double', statement: 'theorem exp_retrieval_double (n : Nat) : 2 * n = n + n', imports: ['Init'], opens: [] },
      world: {
        theorem: 'exp_retrieval_double', root: 'g0', goals: { g0: eqGoal('2 * n = n + n', [nat('n')]) },
        tactics: { g0: {
          'simp [Fixture.two_mul_left]': [],
          'simp [Fixture.later_double]': [], 'rw [Fixture.later_double]': [],
          'simp [Fixture.exp_retrieval_double_solution]': [], 'simp [Fixture.heldout_double]': [], 'simp [Fixture.std_double]': [],
        } },
      },
      retrieval: {
        context: { module: 'FvaFixture.Goals', order: 20, heldOutFamilies: HELD_OUT },
        goal: eqGoal('2 * n = n + n', [nat('n')]), goldPremises: ['Fixture.two_mul_left'],
      },
    },
    {
      // Exact matching finds nothing; ranked lookup surfaces a general lemma.
      problem: { id: 'exp_retrieval_comm', statement: 'theorem exp_retrieval_comm (n : Nat) : 2 * n = n * 2', imports: ['Init'], opens: [] },
      world: {
        theorem: 'exp_retrieval_comm', root: 'g0', goals: { g0: eqGoal('2 * n = n * 2', [nat('n')]) },
        tactics: { g0: { 'rw [Fixture.mul_comm_any]': [] } },
      },
      retrieval: {
        context: { module: 'FvaFixture.Goals', order: 21, heldOutFamilies: HELD_OUT },
        goal: eqGoal('2 * n = n * 2', [nat('n')]), goldPremises: ['Fixture.mul_comm_any'],
      },
    },
  ],
});

/** Digest of a suite definition, recorded in every report. */
export const suiteDigest = suite => canonicalDigest(suite);
