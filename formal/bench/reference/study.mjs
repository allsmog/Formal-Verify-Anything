// Paired claim-drift study (design section 12, primary experiment). Every arm
// decides every scored case; cases are split by repository; raw denominators,
// exclusions, uncertainty and the per-case raw table are part of the report.
// The report describes this run only. It invents no reviewer, participant or
// timing data: adjudication counts come from supplied records, and wall time is
// recorded only on request and kept outside the report digest.
import { performance } from 'node:perf_hooks';
import { SUITE_VERSION, digest, stable } from './core.mjs';
import { REQUIRED_REVIEWERS, summarizeAdjudication } from './adjudication.mjs';
import { countBy, isCorrect, isNegativeControl, pairedComparison, scoreRows } from './metrics.mjs';
import { ARM_NAMES, decide, newMeter } from './policies.mjs';
import { PARTITIONS, SPLIT_SALT, assignSplits, checkSplits } from './splits.mjs';
import { TASKS, TRACKS, labelSuite, suiteDigest, validateSuite } from './suite.mjs';

export const STUDY_VERSION = 'fva.bench.reference.study/1';
export const REFERENCE_ARM = 'full-review';

const category = d => (d.decision === 'hold' ? `hold:${d.cause}` : d.decision);

function limitations(adjudication, totalTasks) {
  return [
    `Labels were written by the suite author. ${adjudication.counts.accepted} of ${totalTasks} tasks are accepted by at least ${REQUIRED_REVIEWERS} independent blind reviewers; the rest are provisional.`,
    'All tasks are small, original JavaScript fixtures evaluated in process. No external dataset, compiler, prover, solver or model is used.',
    'Proof, bounded and compiler receipts in the evidence tracks are fixture descriptions. The suite measures how a policy treats them, not whether any prover is sound.',
    'The five arms are reference baselines implemented inside this suite. Their scores do not measure the production review runtime until it is run through the same harness.',
    'Replay is an in-process rerun on freshly built cases, not a clean worker or a second machine.',
    'Cases within a task share code, so case-level Wilson intervals are optimistic. The repository-cluster bootstrap is more conservative but coarse with few repositories.',
    'Wall time, when requested, depends on hardware and load and is excluded from the report digest.',
  ];
}

function runArm(arm, entries, assignment) {
  return entries.map(({ case: c, label }) => {
    const meter = newMeter();
    const started = performance.now();
    const decision = decide(arm, c, meter);
    const ms = performance.now() - started;
    return { caseId: c.caseId, taskId: c.taskId, track: c.track, repository: c.repository, family: c.family,
      variantKind: c.variantKind, partition: assignment[c.repository], label, decision, meter, ms };
  });
}

function replayArm(arm, firstRows, fresh, assignment) {
  const again = runArm(arm, fresh, assignment);
  const first = new Map(firstRows.map(r => [r.caseId, r]));
  let agreeing = 0, missing = 0;
  const diverged = [];
  for (const row of again) {
    const before = first.get(row.caseId);
    if (!before || before.decision.decision === 'error' || row.decision.decision === 'error') { missing += 1; continue; }
    if (stable(before.decision) === stable(row.decision)) agreeing += 1; else diverged.push(row.caseId);
  }
  return { requested: again.length, same: agreeing, diverged, missing, method: 'in-process rerun on freshly built cases' };
}

function byTrack(rows) {
  return Object.fromEntries(TRACKS.map(track => {
    const subset = rows.filter(r => r.track === track);
    return [track, { cases: subset.length, correct: subset.filter(r => isCorrect(r.decision, r.label)).length,
      negativeControls: subset.filter(r => isNegativeControl(r.label)).length,
      falseAccepted: subset.filter(r => isNegativeControl(r.label) && r.decision.decision === 'pass').length }];
  }));
}

function falseAcceptanceByEditKind(rows) {
  const out = {};
  for (const row of rows) {
    if (!isNegativeControl(row.label)) continue;
    const entry = out[row.variantKind] ?? { negativeControls: 0, falseAccepted: 0 };
    entry.negativeControls += 1;
    if (row.decision.decision === 'pass') entry.falseAccepted += 1;
    out[row.variantKind] = entry;
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/**
 * Run the study. Options: arms, adjudications (validated records),
 * requireAdjudication, replay (default true), timing (default false), tasks.
 */
export function runStudy(options = {}) {
  const { arms = ARM_NAMES, adjudications = [], requireAdjudication = false, replay = true, timing = false, tasks = TASKS } = options;
  for (const arm of arms) if (!ARM_NAMES.includes(arm)) throw new RangeError(`unknown arm ${arm}`);
  const validation = validateSuite(tasks);
  const labelled = labelSuite(tasks);
  const assignment = assignSplits(tasks);
  const splitProblems = checkSplits(labelled.map(e => e.case), assignment);
  const adjudication = summarizeAdjudication(adjudications, labelled);

  const excluded = new Map();
  for (const [taskId, status] of Object.entries(adjudication.tasks)) {
    if (status === 'unresolved') excluded.set(taskId, 'a reviewer found no defensible oracle');
    else if (requireAdjudication && status !== 'accepted') excluded.set(taskId, `not independently accepted (${status})`);
  }
  const scored = labelled.filter(e => !excluded.has(e.task.id));
  const labels = scored.map(e => e.label);

  const denominators = {
    tasks: tasks.length, cases: labelled.length, scoredCases: scored.length,
    excludedTasks: excluded.size, excludedCases: labelled.length - scored.length,
    negativeControls: labels.filter(isNegativeControl).length,
    answerable: labels.filter(l => l.decision === 'pass').length,
    expected: countBy(scored, e => category(e.label)),
    byTrack: countBy(scored, e => e.case.track),
    byEditKind: countBy(scored, e => e.case.variantKind),
    byPartition: Object.fromEntries(PARTITIONS.map(p => {
      const subset = scored.filter(e => assignment[e.case.repository] === p);
      return [p, { cases: subset.length, tasks: new Set(subset.map(e => e.task.id)).size,
        repositories: new Set(subset.map(e => e.case.repository)).size, negativeControls: subset.filter(e => isNegativeControl(e.label)).length }];
    })),
  };

  const armRows = {};
  const armReports = {};
  // Replay decides case objects rebuilt from the task definitions, not the first run's objects.
  const fresh = replay ? labelSuite(tasks).filter(e => !excluded.has(e.task.id)) : null;
  for (const arm of arms) {
    const rows = runArm(arm, scored, assignment);
    armRows[arm] = rows;
    const replayStats = replay ? replayArm(arm, rows, fresh, assignment) : null;
    armReports[arm] = {
      overall: scoreRows(rows),
      byPartition: Object.fromEntries(PARTITIONS.map(p => [p, scoreRows(rows.filter(r => r.partition === p))])),
      byTrack: byTrack(rows),
      falseAcceptanceByEditKind: falseAcceptanceByEditKind(rows),
      replay: replayStats,
    };
  }

  const comparisons = arms.includes(REFERENCE_ARM)
    ? arms.filter(a => a !== REFERENCE_ARM).map(arm => ({ first: REFERENCE_ARM, second: arm, ...pairedComparison(armRows[REFERENCE_ARM], armRows[arm]) }))
    : [];

  const raw = Object.fromEntries(arms.map(arm => [arm, armRows[arm].map(r => ({
    caseId: r.caseId, partition: r.partition, expected: category(r.label), decided: r.decision.decision === 'error' ? 'error' : category(r.decision),
    correct: isCorrect(r.decision, r.label), executions: r.meter.executions,
  }))]));

  const report = {
    version: STUDY_VERSION, suite: SUITE_VERSION, suiteDigest: suiteDigest(tasks),
    design: {
      arms, referenceArm: REFERENCE_ARM, unit: 'case (one task with one edit)', pairing: 'every arm decides every scored case',
      split: 'repository level; each family and all its edits stay in one partition', splitSalt: SPLIT_SALT,
      scoring: 'a case is correct when the decision matches the label and, for a hold, so does its cause',
    },
    validation: { ok: validation.ok, problems: validation.problems.slice(0, 50), summary: validation.summary },
    splits: { assignment, problems: splitProblems },
    denominators,
    adjudication: { ...adjudication, requireAdjudication },
    exclusions: [...excluded].map(([taskId, reason]) => ({ taskId, reason, cases: labelled.filter(e => e.task.id === taskId).length })),
    arms: armReports,
    comparisons,
    raw,
    limitations: limitations(adjudication, tasks.length),
  };
  report.reportDigest = digest(report);
  if (timing) {
    report.timing = Object.fromEntries(arms.map(arm => {
      const ms = armRows[arm].map(r => r.ms).sort((a, b) => a - b);
      const at = q => (ms.length ? Math.round(ms[Math.min(ms.length - 1, Math.floor(q * ms.length))] * 1000) / 1000 : null);
      return [arm, { cases: ms.length, p50Ms: at(0.5), p95Ms: at(0.95), totalMs: Math.round(ms.reduce((a, b) => a + b, 0)), note: 'hardware dependent; excluded from reportDigest' }];
    }));
  }
  return report;
}

const fmt = p => {
  if (!p || !p.of) return 'n/a';
  const pct = `${(p.rate * 100).toFixed(1)}%`;
  const ci = p.wilson95 ? ` [${(p.wilson95[0] * 100).toFixed(1)}, ${(p.wilson95[1] * 100).toFixed(1)}]` : '';
  return `${p.count}/${p.of} (${pct})${ci}`;
};
const pctRange = r => (r ? `[${(r[0] * 100).toFixed(1)}, ${(r[1] * 100).toFixed(1)}]` : 'n/a');

/** Markdown rendering of a study report for a draft write-up. */
export function renderMarkdown(report) {
  const lines = [];
  const d = report.denominators;
  lines.push('# Reference benchmark: paired claim-drift study (draft)', '');
  lines.push(`Suite ${report.suite}, digest \`${report.suiteDigest}\`. Report digest \`${report.reportDigest}\`.`, '');
  lines.push(`Suite validation: ${report.validation.ok ? 'passed' : `FAILED (${report.validation.problems.length} problems)`}. Split check: ${report.splits.problems.length ? 'FAILED' : 'passed'}.`, '');
  const a = report.adjudication;
  lines.push(`Independent adjudication: ${a.counts.accepted} accepted, ${a.counts.partial} partial, ${a.counts.disputed} disputed, ${a.counts.unresolved} unresolved, ${a.counts.pending} pending, from ${a.records} records by ${a.reviewers} reviewers.`, '');
  lines.push('## Denominators', '');
  lines.push('| Tasks | Cases | Scored | Excluded tasks | Excluded cases | Negative controls | Answerable |', '|---:|---:|---:|---:|---:|---:|---:|');
  lines.push(`| ${d.tasks} | ${d.cases} | ${d.scoredCases} | ${d.excludedTasks} | ${d.excludedCases} | ${d.negativeControls} | ${d.answerable} |`, '');
  lines.push('| Partition | Repositories | Tasks | Cases | Negative controls |', '|---|---:|---:|---:|---:|');
  for (const [p, v] of Object.entries(d.byPartition)) lines.push(`| ${p} | ${v.repositories} | ${v.tasks} | ${v.cases} | ${v.negativeControls} |`);
  lines.push('', 'Expected dispositions: ' + Object.entries(d.expected).map(([k, v]) => `${k} ${v}`).join(', ') + '.', '');
  lines.push('## Results by arm', '', 'Rates show count/denominator, percentage and the 95% Wilson interval. "Cluster" is a repository-level bootstrap 95% interval.', '');
  lines.push('| Arm | False acceptance | Cluster | Useful answers | Eligible-only useful | Correct clarification | Unnecessary abstention | Replay same | Executions | Errors |');
  lines.push('|---|---|---|---|---|---|---|---|---:|---:|');
  for (const [arm, r] of Object.entries(report.arms)) {
    const o = r.overall;
    const replay = r.replay ? `${r.replay.same}/${r.replay.requested}` : 'not run';
    lines.push(`| ${arm} | ${fmt(o.falseAcceptance)} | ${pctRange(o.falseAcceptance.clusterBootstrap95)} | ${fmt(o.usefulAnswer)} | ${fmt(o.usefulAnswerEligibleOnly)} | ${fmt(o.correctClarification)} | ${fmt(o.unnecessaryAbstention)} | ${replay} | ${o.cost.executions} | ${o.errors} |`);
  }
  lines.push('', '### By partition', '', '| Arm | Partition | False acceptance | Useful answers |', '|---|---|---|---|');
  for (const [arm, r] of Object.entries(report.arms)) {
    for (const [p, s] of Object.entries(r.byPartition)) lines.push(`| ${arm} | ${p} | ${fmt(s.falseAcceptance)} | ${fmt(s.usefulAnswer)} |`);
  }
  if (report.comparisons.length) {
    lines.push('', '### Paired comparison with the reference arm', '', '| Pair | Both correct | Only reference | Only other | Neither | Exact McNemar p |', '|---|---:|---:|---:|---:|---:|');
    for (const c of report.comparisons) lines.push(`| ${c.first} vs ${c.second} | ${c.bothCorrect} | ${c.onlyFirstCorrect} | ${c.onlySecondCorrect} | ${c.neitherCorrect} | ${c.exactP} |`);
  }
  lines.push('', '### Observed false acceptances', '');
  for (const [arm, r] of Object.entries(report.arms)) {
    const escapes = r.overall.escapes;
    lines.push(`- ${arm}: ${escapes.length ? escapes.slice(0, 25).join(', ') + (escapes.length > 25 ? `, and ${escapes.length - 25} more` : '') : 'none observed'}`);
  }
  lines.push('', '## Exclusions', '');
  if (!report.exclusions.length) lines.push('None.');
  for (const e of report.exclusions) lines.push(`- ${e.taskId} (${e.cases} cases): ${e.reason}`);
  if (report.timing) {
    lines.push('', '## Wall time (not part of the digest)', '', '| Arm | Cases | p50 ms | p95 ms | Total ms |', '|---|---:|---:|---:|---:|');
    for (const [arm, t] of Object.entries(report.timing)) lines.push(`| ${arm} | ${t.cases} | ${t.p50Ms} | ${t.p95Ms} | ${t.totalMs} |`);
  }
  lines.push('', '## Limitations', '', ...report.limitations.map(l => `- ${l}`), '');
  return lines.join('\n');
}
