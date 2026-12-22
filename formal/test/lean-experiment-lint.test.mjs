// One recognized-lint proof-body repair (FVA-044). The theorem, imports,
// opens, heartbeat budget, dependencies and warning policy must stay fixed.
// Compiler outcomes come from a synthetic offline world.
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { FINAL_VALIDATION_POLICY, assessFinal } from '../src/compiler.mjs';
import { renderStandalone, sha256, validateProblem } from '../src/guard.mjs';
import { sha256Hex } from '../src/providers/lean.mjs';
import {
  LINT_REPAIR_CALLS, attemptLintRepair, lintRepairFromEngineResult, planLintRepair, recognizeLint,
} from '../src/experiments/lean-lint-repair.mjs';
import { unusedSimpArgumentMessage } from '../src/experiments/lean-fixtures.mjs';
import { createOfflineCompile, installOfflineProject, offlineReplay, simulateLean, validateWorlds } from '../src/experiments/lean-offline-world.mjs';

const HB = 200_000;
const problem = Object.freeze({ id: 'lint_demo', statement: 'theorem lint_demo (n : Nat) : n * 1 + 0 = n', imports: ['Init'], opens: [] });
const LINTED = 'simp [Fixture.a, Fixture.b, Fixture.c]';
const REPAIRED = 'simp [Fixture.a, Fixture.c]';
const world = {
  theorem: 'lint_demo', root: 'g0',
  goals: { g0: { target: 'n * 1 + 0 = n', targetHead: 'Eq', hypotheses: [{ name: 'n', type: 'Nat', typeHead: 'Nat' }] } },
  tactics: { g0: { [LINTED]: [], [REPAIRED]: [], 'simp [Fixture.x, Fixture.y]': [], 'simp [Fixture.y]': [] } },
  finalWarnings: { g0: {
    [LINTED]: [{ message: unusedSimpArgumentMessage('Fixture.b'), span: 'Fixture.b' }],
    'simp [Fixture.x, Fixture.y]': [{ message: unusedSimpArgumentMessage('Fixture.x'), span: 'Fixture.x' }],
    'simp [Fixture.y]': [{ message: 'unexpected follow-up warning', span: 'Fixture.y' }],
  } },
};
const worlds = validateWorlds([world]);
const unusedTactic = name => `'${name}' tactic does nothing\n\nNote: This linter can be disabled with \`set_option linter.unusedTactic false\``;
const unusedVariable = 'unused variable `h`\n\nNote: This linter can be disabled with `set_option linter.unusedVariables false`';
const render = body => renderStandalone(validateProblem(problem), body, HB);

const temps = [];
test.after(async () => { await Promise.all(temps.map(dir => rm(dir, { recursive: true, force: true }))); });
async function root() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fva-lint-test-'));
  temps.push(dir);
  await installOfflineProject(dir);
  return dir;
}

function rejected(body) {
  const source = render(body);
  const result = simulateLean(worlds, source, 'final', { fileName: 'lint_demo.lean' });
  return { source, diagnostics: result.diagnostics, reason: assessFinal(result, problem.id).reason };
}

const attempt = async (overrides = {}) => {
  const projectRoot = overrides.projectRoot ?? await root();
  const compile = overrides.compile ?? createOfflineCompile(worlds);
  const { source, diagnostics, reason } = rejected(LINTED);
  const outcome = await attemptLintRepair({ problem, source, heartbeats: HB, diagnostics, rejectionReason: reason,
    remainingCalls: LINT_REPAIR_CALLS, projectRoot, compile, replay: offlineReplay, ...overrides });
  return { outcome, compile, projectRoot };
};

test('recognition covers only exact lint shapes and leaves the unused-variable policy alone', () => {
  assert.equal(recognizeLint({ severity: 'warning', message: unusedSimpArgumentMessage('Fixture.b') }).id, 'unused_simp_argument');
  assert.equal(recognizeLint({ severity: 'warning', message: unusedSimpArgumentMessage('Fixture.b') }).quoted, 'Fixture.b');
  assert.equal(recognizeLint({ severity: 'warning', message: unusedTactic('skip') }).id, 'unused_tactic');
  assert.equal(recognizeLint({ severity: 'warning', message: unusedVariable }).id, 'permitted_unused_variable');
  for (const message of ['This simp argument is unused:\n  Fixture.b', `${unusedTactic('skip')} extra`, `prefix ${unusedTactic('skip')}`,
    'declaration uses something odd', unusedSimpArgumentMessage('Fixture.b').replace('unusedSimpArgs', 'unusedVariables')])
    assert.equal(recognizeLint({ severity: 'warning', message }), null, message);
  assert.equal(recognizeLint({ severity: 'error', message: unusedTactic('skip') }), null);
});

test('a recognized unused simp argument is removed once and admitted by two fresh unchanged checks', async () => {
  const { outcome, compile } = await attempt();
  assert.equal(outcome.status, 'ADMITTED', JSON.stringify(outcome));
  assert.equal(outcome.chargedCompilerCalls, LINT_REPAIR_CALLS);
  assert.equal(compile.calls.length, 2);
  assert.deepEqual(outcome.edits, [{ line: 7, lint: 'unused_simp_argument', kind: 'remove_simp_argument', removed: 'Fixture.b' }]);
  assert.equal(outcome.source, render(REPAIRED));
  assert.equal(outcome.statementSha256, sha256(problem.statement));
  assert.equal(outcome.validationPolicy, FINAL_VALIDATION_POLICY);
  assert.deepEqual(outcome.checks.map(c => [c.kind, c.accepted]), [['final', true], ['recheck', true]]);
  assert.notEqual(outcome.repaired.packageId, outcome.original.packageId, 'a new proof package gets a new identity');
  assert.equal(outcome.supersedes, outcome.original.packageId);
  assert.equal(outcome.repaired.sourceSha256, sha256Hex(outcome.source));
  assert.ok(!/set_option|linter/u.test(outcome.source.split(':= by')[1]), 'no linter option is ever inserted');
});

test('the repair keeps every byte outside the proof body', async () => {
  const { outcome } = await attempt();
  const original = render(LINTED);
  const [head] = original.split(LINTED);
  assert.ok(outcome.source.startsWith(head));
  assert.ok(outcome.source.endsWith(`\n\n#fva_audit ${problem.id}\n`));
  assert.equal(outcome.source.length, original.length - 'Fixture.b, '.length);
});

test('no retry without a lint-only rejection, sufficient budget and an unused repair allowance', async () => {
  const { source, diagnostics } = rejected(LINTED);
  const base = { problem, source, heartbeats: HB, diagnostics, rejectionReason: 'rejected_warning', remainingCalls: 2, projectRoot: await root() };
  const cases = [
    [{ rejectionReason: 'axiom_audit' }, 'not_lint_rejection'],
    [{ rejectionReason: 'unsolved_goals' }, 'not_lint_rejection'],
    [{ priorRepairs: 1 }, 'repair_limit'],
    [{ remainingCalls: 1 }, 'compiler_budget'],
    [{ remainingCalls: undefined }, 'compiler_budget'],
    [{ diagnostics: [...diagnostics, { severity: 'error', message: 'unsolved goals', start: null, end: null }] }, 'errors_present'],
    [{ diagnostics: [...diagnostics, { severity: 'warning', message: 'declaration uses something odd', start: null, end: null }] }, 'unrecognized_warning'],
    [{ diagnostics: [{ severity: 'warning', message: unusedVariable, start: null, end: null }] }, 'no_recognized_lint'],
  ];
  for (const [override, reason] of cases) {
    const compile = createOfflineCompile(worlds);
    const outcome = await attemptLintRepair({ ...base, compile, ...override });
    assert.deepEqual([outcome.status, outcome.reason, outcome.chargedCompilerCalls, compile.calls.length], ['NOT_ATTEMPTED', reason, 0, 0], reason);
  }
});

test('repairs that would touch the statement, mislocate the span or change meaning are refused before compiling', async () => {
  const { source, diagnostics } = rejected(LINTED);
  const warning = diagnostics.find(d => d.severity === 'warning');
  const plan = overrides => planLintRepair({ problem, source, heartbeats: HB, diagnostics: [warning], ...overrides });
  assert.equal(plan({}).status, 'PLANNED');
  const moved = { ...warning, start: { line: 6, column: 8 }, end: { line: 6, column: 17 } };
  assert.equal(plan({ diagnostics: [moved] }).reason, 'span_outside_proof');
  const shifted = { ...warning, start: { ...warning.start, column: warning.start.column - 1 }, end: { ...warning.end, column: warning.end.column - 1 } };
  assert.equal(plan({ diagnostics: [shifted] }).reason, 'span_text_mismatch');
  const misquoted = { ...warning, message: unusedSimpArgumentMessage('Fixture.c') };
  assert.equal(plan({ diagnostics: [misquoted] }).reason, 'span_text_mismatch');
  assert.equal(plan({ diagnostics: [{ ...warning, start: null }] }).reason, 'span_unavailable');
  assert.equal(plan({ diagnostics: [{ ...warning, end: { line: warning.start.line + 1, column: 3 } }] }).reason, 'span_unavailable');
  const changed = { ...problem, statement: 'theorem lint_demo (n : Nat) : n = n' };
  assert.equal(plan({ problem: changed }).reason, 'original_guard_rejected');
  assert.equal(plan({ heartbeats: HB + 1 }).reason, 'original_guard_rejected');
  assert.equal(plan({ source: source.replace('import Init', 'import Mathlib') }).reason, 'original_guard_rejected');
});

test('line deletion is limited to an exact whole-line tactic that leaves every block nonempty', () => {
  const plan = (body, line, from, to, message) => planLintRepair({ problem, source: render(body), heartbeats: HB,
    diagnostics: [{ severity: 'warning', message, start: { line, column: from }, end: { line, column: to } }] });
  const ok = plan('omega\nskip', 8, 2, 6, unusedTactic('skip'));
  assert.equal(ok.status, 'PLANNED');
  assert.equal(ok.source, render('omega'));
  assert.equal(plan('skip', 7, 2, 6, unusedTactic('skip')).reason, 'repair_empties_proof');
  assert.equal(plan('constructor\n·\n  skip\n·\n  omega', 9, 4, 8, unusedTactic('skip')).reason, 'repair_empties_block');
  assert.equal(plan('omega\nskip', 8, 2, 5, unusedTactic('skip')).reason, 'span_text_mismatch');
  assert.equal(plan('omega\nskip', 8, 2, 6, unusedTactic('done')).reason, 'span_text_mismatch');
  const emptied = plan('simp [Fixture.a]', 7, 8, 17, unusedSimpArgumentMessage('Fixture.a'));
  assert.equal(emptied.status, 'PLANNED');
  assert.equal(emptied.source, render('simp'));
  assert.equal(plan('omega [Fixture.a]', 7, 9, 18, unusedSimpArgumentMessage('Fixture.a')).reason, 'not_a_simp_argument');
});

test('a repaired proof that still fails is rejected with its evidence and never retried again', async () => {
  const body = 'simp [Fixture.x, Fixture.y]';
  const { source, diagnostics, reason } = rejected(body);
  assert.equal(reason, 'rejected_warning');
  const projectRoot = await root();
  const compile = createOfflineCompile(worlds);
  const outcome = await attemptLintRepair({ problem, source, heartbeats: HB, diagnostics, rejectionReason: reason,
    remainingCalls: 5, projectRoot, compile });
  assert.deepEqual([outcome.status, outcome.reason, outcome.chargedCompilerCalls], ['REJECTED', 'rejected_warning', 1]);
  assert.equal(outcome.checks.length, 1);
  assert.match(outcome.checks[0].stdout, /unexpected follow-up warning/u, 'native output of the failed check is kept');
  const again = await attemptLintRepair({ problem, source: render('simp [Fixture.y]'), heartbeats: HB, diagnostics: [],
    rejectionReason: 'rejected_warning', remainingCalls: 5, projectRoot, compile, replay: offlineReplay, priorRepairs: 1 });
  assert.deepEqual([again.status, again.reason], ['NOT_ATTEMPTED', 'repair_limit']);
  assert.equal(compile.calls.length, 1);
});

test('a dependency change during the repair checks rejects the repaired package', async () => {
  const projectRoot = await root();
  const inner = createOfflineCompile(worlds);
  let calls = 0;
  const compile = async (...args) => {
    if (++calls === 1) await appendFile(path.join(projectRoot, 'lakefile.toml'), '# changed during repair\n');
    return inner(...args);
  };
  const { outcome } = await attempt({ projectRoot, compile });
  assert.deepEqual([outcome.status, outcome.reason, outcome.chargedCompilerCalls], ['REJECTED', 'dependencies_changed', 2]);
  assert.ok(!('source' in outcome));
});

test('the engine adapter repairs only the exact rejected source it can still verify', async () => {
  const projectRoot = await root();
  const { source, diagnostics, reason } = rejected(LINTED);
  await writeFile(path.join(projectRoot, 'candidate.lean'), source);
  const engineResult = {
    finalCandidates: [{ id: 'c0', status: 'REJECTED', reason, sourceHash: sha256Hex(source), rejectedEvidenceId: 'ev_1' }],
    attempts: [{ evidenceId: 'ev_1', kind: 'final', sourceFile: 'candidate.lean', diagnostics }],
  };
  const ok = await lintRepairFromEngineResult(engineResult, { problem, heartbeats: HB, projectRoot, remainingCalls: 2, compile: createOfflineCompile(worlds), replay: offlineReplay });
  assert.deepEqual([ok.status, ok.candidate], ['ADMITTED', 'c0']);
  assert.equal((await lintRepairFromEngineResult({ finalCandidates: [], attempts: [] }, { problem, heartbeats: HB, projectRoot, remainingCalls: 2 })).reason,
    'no_lint_rejected_candidate');
  const missing = { ...engineResult, attempts: [] };
  assert.equal((await lintRepairFromEngineResult(missing, { problem, heartbeats: HB, projectRoot, remainingCalls: 2 })).reason, 'candidate_evidence_missing');
  await writeFile(path.join(projectRoot, 'candidate.lean'), source.replace('Fixture.b', 'Fixture.z'));
  const compile = createOfflineCompile(worlds);
  const tampered = await lintRepairFromEngineResult(engineResult, { problem, heartbeats: HB, projectRoot, remainingCalls: 2, compile });
  assert.deepEqual([tampered.status, tampered.reason, compile.calls.length], ['REFUSED', 'candidate_source_changed', 0]);
});
