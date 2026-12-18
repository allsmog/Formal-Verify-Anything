// Offline paired Lean search benchmark (FVA-043, FVA-044, FVA-045, FVA-061).
//
//   node formal/scripts/lean-experiment.mjs --arms current,prefix+lint --output /tmp/exp.json
//
// Runs only against the built-in synthetic suite and the offline compiler
// stand-in. There is no live mode and no provider option.
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { REUSE_MODES, runBudgetSweep, runLeanExperiment } from '../src/experiments/lean-experiment.mjs';

const USAGE = `Usage: node formal/scripts/lean-experiment.mjs [options]

  --arms LIST              comma-separated arms, first is the baseline
                           (current, prefix, with +lint and/or +retrieval) [current,prefix]
  --prefix N               deterministic prefix length, 0..8 [4]
  --max-compiler-calls N   matched cap including failures and both final calls [12]
  --max-steps N            matched proposal step cap [32]
  --max-proposal-rounds N  matched rounds per node visit [2]
  --max-model-tokens N     matched token cap per theorem [1000]
  --reuse MODE             suspend (production behaviour) or retain [suspend]
  --retrieval-k N          premises per ranked lookup [3]
  --replay                 export and replay every solved proof
  --only ID                restrict to one task; repeatable
  --sweep LIST             rerun at each comma-separated compiler-call cap
  --output PATH            write JSON here (never overwrites)
  --help
`;

const INTEGER_FLAGS = Object.freeze({
  '--prefix': 'prefixLength', '--retrieval-k': 'retrievalK',
  '--max-compiler-calls': 'maxCompilerCalls', '--max-steps': 'maxSteps',
  '--max-proposal-rounds': 'maxProposalRounds', '--max-model-tokens': 'maxModelTokens',
});
const BUDGET_KEYS = new Set(['maxCompilerCalls', 'maxSteps', 'maxProposalRounds', 'maxModelTokens']);

function integer(flag, text) {
  if (typeof text !== 'string' || !/^\d+$/u.test(text)) throw new Error(`${flag} requires a non-negative integer`);
  const value = Number(text);
  if (!Number.isSafeInteger(value)) throw new Error(`${flag} is out of range`);
  return value;
}

/** Parse CLI arguments. Unknown flags, including any provider or live option, are errors. */
export function parseExperimentArgs(argv) {
  const options = { arms: ['current', 'prefix'], budget: {}, only: null, replay: false, reuse: 'suspend', sweep: null, outputFile: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = () => {
      const next = argv[++i];
      if (next === undefined || next.startsWith('--')) throw new Error(`${flag} requires a value`);
      return next;
    };
    if (flag === '--help') options.help = true;
    else if (flag === '--replay') options.replay = true;
    else if (flag === '--arms') options.arms = value().split(',').map(s => s.trim()).filter(Boolean);
    else if (flag === '--reuse') {
      options.reuse = value();
      if (!REUSE_MODES.includes(options.reuse)) throw new Error(`--reuse must be one of ${REUSE_MODES.join(', ')}`);
    } else if (flag === '--only') (options.only ??= []).push(value());
    else if (flag === '--sweep') options.sweep = value().split(',').map(s => integer(flag, s.trim()));
    else if (flag === '--output') options.outputFile = value();
    else if (Object.hasOwn(INTEGER_FLAGS, flag)) {
      const key = INTEGER_FLAGS[flag];
      const parsed = integer(flag, value());
      if (BUDGET_KEYS.has(key)) options.budget[key] = parsed;
      else options[key] = parsed;
    } else throw new Error(`Unknown option: ${flag}`);
  }
  if (!options.arms.length) throw new Error('--arms requires at least one arm');
  return options;
}

const pad = (text, width) => String(text).padEnd(width);

/** Short human summary. The JSON report is the record. */
export function formatSummary(report) {
  const lines = ['SYNTHETIC OFFLINE FIXTURE RESULTS. Not evidence about real Lean or model performance.', ''];
  if (report.points) {
    for (const point of report.points)
      lines.push(`cap ${pad(point.maxCompilerCalls, 4)} ${point.arms.map(a => `${a.arm}: ${a.solved} solved, ${a.compilerCalls} calls`).join(' | ')}`);
    return `${lines.join('\n')}\n`;
  }
  lines.push(`budget ${report.budget.sha256.slice(0, 12)}  maxCompilerCalls=${report.budget.maxCompilerCalls}  maxModelTokens=${report.budget.maxModelTokens}  reuse=${report.reuse}`);
  lines.push(`${pad('arm', 24)}${pad('solved', 8)}${pad('calls', 7)}${pad('final', 7)}${pad('repair', 8)}${pad('rejFinal', 10)}${pad('pruned', 8)}${pad('tokens', 8)}warm/cold`);
  for (const arm of report.arms) {
    const t = arm.totals;
    const r = arm.reuse.summary;
    lines.push(`${pad(arm.arm, 24)}${pad(`${t.solved}/${t.tasks}`, 8)}${pad(t.compilerCalls, 7)}${pad(t.finalCalls, 7)}${pad(t.repairCompilerCalls, 8)}` +
      `${pad(t.rejectedFinalCandidates, 10)}${pad(t.prunedBranches, 8)}${pad(t.modelTokens ?? 'unknown', 8)}${r.warmCalls}/${r.coldCalls}`);
  }
  for (const pair of report.paired)
    lines.push(`paired ${pair.baseline} vs ${pair.treatment}: both ${pair.bothSolved}, baseline only ${pair.baselineOnly}, treatment only ${pair.treatmentOnly}, neither ${pair.neither}`);
  const rv = report.retrieval;
  lines.push(`retrieval ${rv.status}: deterministic hit ${rv.deterministic.hitRate} (${rv.deterministic.tokenOps} token ops), ` +
    `ranked hit ${rv.ranked.hitRate} (${rv.ranked.tokenOps} token ops), scope violations ${rv.scopeViolations}`);
  lines.push(`deterministic digest ${report.deterministicSha256}`);
  return `${lines.join('\n')}\n`;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { help, outputFile, sweep, ...options } = parseExperimentArgs(process.argv.slice(2));
    if (help) process.stdout.write(USAGE);
    else {
      const onTask = (arm, row) => process.stderr.write(`${arm}/${row.id}: ${row.status} ${row.charged.compilerCalls} calls${row.failure ? ` (${row.failure})` : ''}\n`);
      const report = sweep ? await runBudgetSweep({ ...options, caps: sweep, onTask }) : await runLeanExperiment({ ...options, onTask });
      if (outputFile) await writeFile(path.resolve(outputFile), `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' });
      process.stdout.write(formatSummary(report));
      if (!sweep && report.retrieval.status !== 'OK') process.exitCode = 1;
    }
  } catch (error) {
    process.stderr.write(`${error?.message ?? error}\n`);
    process.exitCode = 1;
  }
}
