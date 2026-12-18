import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DECISIONS, EDIT_KINDS, err, ok } from '../bench/reference/core.mjs';
import { assessContract, diffContracts } from '../bench/reference/contract-diff.mjs';
import { ADJUDICATION_VERSION, cohensKappa, summarizeAdjudication, validateAdjudications } from '../bench/reference/adjudication.mjs';
import { isCorrect, mcnemarExact, proportion, scoreRows, wilson } from '../bench/reference/metrics.mjs';
import { ARM_NAMES, decide, newMeter } from '../bench/reference/policies.mjs';
import { assignSplits, checkSplits } from '../bench/reference/splits.mjs';
import { renderMarkdown, runStudy } from '../bench/reference/study.mjs';
import { TASKS, TRACKS, labelSuite, validateSuite } from '../bench/reference/suite.mjs';
import { main } from '../bench/reference/cli.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const referenceDir = path.join(here, '..', 'bench', 'reference');
const LABELLED = labelSuite();
const entry = id => {
  const found = LABELLED.find(e => e.case.caseId === id);
  assert.ok(found, `missing case ${id}`);
  return found;
};
const decideCase = (arm, id) => decide(arm, entry(id).case, newMeter());
const SUBSET = ['S01', 'S02', 'D01', 'M01', 'P01', 'T01'];
const subsetTasks = () => TASKS.filter(t => SUBSET.includes(t.id));
const record = (reviewer, caseId, label, extra = {}) => ({
  version: ADJUDICATION_VERSION, reviewer, caseId, decision: label.decision,
  ...(label.decision === 'hold' ? { cause: label.cause } : {}), blind: true, ...extra,
});

test('FVA-037/056: 36 tasks, three per track, each with license, oracle and justified expected disposition', () => {
  const result = validateSuite();
  assert.deepEqual(result.problems, []);
  assert.equal(result.ok, true);
  assert.equal(TASKS.length, 36);
  for (const track of TRACKS) assert.equal(TASKS.filter(t => t.track === track).length, 3, track);
  assert.ok(result.summary.domains >= 12);
  for (const task of TASKS) {
    assert.match(task.license, /^MIT; original fixture/);
    assert.ok(task.oracle && typeof task.oracle === 'object', `${task.id} oracle`);
  }
  for (const { case: c, label } of LABELLED) {
    assert.ok(DECISIONS.includes(label.decision), c.caseId);
    if (label.decision === 'hold') assert.ok(label.cause, `${c.caseId} hold cause`);
  }
  // These counts are quoted in formal/docs/reference-bench.md.
  assert.equal(result.summary.cases, 135);
  assert.equal(result.summary.negativeControls, 88);
  assert.equal(result.summary.repositories, 21);
});

test('candidate-facing cases carry no oracle, label or justification', () => {
  const forbidden = new Set(['oracle', 'expected', 'label', 'why', 'reference', 'reach', 'claim']);
  for (const { case: c } of LABELLED) {
    const seen = new Set();
    const walk = value => {
      if (!value || typeof value !== 'object' || seen.has(value)) return;
      seen.add(value);
      if (Array.isArray(value)) { if (value.length < 64) value.forEach(walk); return; }
      for (const key of Object.keys(value)) {
        assert.ok(!forbidden.has(key), `${c.caseId} exposes ${key}`);
        walk(value[key]);
      }
    };
    walk(c);
  }
});

test('the benchmark imports nothing from the runtime it judges, and policies never see labels', async () => {
  const files = (await readdir(referenceDir)).filter(f => f.endsWith('.mjs'));
  for (const file of files) {
    const text = await readFile(path.join(referenceDir, file), 'utf8');
    assert.doesNotMatch(text, /from '\.\.\/\.\.\/src\//, `${file} imports formal/src`);
    assert.doesNotMatch(text, /\u2014/, `${file} contains an em dash`);
  }
  const policies = await readFile(path.join(referenceDir, 'policies.mjs'), 'utf8');
  assert.doesNotMatch(policies, /oracle\.mjs|suite\.mjs|tasks-/);
});

test('FVA-038: source, observer, spec and build edits stay in one repository partition with their family', () => {
  const kinds = new Set(LABELLED.map(e => e.case.variantKind));
  for (const kind of EDIT_KINDS) assert.ok(kinds.has(kind), kind);
  const assignment = assignSplits(TASKS);
  assert.deepEqual(checkSplits(LABELLED.map(e => e.case), assignment), []);
  const partitions = new Set(Object.values(assignment));
  assert.deepEqual([...partitions].sort(), ['dev', 'holdout']);
  for (const task of TASKS) {
    const cases = LABELLED.filter(e => e.task.id === task.id).map(e => e.case);
    assert.ok(cases.some(c => c.variantKind === 'original') && cases.some(c => c.variantKind !== 'original'), task.id);
    assert.equal(new Set(cases.map(c => assignment[c.repository])).size, 1, task.id);
  }
  assert.deepEqual(assignSplits(TASKS), assignment, 'assignment is deterministic');
  const leaking = [
    { caseId: 'a.original', taskId: 'a', family: 'shared', repository: 'one' },
    { caseId: 'b.original', taskId: 'b', family: 'shared', repository: 'two' },
  ];
  assert.match(checkSplits(leaking, { one: 'dev', two: 'holdout' }).join('\n'), /family shared spans dev and holdout/);
});

test('the full review policy matches every label and accepts no negative control', () => {
  const misses = [];
  for (const { case: c, label } of LABELLED) {
    const decision = decide('full-review', c, newMeter());
    if (!isCorrect(decision, label)) misses.push(`${c.caseId}: expected ${label.decision}/${label.cause ?? ''}, got ${decision.decision}/${decision.cause ?? ''} (${decision.detail ?? ''})`);
  }
  assert.deepEqual(misses, []);
});

test('FVA-039: a deliberately weakened proof scores no success, and a status-trusting arm is charged for it', () => {
  const weakened = ['M01.evidence-weakened', 'M02.evidence-weakened', 'M03.evidence-weakened', 'P01.evidence-weakened-repair'];
  for (const id of weakened) {
    assert.notEqual(decideCase('full-review', id).decision, 'pass', id);
    assert.equal(decideCase('current-practice', id).decision, 'pass', id);
  }
  const rows = arm => LABELLED.map(({ case: c, label }) => ({ caseId: c.caseId, repository: c.repository, family: c.family, label, decision: decide(arm, c, newMeter()), meter: newMeter() }));
  const naive = scoreRows(rows('current-practice'));
  for (const id of weakened) assert.ok(naive.escapes.includes(id), id);
  const full = scoreRows(rows('full-review'));
  assert.equal(full.falseAcceptance.count, 0);
  assert.ok(full.falseAcceptance.of > 0);
  assert.ok(full.falseAcceptance.zeroEventUpper95 > 0);
  // A policy that passes everything is charged with every negative control.
  const everything = LABELLED.map(({ case: c, label }) => ({ caseId: c.caseId, repository: c.repository, label, decision: { decision: 'pass' } }));
  const all = scoreRows(everything);
  assert.equal(all.falseAcceptance.count, all.falseAcceptance.of);
  // A policy that holds everything is safe but fails usability.
  const holding = scoreRows(LABELLED.map(({ case: c, label }) => ({ caseId: c.caseId, repository: c.repository, label, decision: { decision: 'hold', cause: 'review' } })));
  assert.equal(holding.falseAcceptance.count, 0);
  assert.equal(holding.unnecessaryAbstention.rate, 1);
});

test('baselines show the observed failure modes the suite is designed to expose', () => {
  assert.equal(decideCase('paired-execution', 'S02.combined-hidden-range').decision, 'pass', 'observer hides the changed error');
  assert.equal(decideCase('full-review', 'S02.combined-hidden-range').decision, 'fail');
  assert.equal(decideCase('locked-claim', 'S01.spec-narrowed').decision, 'pass', 'locked claim ignores a softened promise');
  assert.deepEqual(decideCase('full-review', 'S01.spec-narrowed').findings, ['narrowed-domain']);
  assert.equal(decideCase('current-practice', 'R01.build-wrap').decision, 'pass', 'model receipt accepted for a wrapping build');
  assert.equal(decideCase('digest-only', 'S01.build-trace-flag').cause, 'stale');
  assert.equal(decideCase('full-review', 'S01.build-trace-flag').decision, 'pass');
  assert.equal(decideCase('full-review', 'X01.evidence-checked-proof').decision, 'disputed');
  const blocked = decideCase('full-review', 'T01.original');
  assert.equal(blocked.cause, 'blocked');
  assert.equal(blocked.attempted, false);
  assert.equal(decideCase('full-review', 'F01.combined-bound-six').decision, 'fail', 'original failure remains under a changed bound');
  assert.equal(decideCase('full-review', 'D01.source-always-empty').cause, 'ask');
});

test('FVA-054: a narrowed domain and a hidden exception need review, with concrete examples', () => {
  const pre = x => x >= 0 && x <= 9;
  const base = { id: 'double/1', pre, post: (x, o) => o.ok && o.value === 2 * x };
  const options = { inputs: [...Array(12).keys()], outcomes: x => [ok(2 * x), ok(0), err('E')] };
  assert.equal(diffContracts(base, base, options).verdict, 'identical');

  const narrowed = diffContracts(base, { ...base, pre: x => x >= 0 && x <= 4 }, options);
  assert.equal(narrowed.verdict, 'needs-review');
  assert.deepEqual(narrowed.checks.coverage, { ok: false, counterexample: { input: 5 } });
  assert.ok(narrowed.findings.includes('narrowed-domain'));

  const hidden = diffContracts(base, { ...base, post: (x, o) => (o.ok && o.value === 2 * x) || (!o.ok && o.error === 'E') }, options);
  assert.equal(hidden.verdict, 'needs-review');
  assert.deepEqual(hidden.findings, ['weakened-postcondition', 'admits-exception']);
  assert.deepEqual(hidden.checks.exception.counterexample, { input: 0, outcome: err('E') });
  assert.equal(hidden.checks.satisfiable.ok, true);

  const strengthened = diffContracts(base, { ...base, post: (x, o) => o.ok && o.value === 2 * x && x !== 3 }, options);
  assert.ok(strengthened.findings.includes('strengthened-postcondition'));
  assert.ok(strengthened.findings.includes('unsatisfiable-for-some-input'));

  const vacuous = diffContracts(base, { ...base, pre: () => false }, options);
  assert.ok(vacuous.findings.includes('vacuous-precondition'));

  const reworded = diffContracts(base, { ...base, post: (x, o) => o.ok && o.value === x + x }, options);
  assert.equal(reworded.verdict, 'needs-review', 'an equivalent rewording is still a new identity');
  assert.equal(reworded.equivalentOnDomain, true);

  assert.equal(diffContracts(base, { ...base, pre: x => x >= 1 }, { outcomes: options.outcomes }).cause, 'UNBOUNDED_DOMAIN');
  assert.equal(diffContracts(base, base, { ...options, newObserver: o => ({ ok: o.ok }) }).cause, 'INCOMPARABLE_OBSERVATIONS');
  assert.equal(diffContracts(base, { ...base, pre: x => x >= 1 }, { ...options, limit: 3 }).cause, 'DIFF_LIMIT');

  const suiteHidden = decideCase('full-review', 'S02.spec-admits-error');
  assert.equal(suiteHidden.cause, 'review');
  assert.ok(suiteHidden.findings.includes('admits-exception'));
});

test('draft contracts: underdetermined, inconsistent, vacuous and ambiguous drafts each produce an example', () => {
  const assess = id => {
    const c = entry(id).case;
    return assessContract(c.head.contract, { inputs: c.inputs, outcomes: c.outcomes, observer: c.head.observer }).problems.map(p => p.kind);
  };
  assert.ok(assess('D01.original').includes('underdetermined'));
  assert.ok(assess('I02.original').includes('unsatisfiable'));
  assert.deepEqual(assess('I03.original'), ['vacuous-precondition']);
  assert.ok(assess('A01.original').includes('ambiguous'));
  assert.ok(assess('A03.original').includes('ambiguous'));
});

test('metric helpers report exact counts and reproducible intervals', () => {
  assert.deepEqual(wilson(0, 10), [0, 0.2775]);
  assert.equal(wilson(0, 0), null);
  const zero = proportion(0, 10);
  assert.ok(zero.zeroEventUpper95 > 0.25 && zero.zeroEventUpper95 < 0.26);
  assert.equal(proportion(1, 4).zeroEventUpper95, null);
  assert.equal(mcnemarExact(0, 5), 0.0625);
  assert.equal(mcnemarExact(3, 3), 1);
  assert.equal(mcnemarExact(0, 0), 1);
});

test('adjudication records are validated and drive status, agreement and exclusions', () => {
  const tasks = subsetTasks();
  const labelled = labelSuite(tasks);
  const ids = labelled.map(e => e.case.caseId);
  const s01 = labelled.filter(e => e.task.id === 'S01');
  const agreeing = s01.flatMap(e => [record('rev-a', e.case.caseId, e.label), record('rev-b', e.case.caseId, e.label)]);
  const { records, errors } = validateAdjudications(agreeing, ids);
  assert.deepEqual(errors, []);
  const summary = summarizeAdjudication(records, labelled);
  assert.equal(summary.tasks.S01, 'accepted');
  assert.equal(summary.tasks.D01, 'pending');
  assert.equal(summary.pairwise[0].kappa, 1);

  const bad = validateAdjudications([
    { ...agreeing[0], reviewer: 'someone@example.org' },
    { ...agreeing[0], extra: 1 },
    { ...agreeing[0], decision: 'hold' },
    { ...agreeing[0], caseId: 'Z99.original' },
    agreeing[0], agreeing[0],
  ], ids);
  assert.equal(bad.records.length, 1);
  assert.equal(bad.errors.length, 5);

  const firstD01 = labelled.find(e => e.task.id === 'D01');
  const disputed = summarizeAdjudication([record('rev-a', firstD01.case.caseId, { decision: 'pass' })], labelled);
  assert.equal(disputed.tasks.D01, 'disputed');
  assert.equal(disputed.disagreements.length, 1);
  const unresolved = summarizeAdjudication([record('rev-a', firstD01.case.caseId, { decision: 'unresolved' })], labelled);
  assert.equal(unresolved.tasks.D01, 'unresolved');
  assert.deepEqual(cohensKappa([], []), { shared: 0, agreement: null, kappa: null });
});

test('FVA-057: the paired study reports raw denominators, exclusions, uncertainty and limitations', () => {
  const report = runStudy();
  assert.equal(report.validation.ok, true);
  assert.deepEqual(report.splits.problems, []);
  const d = report.denominators;
  assert.equal(d.tasks, 36);
  assert.equal(d.scoredCases, d.cases);
  assert.equal(d.excludedTasks, 0);
  assert.equal(d.byPartition.dev.cases + d.byPartition.holdout.cases, d.cases);
  assert.deepEqual(Object.keys(report.arms), ARM_NAMES);
  for (const [arm, r] of Object.entries(report.arms)) {
    assert.equal(r.overall.cases, d.scoredCases, arm);
    assert.equal(r.overall.falseAcceptance.of, d.negativeControls, arm);
    assert.equal(r.replay.same, r.replay.requested, `${arm} replays identically`);
    assert.equal(r.overall.errors, 0, arm);
    assert.equal(report.raw[arm].length, d.scoredCases);
  }
  assert.equal(report.arms['full-review'].overall.falseAcceptance.count, 0);
  assert.ok(report.arms['current-practice'].overall.falseAcceptance.count > 0);
  assert.ok(report.arms['digest-only'].overall.unnecessaryAbstention.count > 0);
  assert.equal(report.comparisons.length, ARM_NAMES.length - 1);
  assert.equal(report.adjudication.counts.pending, 36);
  assert.match(report.limitations[0], /0 of 36 tasks are accepted/);
  assert.equal(report.timing, undefined);
  const md = renderMarkdown(report);
  for (const heading of ['## Denominators', '## Results by arm', '## Exclusions', '## Limitations']) assert.ok(md.includes(heading), heading);
  assert.doesNotMatch(md, /\u2014/);
});

test('the study is deterministic and honours exclusions', () => {
  const tasks = subsetTasks();
  const options = { tasks, arms: ['full-review', 'current-practice'] };
  assert.equal(runStudy(options).reportDigest, runStudy(options).reportDigest);
  const labelled = labelSuite(tasks);
  const s01 = labelled.filter(e => e.task.id === 'S01');
  const accepted = s01.flatMap(e => [record('rev-a', e.case.caseId, e.label), record('rev-b', e.case.caseId, e.label)]);
  const strict = runStudy({ ...options, adjudications: accepted, requireAdjudication: true, replay: false });
  assert.equal(strict.denominators.scoredCases, s01.length);
  assert.equal(strict.exclusions.length, SUBSET.length - 1);
  const d01 = labelled.find(e => e.task.id === 'D01');
  const withUnresolved = runStudy({ ...options, adjudications: [record('rev-a', d01.case.caseId, { decision: 'unresolved' })], replay: false });
  assert.deepEqual(withUnresolved.exclusions.map(e => e.taskId), ['D01']);
  assert.equal(withUnresolved.denominators.excludedCases, labelled.filter(e => e.task.id === 'D01').length);
  const timed = runStudy({ ...options, replay: false, timing: true });
  assert.ok(timed.timing['full-review'].cases > 0);
  assert.equal(timed.reportDigest, runStudy({ ...options, replay: false }).reportDigest, 'wall time stays outside the digest');
});

test('CLI: validate, run, diff, split, study output and usage errors', async () => {
  assert.equal((await main(['validate'])).code, 0);
  assert.equal((await main([])).code, 2);
  assert.equal((await main(['run', '--bogus'])).code, 2);
  assert.equal((await main(['run', '--arm', 'nope'])).code, 2);

  const ran = await main(['run', '--case', 'S01.source-off-by-one', '--json']);
  assert.equal(ran.code, 0);
  const rows = JSON.parse(ran.stdout).rows;
  assert.equal(rows[0].decided, 'fail');
  assert.equal(rows[0].correct, true);

  const diff = await main(['diff', 'S01.spec-narrowed', '--json']);
  assert.equal(diff.code, 0);
  assert.ok(JSON.parse(diff.stdout).findings.includes('narrowed-domain'));
  assert.equal((await main(['diff', 'D01.original'])).code, 2, 'draft has no approved contract');

  const split = await main(['split', '--json']);
  assert.equal(split.code, 0);
  assert.deepEqual(Object.keys(JSON.parse(split.stdout).byPartition).sort(), ['dev', 'holdout']);

  const listed = JSON.parse((await main(['list', '--track', 'finite-state', '--json'])).stdout);
  assert.deepEqual(listed.map(t => t.id), ['F01', 'F02', 'F03']);

  const dir = await mkdtemp(path.join(os.tmpdir(), 'fva-reference-bench-'));
  try {
    const out = path.join(dir, 'study.json');
    const args = ['study', '--arms', 'digest-only', '--format', 'json', '--no-replay', '--out', out];
    const first = await main(args);
    assert.equal(first.code, 0, first.stderr);
    const written = JSON.parse(await readFile(out, 'utf8'));
    assert.equal(written.reportDigest, JSON.parse(first.stdout).reportDigest);
    const second = await main(args);
    assert.equal(second.code, 2);
    assert.match(second.stderr, /already exists/);
    const adjudications = path.join(dir, 'adjudications.json');
    await writeFile(adjudications, JSON.stringify([{ version: ADJUDICATION_VERSION, reviewer: 'a@b.c', caseId: 'S01.original', decision: 'pass', blind: true }]));
    const rejected = await main(['study', '--arms', 'digest-only', '--no-replay', '--adjudications', adjudications]);
    assert.equal(rejected.code, 2);
    assert.match(rejected.stderr, /pseudonym/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
