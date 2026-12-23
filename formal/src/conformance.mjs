import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { GuardError, sha256, sourceHeader, validateProblem, validateTactic } from './guard.mjs';
import { runProcess } from './compiler.mjs';
import { canonicalJson } from './evidence.mjs';
import { buildFreshness } from './kernel-replay.mjs';
import { assertModelImports } from './models.mjs';
import { leanCommand } from './sandbox.mjs';

// Run a Lean model and the real code on the same inputs and compare the answers.
// This is testing. Agreement covers the inputs that were tried and nothing else, and it
// is never sealed as evidence. It is a CLI command and not an MCP tool, like the witness:
// it runs the user's code, so the host's permission system must approve the command.

export const COMPARE_NOTE = 'This is testing, not proof. Agreement covers only the inputs that were tried. A person must still review the model.';
const MAX_LINES = 50000, OUTPUT_LIMIT = 64 * 1024 * 1024;
const SIMPLE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u;
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const refuse = message => { throw new GuardError(message); };

/** mulberry32: small, fixed and the same on every machine, so a seed always names the same inputs. */
function random(seed) {
  let state = seed >>> 0;
  return limit => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return Math.floor(((t ^ (t >>> 14)) >>> 0) / 4294967296 * limit);
  };
}

const PIECES = ['a', 'b', '0', ' ', '/', '.', '-', '_', "'", '"', '\\', '\n', '\u00e9', '\u{1f600}'];
const only = (record, allowed, where) => {
  if (!isRecord(record)) refuse(`${where} must be an object`);
  for (const key of Object.keys(record)) if (!allowed.includes(key)) refuse(`${where} has an unknown field: ${key}`);
};

/** One input type: its Lean spelling, its boundary values, a generator, and a test for given values. */
function inputType(spec, where) {
  const type = typeof spec === 'string' ? { type: spec } : spec;
  only(type, ['type', 'max', 'pieces', 'maxLength', 'values'], where);
  const size = type.maxLength ?? 6, max = type.max ?? 20;
  if (!Number.isSafeInteger(size) || size < 0 || size > 1000) refuse(`${where}.maxLength must be an integer from 0 to 1000`);
  if (!Number.isSafeInteger(max) || max < 0) refuse(`${where}.max must be a nonnegative integer`);
  const pieces = type.pieces ?? PIECES;
  if (!Array.isArray(pieces) || !pieces.length || pieces.some(x => typeof x !== 'string' || !x.isWellFormed())) refuse(`${where}.pieces must be a nonempty array of strings`);
  const build = name => {
    const nested = /^(List|Option) (.+)$/u.exec(name);
    if (nested) {
      const inner = build(nested[2].replace(/^\((.*)\)$/u, '$1'));
      return nested[1] === 'Option'
        ? { lean: `(Option ${inner.lean})`, edges: [null, ...inner.edges], make: next => next(4) ? inner.make(next) : null, fits: x => x === null || inner.fits(x) }
        : { lean: `(List ${inner.lean})`, edges: [[], ...inner.edges.map(x => [x])], make: next => Array.from({ length: next(size + 1) }, () => inner.make(next)),
          fits: x => Array.isArray(x) && x.every(inner.fits) };
    }
    switch (name) {
      case 'Nat': return { lean: 'Nat', edges: [...new Set([0, 1, 2, max])], make: next => next(max + 1), fits: x => Number.isSafeInteger(x) && x >= 0 };
      case 'Int': return { lean: 'Int', edges: [...new Set([0, 1, -1, max, max ? -max : 0])], make: next => next(2 * max + 1) - max, fits: Number.isSafeInteger };
      case 'Bool': return { lean: 'Bool', edges: [false, true], make: next => next(2) === 1, fits: x => typeof x === 'boolean' };
      case 'String': return { lean: 'String', edges: ['', ...pieces], make: next => Array.from({ length: next(size + 1) }, () => pieces[next(pieces.length)]).join(''),
        fits: x => typeof x === 'string' && x.isWellFormed() };
      default: return refuse(`${where}: ${name} is not an input type. Use Nat, Int, Bool, String, List T or Option T, and build other values inside the Lean expression`);
    }
  };
  if (typeof type.type !== 'string') refuse(`${where}.type is required`);
  const made = build(type.type), values = type.values ?? [];
  if (!Array.isArray(values) || !values.every(made.fits)) refuse(`${where}.values must be an array of ${type.type} values`);
  return { ...made, edges: [...values, ...made.edges] };
}

const expression = (text, where) => {
  if (typeof text !== 'string' || /[\r\n]/u.test(text)) refuse(`${where} must be one line of Lean`);
  try { return validateTactic(text); } catch (error) { return refuse(`${where}: ${error.message}`); }
};

/** Read a comparison file. Every relaxation and every planted error is stated in it. */
export function readComparison(input) {
  only(input, ['id', 'imports', 'opens', 'seed', 'tests', 'functions'], 'the comparison');
  if (typeof input.id !== 'string' || !SIMPLE.test(input.id)) refuse('id must be a simple name');
  const seed = input.seed ?? 1, tests = input.tests ?? 1000;
  if (!Number.isSafeInteger(seed) || seed < 0 || seed > 0xffffffff) refuse('seed must be an integer from 0 to 4294967295');
  if (!Number.isSafeInteger(tests) || tests < 1 || tests > 20000) refuse('tests must be an integer from 1 to 20000');
  const { imports, opens } = validateProblem({ id: 'comparison', statement: 'theorem comparison : True', imports: input.imports, opens: input.opens ?? [] });
  if (!imports.some(name => name.startsWith('FormalVerify.'))) refuse('imports must name the model');
  if (!Array.isArray(input.functions) || !input.functions.length || input.functions.length > 32) refuse('functions must list 1 to 32 functions');
  const functions = input.functions.map((item, index) => {
    const where = `functions[${index}]`;
    only(item, ['name', 'lean', 'inputs', 'planted', 'relaxations'], where);
    if (typeof item.name !== 'string' || !SIMPLE.test(item.name)) refuse(`${where}.name must be a simple name`);
    if (!Array.isArray(item.inputs) || !item.inputs.length || item.inputs.length > 8) refuse(`${where}.inputs must list 1 to 8 inputs`);
    if (!Array.isArray(item.planted) || !item.planted.length || item.planted.length > 16)
      refuse(`${where}.planted must list at least one wrong version of the function, such as one with an off-by-one. The comparison has to catch it, or agreement would mean nothing`);
    const relaxations = item.relaxations ?? [];
    if (!Array.isArray(relaxations) || relaxations.some(x => typeof x !== 'string' || !x.trim())) refuse(`${where}.relaxations must be an array of sentences`);
    const inputs = item.inputs.map((x, i) => inputType(x, `${where}.inputs[${i}]`)), edges = inputs.reduce((n, x) => n + x.edges.length, 0);
    if (edges > tests) refuse(`${where} has ${edges} boundary values. Raise tests to at least that number`);
    return { name: item.name, lean: expression(item.lean, `${where}.lean`), inputs,
      planted: item.planted.map((x, i) => expression(x, `${where}.planted[${i}]`)), relaxations };
  });
  if (new Set(functions.map(f => f.name)).size !== functions.length) refuse('function names must differ');
  if (functions.length * tests > MAX_LINES) refuse(`functions times tests must be at most ${MAX_LINES}`);
  return { id: input.id, imports: [...imports], opens: [...opens], seed, tests, functions };
}

/** Boundary values first, in every combination if half of the budget can hold them, then seeded random values. */
export function makeInputs({ seed, tests, functions }) {
  const lines = [];
  functions.forEach((fn, index) => {
    const next = random(seed + index * 7919), seen = new Set();
    const add = args => { const key = JSON.stringify(args); if (!seen.has(key)) { seen.add(key); lines.push({ function: fn.name, args }); } };
    const combinations = fn.inputs.reduce((n, x) => n * x.edges.length, 1), room = Math.max(1, Math.floor(tests / 2));
    if (combinations <= room) for (let i = 0; i < combinations; i++) {
      let rest = i;
      add(fn.inputs.map(x => { const value = x.edges[rest % x.edges.length]; rest = Math.floor(rest / x.edges.length); return value; }));
    } else {
      // Too many to combine: every boundary value once with the others at their first, then random combinations.
      fn.inputs.forEach((x, at) => x.edges.forEach(value => add(fn.inputs.map((y, i) => (i === at ? value : y.edges[0])))));
      for (let i = 0; seen.size < room && i < room * 4; i++) add(fn.inputs.map(x => x.edges[next(x.edges.length)]));
    }
    for (let i = 0; seen.size < tests && i < tests * 4; i++) add(fn.inputs.map(x => x.make(next)));
  });
  return lines;
}

/** The Lean side: it decodes each input, runs the model and each planted error, and prints the answers. */
export function comparisonSource({ imports, opens, functions }) {
  const arm = (fn, text) => {
    const args = fn.inputs.map((_, i) => ` a${i}`).join('');
    return `_root_.Lean.ToJson.toJson ((${text})${args})`;
  };
  const defs = functions.map((fn, index) => [
    `def fvaFunction${index} (args : Array _root_.Lean.Json) : Except String _root_.Lean.Json := do`,
    ...fn.inputs.map((x, i) => `  let a${i} : ${x.lean} ← _root_.Lean.FromJson.fromJson? (args.getD ${i} _root_.Lean.Json.null)`),
    `  return _root_.Lean.Json.arr #[${[fn.lean, ...fn.planted].map(text => arm(fn, text)).join(', ')}]`].join('\n'));
  return `import Lean.Data.Json.FromToJson\n${sourceHeader({ imports, opens }, 400000)}${defs.join('\n\n')}

def fvaLine (line : String) : Except String _root_.Lean.Json := do
  let input ← _root_.Lean.Json.parse line
  let args ← (← input.getObjVal? "args").getArr?
  match ← (← input.getObjVal? "function").getStr? with
${functions.map((fn, index) => `  | "${fn.name}" => fvaFunction${index} args`).join('\n')}
  | other => throw s!"unknown function {other}"

def main (args : List String) : IO UInt32 := do
  let mut count := 0
  for line in ← _root_.IO.FS.lines (args.getD 1 "") do
    match fvaLine line with
    | .ok answer => _root_.IO.println answer.compress
    | .error message => _root_.IO.eprintln s!"input {count + 1}: {message}"; return 1
    count := count + 1
  _root_.IO.println s!"{args.getD 0 ""} {count}"
  return 0
`;
}

/** An integer outside the exact range of a JavaScript number could compare equal to a different one. */
function exact(value) {
  if (typeof value === 'number') return !Number.isInteger(value) || Number.isSafeInteger(value);
  return value === null || typeof value !== 'object' || Object.values(value).every(exact);
}

/** One JSON object for each input, in order: {"value": x}, or {"refused": true} when the code threw or said no. */
export function readAnswers(stdout, count) {
  const lines = stdout.split('\n').filter(line => line.trim());
  if (lines.length !== count) refuse(`the command printed ${lines.length} lines for ${count} inputs. Print exactly one JSON object for each input line, and nothing else on standard output`);
  return lines.map((line, index) => {
    let answer;
    try { answer = JSON.parse(line); } catch { refuse(`line ${index + 1} of the command's output is not JSON: ${line.slice(0, 200)}`); }
    if (!isRecord(answer) || Object.hasOwn(answer, 'value') === (answer.refused === true)) refuse(`line ${index + 1} must be {"value": ...} or {"refused": true}: ${line.slice(0, 200)}`);
    const value = answer.refused === true ? null : answer.value;
    if (!exact(value)) refuse(`line ${index + 1} holds an integer too large to compare exactly. Print it as a string on both sides`);
    return value;
  });
}

/** The answers of the real command, or a refusal. A run that failed in any way is never compared. */
export function readRealRun(raw, count) {
  if (raw.launchError || raw.timedOut || raw.truncated || raw.exitCode !== 0)
    refuse(`the command ${raw.launchError ? `did not start: ${raw.launchError}` : raw.timedOut ? 'ran out of time' : raw.truncated ? 'printed too much' : `exited with ${raw.exitCode ?? raw.signal}: ${raw.stderr.trim().slice(-1000)}`}`);
  return readAnswers(raw.stdout, count);
}

/** The answers of the model: one array for each input, then a last line that only a finished run can print. */
export function readModelRun(raw, nonce, count) {
  const lines = raw.stdout.split('\n').filter(Boolean), last = lines.pop();
  // A partial operation such as `xs[9]!` prints a message and goes on with a default value.
  if (raw.launchError || raw.timedOut || raw.truncated || raw.exitCode !== 0 || raw.stderr.trim() || last !== `${nonce} ${count}` || lines.length !== count)
    refuse(`the model did not run: ${(raw.launchError ?? (raw.timedOut ? 'ran out of time' : raw.stderr.trim() || raw.stdout.trim())).slice(0, 2000)}`);
  const answers = lines.map(line => JSON.parse(line));
  if (!answers.every(exact)) refuse('the model returned an integer too large to compare exactly. Return it as a string on both sides');
  return answers;
}

/** Compare the answers function by function. A comparison that misses a planted error has shown nothing. */
export function judge({ functions }, inputs, model, real) {
  const report = functions.map(fn => {
    const at = inputs.flatMap((x, i) => (x.function === fn.name ? [i] : []));
    const same = (i, arm) => canonicalJson(model[i][arm]) === canonicalJson(real[i]);
    const different = at.filter(i => !same(i, 0));
    return { name: fn.name, inputs: at.length, mismatches: different.length,
      realAnswers: new Set(at.map(i => canonicalJson(real[i]))).size, refusals: at.filter(i => real[i] === null).length,
      planted: fn.planted.map((lean, k) => ({ lean, caught: at.filter(i => !same(i, k + 1)).length })), relaxations: fn.relaxations,
      // The shortest inputs are the easiest to read and to run by hand.
      examples: different.sort((a, b) => JSON.stringify(inputs[a].args).length - JSON.stringify(inputs[b].args).length || a - b).slice(0, 5)
        .map(i => ({ args: inputs[i].args, model: model[i][0], real: real[i] })) };
  });
  const status = report.some(f => f.mismatches) ? 'DIFFERENT' : report.some(f => f.planted.some(p => !p.caught)) ? 'WEAK' : 'AGREED';
  return { status, functions: report };
}

const NEXT = {
  DIFFERENT: 'The model and the code disagree. Read the examples. Correct the model with fva_write_model, or, if the code is wrong, prove the counterexample and record it with witness. Proofs about this model do not describe this code until it agrees.',
  WEAK: 'The answers agree, but a planted error was not caught, so these inputs cannot tell a right model from a wrong one. Add pieces, values or a larger max that reach the difference.',
  AGREED: 'The model gave the same answers as the code on every input, and each planted error was caught. Compare again after a change to the model or the code.',
};

const digest = async file => sha256(await readFile(file).catch(() => refuse(`${file} cannot be read`)));

export async function conformance({ comparison: input, argv, cwd, target, timeoutMs = 300000 }, { root }) {
  const comparison = readComparison(input);
  if (!Array.isArray(argv) || !argv[0]) refuse('test-model needs a command after --');
  if (typeof target !== 'string' || !path.isAbsolute(target)) refuse('--target must name the file of the real code');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 3600000) refuse('--timeout-ms must be 1000 to 3600000');
  const models = await assertModelImports(root, comparison.imports);
  const built = await buildFreshness(root, comparison.imports);
  if (!built.ok) refuse(built.detail);
  const targetSha256 = await digest(target);
  const inputs = makeInputs(comparison), text = inputs.map(x => JSON.stringify(x)).join('\n') + '\n';
  const realRun = async (stdin, count) =>
    readRealRun(await runProcess(argv[0], argv.slice(1), { cwd, timeoutMs, maxOutputBytes: OUTPUT_LIMIT, input: stdin }), count);
  const real = await realRun(text, inputs.length);

  const scratch = await mkdtemp(path.join(os.tmpdir(), 'fva-compare-'));
  let model;
  try {
    const file = path.join(scratch, 'compare.lean'), inputFile = path.join(scratch, 'inputs.jsonl'), nonce = randomBytes(16).toString('hex');
    await writeFile(file, comparisonSource(comparison), { mode: 0o444 });
    await writeFile(inputFile, text, { mode: 0o444 });
    const launch = await leanCommand(root, ['-j1', '-M2048', '--run', file, nonce, inputFile]);
    model = readModelRun(await runProcess(launch.command, launch.args, { cwd: root, env: launch.env, timeoutMs, maxOutputBytes: OUTPUT_LIMIT }), nonce, inputs.length);
  } finally { await rm(scratch, { recursive: true, force: true }); }

  const result = judge(comparison, inputs, model, real);
  // Run each example again, alone and in a new process. An answer that changes depends on something else.
  for (const fn of result.functions) for (const example of fn.examples) {
    const [again] = await realRun(`${JSON.stringify({ function: fn.name, args: example.args })}\n`, 1);
    example.repeats = canonicalJson(again) === canonicalJson(example.real);
  }
  if (await digest(target) !== targetSha256) refuse('the target file changed during the comparison');
  const report = { schemaVersion: 1, tool: 'fva test-model', id: comparison.id, ...result, seed: comparison.seed,
    relaxations: ['A refusal by the code equals none in the model, whatever the reason for it.', ...result.functions.flatMap(f => f.relaxations.map(x => `${f.name}: ${x}`))],
    models: models.map(m => ({ module: m.module, sha256: m.sha256 })), command: argv, target: { path: target, sha256: targetSha256 },
    comparisonSha256: sha256(canonicalJson(input)), comparedAt: new Date().toISOString(), next: NEXT[result.status], note: COMPARE_NOTE };
  const directory = path.join(root, '.fva', 'comparisons');
  await mkdir(directory, { recursive: true });
  const file = path.join(directory, `${comparison.id}.json`);
  await writeFile(file, JSON.stringify(report, null, 2) + '\n');
  return { ...report, reportFile: file };
}
