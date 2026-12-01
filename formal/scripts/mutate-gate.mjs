#!/usr/bin/env node
// Mutation testing for the filing gate. For each mutant (one operator flipped in one
// place) it copies formal/src and formal/test to a scratch directory, applies the
// mutant, and runs the gate's tests. A mutant the tests do not kill shows logic the
// tests do not pin down. No dependencies; run: node formal/scripts/mutate-gate.mjs
import { spawn } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const formal = fileURLToPath(new URL('../', import.meta.url));
const args = process.argv.slice(2);
const option = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback; };
const files = (option('--files', 'claims.mjs,evidence.mjs,ledger.mjs')).split(',');
const tests = (option('--tests', 'test/gate-v2.test.mjs,test/evidence.test.mjs')).split(',');
const parallel = Number(option('--parallel', String(Math.max(1, Math.min(4, os.cpus().length)))));
const limit = Number(option('--max', '100000'));

const OPERATORS = [
  [/===/g, '!=='], [/!==/g, '==='], [/>=/g, '<'], [/<=/g, '>'], [/ > /g, ' <= '], [/ < /g, ' >= '],
  [/&&/g, '||'], [/\|\|/g, '&&'], [/\btrue\b/g, 'false'], [/\bfalse\b/g, 'true'],
  [/\.some\(/g, '.every('], [/\.every\(/g, '.some('], [/!(?=[A-Za-z(])/g, ''],
];

// Lines that are comments, imports or plain text are not mutated.
const skip = line => /^\s*(\/\/|\*|\/\*|import )/.test(line) || /^\s*'.*',?$/.test(line);

function mutants(source, file) {
  const out = [];
  source.split('\n').forEach((line, index) => {
    if (skip(line)) return;
    for (const [pattern, replacement] of OPERATORS) {
      for (const match of line.matchAll(pattern)) {
        const mutated = line.slice(0, match.index) + replacement + line.slice(match.index + match[0].length);
        const lines = source.split('\n');
        lines[index] = mutated;
        out.push({ file, line: index + 1, from: match[0], to: replacement || '(removed)', text: line.trim().slice(0, 100), source: lines.join('\n') });
      }
    }
  });
  return out;
}

const run = (cwd) => new Promise(resolve => {
  const child = spawn(process.execPath, ['--test', '--test-concurrency=1', ...tests], { cwd, stdio: 'ignore' });
  const timer = setTimeout(() => child.kill('SIGKILL'), 180000);
  child.on('close', code => { clearTimeout(timer); resolve(code); });
});

const all = [];
for (const file of files) all.push(...mutants(await readFile(path.join(formal, 'src', file), 'utf8'), file));
const selected = all.slice(0, limit);
console.error(`${selected.length} mutants across ${files.join(', ')}; ${parallel} at a time`);

let next = 0, killed = 0;
const survivors = [];
async function worker() {
  while (next < selected.length) {
    const mutant = selected[next++];
    const dir = await mkdtemp(path.join(os.tmpdir(), 'fva-mutant-'));
    try {
      await cp(path.join(formal, 'src'), path.join(dir, 'src'), { recursive: true });
      await cp(path.join(formal, 'test'), path.join(dir, 'test'), { recursive: true });
      await cp(path.join(formal, 'package.json'), path.join(dir, 'package.json'));
      await writeFile(path.join(dir, 'src', mutant.file), mutant.source);
      const code = await run(dir);
      if (code === 0) survivors.push(mutant); else killed++;
    } finally { await rm(dir, { recursive: true, force: true }); }
    process.stderr.write('.');
  }
}
await Promise.all(Array.from({ length: parallel }, worker));
const score = selected.length ? killed / selected.length : 1;
console.log(JSON.stringify({ mutants: selected.length, killed, survived: survivors.length, score: Number(score.toFixed(3)),
  survivors: survivors.map(({ source, ...m }) => m) }, null, 2));
process.exitCode = survivors.length ? 1 : 0;
