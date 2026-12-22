#!/usr/bin/env node
// Mutation testing for the filing gate. For each mutant (one operator flipped in one
// place) it copies formal/src and formal/test to a scratch directory, applies the
// mutant, and runs the gate's tests. A mutant the tests do not kill shows logic the
// tests do not pin down. No dependencies; run: node formal/scripts/mutate-gate.mjs
//
// Every mutant gets exactly one disposition, reported separately:
//   killed         the tests failed (nonzero exit) within the time limit
//   timed-out      the tests were stopped at --timeout-ms; never counted as killed
//   harness-error  the scratch copy or the test process itself could not run
//   equivalent     the tests passed, and the mutant is either a change inside the
//                  text of an error message (diagnostic literal) or is listed with
//                  a written justification in mutation-equivalents.json
//   survived       the tests passed and nothing explains it: an unresolved survivor
// The process fails on any unresolved survivor, any harness error, or a baseline
// (unmutated) run that does not pass. Options: --files, --tests, --parallel, --max,
// --timeout-ms, --equivalents <file>, --out <dir> (writes results.json).
import { spawn } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from '../src/main.mjs';

const formal = fileURLToPath(new URL('../', import.meta.url));
const args = process.argv.slice(2);
const option = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback; };
const files = (option('--files', 'claims.mjs,evidence.mjs,ledger.mjs')).split(',');
const tests = (option('--tests', 'test/gate-v2.test.mjs,test/evidence.test.mjs,test/ledger-head.test.mjs,test/audit.test.mjs')).split(',');
const parallel = Number(option('--parallel', String(Math.max(1, Math.min(4, os.cpus().length)))));
const limit = Number(option('--max', '100000'));
const timeoutMs = Number(option('--timeout-ms', '180000'));
const equivalentsFile = path.resolve(option('--equivalents', fileURLToPath(new URL('./mutation-equivalents.json', import.meta.url))));
const outDir = option('--out', null);

export const OPERATORS = [
  [/===/g, '!=='], [/!==/g, '==='], [/>=/g, '<'], [/<=/g, '>'], [/ > /g, ' <= '], [/ < /g, ' >= '],
  [/&&/g, '||'], [/\|\|/g, '&&'], [/\btrue\b/g, 'false'], [/\bfalse\b/g, 'true'],
  [/\.some\(/g, '.every('], [/\.every\(/g, '.some('], [/!(?=[A-Za-z(])/g, ''],
];

// Lines that are comments, imports or plain text are not mutated.
const skip = line => /^\s*(\/\/|\*|\/\*|import )/.test(line) || /^\s*'.*',?$/.test(line);

/**
 * Mark which characters of one line sit inside a string literal (the text of a
 * quote, or the fixed text of a template). Code inside `${...}` is not literal.
 * Returns null when the line does not end in plain code, for example a template
 * or comment that continues onto the next line; such a line is never classified.
 */
export function literalMask(line) {
  const mask = new Array(line.length).fill(false);
  const stack = []; // open quotes; '{' marks code inside a template substitution
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote !== null) {
      if (ch === '\\') { mask[i] = true; if (i + 1 < line.length) mask[i + 1] = true; i++; continue; }
      if (ch === quote) { quote = null; continue; }
      if (quote === '`' && ch === '$' && line[i + 1] === '{') { stack.push('`'); stack.push('{'); quote = null; i++; continue; }
      mask[i] = true;
      continue;
    }
    if (ch === '/' && line[i + 1] === '/') return stack.length ? null : mask;
    if (ch === '/' && line[i + 1] === '*') return null;
    if (ch === '\'' || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '{' && stack.length) stack.push('{');
    if (ch === '}' && stack.length) {
      stack.pop();
      if (stack.at(-1) === '`') { stack.pop(); quote = '`'; }
    }
  }
  return quote === null && stack.length === 0 ? mask : null;
}

/** True when the whole match lies inside the text of an error message on this line. */
export function isDiagnosticLiteral(line, index, length) {
  if (!/\bnew [A-Za-z]*Error\(/.test(line)) return false;
  const mask = literalMask(line);
  if (!mask) return false;
  for (let i = index; i < index + length; i++) if (!mask[i]) return false;
  return true;
}

export function mutants(source, file) {
  const out = [];
  source.split('\n').forEach((line, index) => {
    if (skip(line)) return;
    for (const [pattern, replacement] of OPERATORS) {
      for (const match of line.matchAll(pattern)) {
        const mutated = line.slice(0, match.index) + replacement + line.slice(match.index + match[0].length);
        const lines = source.split('\n');
        lines[index] = mutated;
        out.push({ file, line: index + 1, column: match.index + 1, from: match[0], to: replacement || '(removed)',
          text: line.trim().slice(0, 100), fullText: line.trim(),
          diagnosticLiteral: isDiagnosticLiteral(line, match.index, match[0].length), source: lines.join('\n') });
      }
    }
  });
  return out;
}

/** A documented equivalence must name the exact line text, so an edited line is never excused by a stale entry. */
export function documentedEquivalence(mutant, entries) {
  return entries.find(e => e.file === mutant.file && e.text === mutant.fullText && e.from === mutant.from &&
    e.to === mutant.to && (e.column === undefined || e.column === mutant.column) &&
    typeof e.reason === 'string' && e.reason.trim().length >= 20) ?? null;
}

const runTests = cwd => new Promise(resolve => {
  let timedOut = false, settled = false;
  const done = value => { if (!settled) { settled = true; resolve(value); } };
  const child = spawn(process.execPath, ['--test', '--test-concurrency=1', ...tests], { cwd, stdio: 'ignore' });
  const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
  child.on('error', error => { clearTimeout(timer); done({ code: null, timedOut: false, error: error.message }); });
  child.on('close', code => { clearTimeout(timer); done({ code, timedOut, error: null }); });
});

async function inScratch(mutant) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fva-mutant-'));
  try {
    await cp(path.join(formal, 'src'), path.join(dir, 'src'), { recursive: true });
    await cp(path.join(formal, 'test'), path.join(dir, 'test'), { recursive: true });
    await cp(path.join(formal, 'package.json'), path.join(dir, 'package.json'));
    if (mutant) await writeFile(path.join(dir, 'src', mutant.file), mutant.source);
    return await runTests(dir);
  } catch (error) {
    return { code: null, timedOut: false, error: error.message };
  } finally { await rm(dir, { recursive: true, force: true }); }
}

export function classify(mutant, outcome, entries) {
  if (outcome.error !== null) return { disposition: 'harness-error', detail: outcome.error };
  if (outcome.timedOut) return { disposition: 'timed-out', detail: `stopped after ${timeoutMs} ms` };
  if (outcome.code !== 0) return { disposition: 'killed', detail: null };
  if (mutant.diagnosticLiteral) return { disposition: 'equivalent', detail: 'diagnostic literal: only the text of an error message changed' };
  const documented = documentedEquivalence(mutant, entries);
  if (documented) return { disposition: 'equivalent', detail: documented.reason };
  return { disposition: 'survived', detail: null };
}

async function main() {
  let entries = [];
  try {
    const doc = JSON.parse(await readFile(equivalentsFile, 'utf8'));
    if (doc?.schema !== 'fva.mutation-equivalents/1' || !Array.isArray(doc.entries)) throw new Error('unexpected schema');
    entries = doc.entries;
  } catch (error) {
    if (error.code !== 'ENOENT') { console.error(`cannot read ${equivalentsFile}: ${error.message}`); process.exitCode = 1; return; }
  }

  const all = [];
  for (const file of files) all.push(...mutants(await readFile(path.join(formal, 'src', file), 'utf8'), file));
  const selected = all.slice(0, limit);

  const baseline = await inScratch(null);
  if (baseline.error !== null || baseline.timedOut || baseline.code !== 0) {
    console.log(JSON.stringify({ baseline: 'failed', ...baseline,
      note: 'The unmutated tests must pass before mutants mean anything. No mutant was run.' }, null, 2));
    process.exitCode = 1;
    return;
  }
  console.error(`${selected.length} mutants across ${files.join(', ')}; ${parallel} at a time`);

  let next = 0;
  const results = [];
  async function worker() {
    while (next < selected.length) {
      const mutant = selected[next++];
      const outcome = await inScratch(mutant);
      const { source, fullText, ...summary } = mutant;
      results.push({ ...summary, ...classify(mutant, outcome, entries) });
      process.stderr.write('.');
    }
  }
  await Promise.all(Array.from({ length: parallel }, worker));
  results.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column || a.from.localeCompare(b.from));
  const by = name => results.filter(r => r.disposition === name);
  const counts = Object.fromEntries(['killed', 'survived', 'equivalent', 'timed-out', 'harness-error'].map(d => [d, by(d).length]));
  const semantic = selected.length - counts.equivalent;
  const summary = {
    baseline: 'passed', mutants: selected.length, ...counts,
    // Score over mutants that can change behavior; timeouts and harness errors are not kills.
    score: Number((semantic ? counts.killed / semantic : 1).toFixed(3)),
    survivors: by('survived'), equivalents: by('equivalent'), timedOut: by('timed-out'), harnessErrors: by('harness-error'),
  };
  if (outDir) {
    await mkdir(path.resolve(outDir), { recursive: true });
    await writeFile(path.join(path.resolve(outDir), 'results.json'), JSON.stringify({ ...summary, results }, null, 2) + '\n');
  }
  console.log(JSON.stringify(summary, null, 2));
  process.exitCode = counts.survived || counts['harness-error'] ? 1 : 0;
}

if (isMain(import.meta.url)) await main();
