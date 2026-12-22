#!/usr/bin/env node
// Command line for the independent reference benchmark. Offline and read-only
// except for `study --out`, which creates a new file and refuses to overwrite.
import { realpathSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { run, stable } from './core.mjs';
import { diffContracts } from './contract-diff.mjs';
import { parseAdjudications, validateAdjudications } from './adjudication.mjs';
import { isCorrect } from './metrics.mjs';
import { ARM_NAMES, decide, newMeter } from './policies.mjs';
import { assignSplits, checkSplits } from './splits.mjs';
import { runStudy, renderMarkdown } from './study.mjs';
import { TASKS, labelSuite, validateSuite } from './suite.mjs';

export const USAGE = `Usage: node formal/bench/reference/cli.mjs <command> [options]

Commands:
  validate                         Check suite structure and every label's justification
  list [--track NAME] [--json]     List tasks and their cases
  run [--arm NAME] [--task ID] [--case ID] [--json]
                                   Decide cases with one arm (default full-review) and compare with labels
  diff CASE_ID [--json]            Compare the approved and proposed contracts of one case
  split [--json]                   Show the repository-level partitions
  study [--arms a,b] [--adjudications FILE] [--require-adjudication]
        [--format markdown|json] [--timing] [--no-replay] [--out FILE]
                                   Run the paired study and print or write the report

Arms: ${ARM_NAMES.join(', ')}
Exit codes: 0 success, 1 failed check, 2 usage or input error.`;

class UsageError extends Error {}

function parse(argv) {
  const [command, ...rest] = argv;
  const flags = {}, positional = [];
  const valued = new Set(['--track', '--arm', '--task', '--case', '--arms', '--adjudications', '--format', '--out']);
  const boolean = new Set(['--json', '--require-adjudication', '--timing', '--no-replay', '--help']);
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (valued.has(token)) {
      if (i + 1 >= rest.length || rest[i + 1].startsWith('--')) throw new UsageError(`${token} needs a value`);
      flags[token.slice(2)] = rest[++i];
    } else if (boolean.has(token)) flags[token.slice(2)] = true;
    else if (token.startsWith('--')) throw new UsageError(`unknown option ${token}`);
    else positional.push(token);
  }
  return { command, flags, positional };
}

const json = value => `${JSON.stringify(value, null, 2)}\n`;
const category = d => (d.decision === 'hold' ? `hold:${d.cause}` : d.decision);

function findEntry(caseId) {
  const entry = labelSuite().find(e => e.case.caseId === caseId);
  if (!entry) throw new UsageError(`unknown case ${caseId}`);
  return entry;
}

async function commandStudy(flags) {
  const arms = flags.arms ? flags.arms.split(',').map(s => s.trim()).filter(Boolean) : ARM_NAMES;
  for (const arm of arms) if (!ARM_NAMES.includes(arm)) throw new UsageError(`unknown arm ${arm}`);
  const format = flags.format ?? 'markdown';
  if (!['markdown', 'json'].includes(format)) throw new UsageError('--format must be markdown or json');
  let adjudications = [];
  const notes = [];
  if (flags.adjudications) {
    let text;
    try { text = await readFile(flags.adjudications, 'utf8'); } catch (error) { throw new UsageError(`cannot read ${flags.adjudications}: ${error.code ?? error.message}`); }
    let records;
    try { records = parseAdjudications(text); } catch (error) { throw new UsageError(`invalid adjudication file: ${error.message}`); }
    const caseIds = labelSuite().map(e => e.case.caseId);
    const checked = validateAdjudications(records, caseIds);
    if (checked.errors.length) throw new UsageError(`invalid adjudication records:\n${checked.errors.slice(0, 20).join('\n')}`);
    adjudications = checked.records;
  }
  const report = runStudy({ arms, adjudications, requireAdjudication: Boolean(flags['require-adjudication']), replay: !flags['no-replay'], timing: Boolean(flags.timing) });
  const text = format === 'json' ? json(report) : renderMarkdown(report);
  if (flags.out) {
    try { await writeFile(flags.out, text, { flag: 'wx' }); } catch (error) {
      throw new UsageError(error.code === 'EEXIST' ? `${flags.out} already exists; choose a new path` : `cannot write ${flags.out}: ${error.code ?? error.message}`);
    }
    notes.push(`wrote ${flags.out}`);
  }
  const ok = report.validation.ok && report.splits.problems.length === 0;
  return { code: ok ? 0 : 1, stdout: flags.out ? json({ out: flags.out, reportDigest: report.reportDigest, ok }) : text, stderr: notes.join('\n') };
}

/** Run one CLI invocation. Returns { code, stdout, stderr } and never exits the process. */
export async function main(argv) {
  let parsed;
  try { parsed = parse(argv); } catch (error) { return { code: 2, stdout: '', stderr: `${error.message}\n\n${USAGE}\n` }; }
  const { command, flags, positional } = parsed;
  try {
    if (!command || command === 'help' || flags.help) return { code: command ? 0 : 2, stdout: command ? `${USAGE}\n` : '', stderr: command ? '' : `${USAGE}\n` };
    switch (command) {
      case 'validate': {
        const result = validateSuite();
        const splits = checkSplits(labelSuite().map(e => e.case), assignSplits(TASKS));
        const ok = result.ok && splits.length === 0;
        return { code: ok ? 0 : 1, stdout: json({ ok, summary: result.summary, problems: [...result.problems, ...splits] }), stderr: '' };
      }
      case 'list': {
        const tasks = TASKS.filter(t => !flags.track || t.track === flags.track);
        const entries = labelSuite(tasks);
        const listing = tasks.map(t => ({ id: t.id, track: t.track, domain: t.domain, repository: t.repository, family: t.family, kind: t.kind,
          question: t.question, license: t.license, cases: entries.filter(e => e.task.id === t.id).map(e => ({ id: e.case.caseId, kind: e.case.variantKind, note: e.case.note })) }));
        if (flags.json) return { code: 0, stdout: json(listing), stderr: '' };
        const lines = listing.flatMap(t => [`${t.id}  ${t.track}  ${t.domain}  (${t.repository}/${t.family})  ${t.question}`,
          ...t.cases.map(c => `    ${c.id}  [${c.kind}]  ${c.note}`)]);
        return { code: 0, stdout: `${lines.join('\n')}\n`, stderr: '' };
      }
      case 'run': {
        const arm = flags.arm ?? 'full-review';
        if (!ARM_NAMES.includes(arm)) throw new UsageError(`unknown arm ${arm}`);
        let entries = labelSuite();
        if (flags.task) entries = entries.filter(e => e.task.id === flags.task);
        if (flags.case) entries = entries.filter(e => e.case.caseId === flags.case);
        if (!entries.length) throw new UsageError('no case matches the selection');
        const rows = entries.map(({ case: c, label }) => {
          const meter = newMeter();
          const decision = decide(arm, c, meter);
          return { caseId: c.caseId, expected: category(label), decided: decision.decision === 'error' ? 'error' : category(decision),
            correct: isCorrect(decision, label), detail: decision.detail ?? null, findings: decision.findings ?? null, witness: decision.witness ?? null, executions: meter.executions };
        });
        const errors = rows.filter(r => r.decided === 'error').length;
        if (flags.json) return { code: errors ? 1 : 0, stdout: json({ arm, rows }), stderr: '' };
        const lines = rows.map(r => `${r.correct ? 'ok  ' : 'MISS'}  ${r.caseId.padEnd(40)} expected ${r.expected.padEnd(18)} decided ${r.decided.padEnd(18)} ${r.detail ?? ''}`);
        lines.push(`${rows.filter(r => r.correct).length}/${rows.length} correct with ${arm}`);
        return { code: errors ? 1 : 0, stdout: `${lines.join('\n')}\n`, stderr: '' };
      }
      case 'diff': {
        const [caseId] = positional;
        if (!caseId) throw new UsageError('diff needs a case id');
        const { case: c } = findEntry(caseId);
        if (!c.approved) throw new UsageError(`${caseId} has no approved contract; it is a draft`);
        if (!c.outcomes) throw new UsageError(`${caseId} has no finite outcome universe`);
        const result = diffContracts(c.approved.contract, c.head.contract, {
          inputs: c.inputs, outcomes: c.outcomes, oldObserver: c.approved.observer, newObserver: c.head.observer,
          extraOutcomes: c.head.subject ? input => [run(c.head.subject, input, c.head.build)] : undefined,
        });
        const out = { caseId, from: c.approved.contract.id, to: c.head.contract.id, ...result };
        return { code: 0, stdout: flags.json ? json(out) : `${stable(out)}\n`, stderr: '' };
      }
      case 'split': {
        const assignment = assignSplits(TASKS);
        const problems = checkSplits(labelSuite().map(e => e.case), assignment);
        const byPartition = {};
        for (const [repository, partition] of Object.entries(assignment)) (byPartition[partition] ??= []).push(repository);
        const out = { assignment, byPartition, problems };
        return { code: problems.length ? 1 : 0, stdout: flags.json ? json(out) : `${Object.entries(byPartition).map(([p, r]) => `${p}: ${r.join(', ')}`).join('\n')}\n`, stderr: problems.join('\n') };
      }
      case 'study':
        return await commandStudy(flags);
      default:
        throw new UsageError(`unknown command ${command}`);
    }
  } catch (error) {
    if (error instanceof UsageError) return { code: 2, stdout: '', stderr: `${error.message}\n` };
    return { code: 1, stdout: '', stderr: `${error?.stack ?? error}\n` };
  }
}

// Same rule as formal/src/main.mjs, repeated because this benchmark imports nothing from the runtime it judges.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await main(process.argv.slice(2));
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr.endsWith('\n') ? result.stderr : `${result.stderr}\n`);
  process.exitCode = result.code;
}
