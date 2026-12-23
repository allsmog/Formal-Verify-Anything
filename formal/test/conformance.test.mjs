import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { comparisonSource, conformance, judge, makeInputs, readAnswers, readComparison, readModelRun, readRealRun } from '../src/conformance.mjs';
import { runProcess } from '../src/compiler.mjs';
import { PROJECT_ROOT, writeModelTool } from '../src/tools.mjs';

const live = { skip: process.env.FVA_INTEGRATION !== '1', timeout: 900000 };
const NAME = 'FvaTestConformance', MODULE = `FormalVerify.Models.${NAME}`;
const clamp = { name: 'clamp', lean: 'clamp', inputs: [{ type: 'Nat', max: 20 }], planted: ['fun n => clamp (n + 1)'] };
const base = { id: 'demo', imports: [MODULE], opens: [MODULE], tests: 60, functions: [clamp] };
const withFunction = fields => ({ ...base, functions: [{ ...clamp, ...fields }] });

test('a comparison file is refused when it is unclear, unsafe or could not notice a wrong model', () => {
  assert.equal(readComparison(base).functions[0].planted.length, 1);
  for (const [input, pattern] of [
    [withFunction({ planted: [] }), /at least one wrong version/], [withFunction({ planted: undefined }), /at least one wrong version/],
    [withFunction({ lean: 'sorry' }), /forbidden/], [withFunction({ lean: 'fun n => "x"' }), /quotation/], [withFunction({ lean: 'clamp\nend' }), /one line/],
    [withFunction({ planted: ['IO.println'] }), /forbidden/], [withFunction({ inputs: ['Float'] }), /not an input type/], [withFunction({ inputs: [{ type: 'Nat', values: [-1] }] }), /Nat values/],
    [withFunction({ inputs: [{ type: 'String', pieces: ['\ud800'] }] }), /pieces/], [withFunction({ ignore: true }), /unknown field/], [{ ...base, tests: 0 }, /tests/],
    [{ ...base, imports: ['Init'] }, /name the model/], [{ ...base, functions: [clamp, clamp] }, /differ/]]) assert.throws(() => readComparison(input), pattern);
});

test('every limit in a comparison file is checked on both sides', () => {
  const input = fields => withFunction({ inputs: [{ type: 'Nat', max: 5, ...fields }] });
  for (const [bad, pattern] of [
    [null, /an object/], [[], /an object/], ['x', /an object/], [{ ...base, id: 3 }, /simple name/], [{ ...base, id: 'a b' }, /simple name/],
    ...[-1, 1.5, 2 ** 32].map(seed => [{ ...base, seed }, /seed/]), ...[-1, 1.5, 20001].map(tests => [{ ...base, tests }, /tests/]),
    ...[-1, 0.5, 1001].map(maxLength => [input({ maxLength }), /maxLength/]), ...[-1, 0.5].map(max => [input({ max }), /max must/]),
    ...['a', [], ['a', 1]].map(pieces => [input({ pieces }), /pieces/]), [input({ type: 4 }), /type is required/], [input({ values: 3 }), /values/],
    ...['x', [], Array(33).fill(clamp)].map(functions => [{ ...base, functions }, /1 to 32/]), [withFunction({ name: 7 }), /simple name/], [withFunction({ name: 'a"b' }), /simple name/],
    ...['Nat', [], Array(9).fill('Bool')].map(inputs => [withFunction({ inputs }), /1 to 8/]), [withFunction({ planted: Array(17).fill('clamp') }), /wrong version/],
    ...['x', [1], [' '], ['fine', '']].map(relaxations => [withFunction({ relaxations }), /relaxations/]), [withFunction({ lean: 5 }), /one line/],
    [{ ...base, tests: 20000, functions: [1, 2, 3].map(n => ({ ...clamp, name: `f${n}` })) }, /at most 50000/]]) assert.throws(() => readComparison(bad), pattern, JSON.stringify(bad)?.slice(0, 200));
  const edge = readComparison({ ...base, seed: 0, tests: 20000, imports: ['Init', MODULE], functions: [{ ...clamp, inputs: [{ type: 'Nat', max: 0, maxLength: 0 }, { type: 'String', maxLength: 1000 }], relaxations: ['Stated.'] }] });
  assert.deepEqual([edge.seed, edge.functions[0].relaxations], [0, ['Stated.']]);
  assert.equal(readComparison({ ...base, seed: 0xffffffff, tests: 7 }).seed, 0xffffffff);
});

test('extra values must have the declared type', () => {
  const values = (type, list) => () => readComparison(withFunction({ inputs: [{ type, values: list }] }));
  for (const [type, good, bad] of [['Nat', [0, 7], [1.5, -1, '1']], ['Int', [-3], [0.5, '1']], ['Bool', [true, false], [0, 'true']], ['String', ['', 'x'], [1, '\ud800']],
    ['List Nat', [[], [1, 2]], [1, [1, -1], 'ab']], ['Option Nat', [null, 3], [-1, 'x']], ['List (List Bool)', [[[true], []]], [[true]]]]) {
    assert.doesNotThrow(values(type, good), type);
    for (const value of bad) assert.throws(values(type, [value]), /values/, `${type} ${JSON.stringify(value)}`);
  }
});

test('inputs hold the boundary values first, never repeat, and depend only on the seed', () => {
  const read = seed => makeInputs(readComparison({ ...base, seed, tests: 200, functions: [{ ...clamp, inputs: [{ type: 'Nat', max: 9, values: [77] }, { type: 'List (Option Int)', maxLength: 3 }, 'String'] }] }));
  const inputs = read(4);
  assert.deepEqual(inputs, read(4));
  assert.notDeepEqual(inputs, read(5));
  assert.equal(new Set(inputs.map(x => JSON.stringify(x))).size, inputs.length);
  assert.equal(inputs.length, 200);
  assert.deepEqual(inputs[0].args, [77, [], '']);
  for (const value of [77, 0, 1, 2, 9]) assert.ok(inputs.some(x => x.args[0] === value), `the boundary ${value} is tried`);
  assert.throws(() => readComparison({ ...base, tests: 3 }), /boundary values/);
  assert.deepEqual(makeInputs(readComparison(withFunction({ inputs: ['Bool'] }))).map(x => x.args[0]), [false, true], 'a small input type is covered and then stops');
});

test('answers must match the inputs one to one and stay exact', () => {
  assert.deepEqual(readAnswers('{"value":1}\n{"refused":true}\n{"value":null}\n', 3), [1, null, null]);
  for (const [text, pattern] of [['{"value":1}\n', /1 lines for 2/], ['{"value":1}\nhello\n', /not JSON/], ['{"value":1}\n{}\n', /must be/], ['{"value":1}\n{"value":2,"refused":true}\n', /must be/],
    ['{"value":1}\n{"value":[9007199254740993]}\n', /too large/]]) assert.throws(() => readAnswers(text, 2), pattern);
});

test('one mismatch is DIFFERENT, and a planted error that nothing catches is WEAK', () => {
  const comparison = readComparison(base), inputs = [1, 2].map(n => ({ function: 'clamp', args: [n] }));
  const status = (model, real) => judge(comparison, inputs, model, real).status;
  assert.equal(status([[1, 2], [2, 3]], [1, 2]), 'AGREED');
  assert.equal(status([[1, 1], [2, 2]], [1, 2]), 'WEAK');
  assert.equal(status([[1, 2], [3, 3]], [1, 2]), 'DIFFERENT');
  assert.equal(status([[null, 1], [2, 2]], [1, 2]), 'DIFFERENT', 'a refusal is an answer');
  assert.deepEqual(judge(comparison, inputs, [[1, 2], [3, 3]], [1, 2]).functions[0].examples, [{ args: [2], model: 3, real: 2 }]);
});

test('one bad function or one missed planted error is enough to change the result', () => {
  const two = readComparison({ ...base, functions: [{ ...clamp, planted: ['clamp', 'fun _ => 0'] }, { ...clamp, name: 'other' }] });
  const inputs = [['clamp', 7], ['clamp', 1], ['clamp', 10], ['other', 2], ['other', 3]].map(([name, n]) => ({ function: name, args: [n] }));
  const result = (model, real = [7, 1, 10, 2, null]) => judge(two, inputs, model, real);
  const right = [[7, 0, 0], [1, 0, 0], [10, 0, 0], [2, 9], [null, 9]];
  assert.equal(result(right).status, 'AGREED');
  assert.deepEqual(result(right).functions.map(f => [f.name, f.inputs, f.realAnswers, f.refusals]), [['clamp', 3, 3, 0], ['other', 2, 2, 1]]);
  assert.equal(result([...right.slice(0, 4), [4, 9]]).status, 'DIFFERENT', 'only the last function is wrong');
  assert.equal(result([[7, 7, 0], [1, 1, 0], [10, 10, 0], ...right.slice(3)]).status, 'WEAK', 'only one planted error is missed');
  // The shortest input comes first, and equal lengths keep their order.
  assert.deepEqual(result([[0, 0, 0], [0, 0, 0], [0, 0, 0], ...right.slice(3)]).functions[0].examples.map(x => x.args[0]), [7, 1, 10]);
  assert.throws(() => readAnswers('{"value":{"a":[1,{"b":9007199254740993}]}}\n', 1), /too large/);
  assert.deepEqual(readAnswers('{"value":{"a":[0.5,"9007199254740993",true]}}\n', 1), [{ a: [0.5, '9007199254740993', true] }]);
  assert.throws(() => readAnswers('{"refused":false}\n', 1), /must be/);
});

test('a run that failed in any way is never compared', () => {
  const ok = { exitCode: 0, timedOut: false, truncated: false, launchError: null, stderr: '' };
  const real = { ...ok, stdout: '{"value":1}\n' }, model = { ...ok, stdout: '[1,2]\nnonce 1\n' };
  const failures = [{ exitCode: 1 }, { exitCode: null }, { timedOut: true }, { truncated: true }, { launchError: 'none' }];
  assert.deepEqual(readRealRun(real, 1), [1]);
  assert.deepEqual(readRealRun({ ...real, stderr: 'a log line' }, 1), [1], 'the real code may log');
  for (const failure of failures) assert.throws(() => readRealRun({ ...real, ...failure }, 1), /the command/, JSON.stringify(failure));
  assert.deepEqual(readModelRun(model, 'nonce', 1), [[1, 2]]);
  for (const failure of [...failures, { stderr: 'PANIC' }, { stdout: '[1,2]\n' }, { stdout: '[1,2]\nother 1\n' }, { stdout: '[1]\n[1]\nnonce 1\n' }, { stdout: 'nonce 1\n' }, { stdout: '' }])
    assert.throws(() => readModelRun({ ...model, ...failure }, 'nonce', 1), /the model did not run/, JSON.stringify(failure));
  assert.throws(() => readModelRun({ ...model, stdout: '[1,9007199254740993]\nnonce 1\n' }, 'nonce', 1), /too large/);
});

test('a run without a command, a target or a sane time limit is refused before Lean starts', async () => {
  const good = { comparison: base, argv: ['node'], cwd: '/', target: '/x' };
  for (const [change, pattern] of [[{ argv: [] }, /needs a command/], [{ argv: 'node' }, /needs a command/], [{ argv: [''] }, /needs a command/], [{ target: undefined }, /--target/], [{ target: 'x' }, /--target/],
    [{ timeoutMs: 999 }, /--timeout-ms/], [{ timeoutMs: 3600001 }, /--timeout-ms/], [{ timeoutMs: NaN }, /--timeout-ms/], [{}, /does not exist/]])
    await assert.rejects(conformance({ ...good, ...change }, { root: '/nonexistent' }), pattern);
});

test('the command is refused before anything runs when it is incomplete', async () => {
  const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
  for (const args of [[], ['x.json'], ['--', 'node'], ['missing.json', '--', 'node'], ['x.json', '--expect', 'y', '--', 'node']])
    assert.equal((await runProcess(process.execPath, [cli, 'test-model', ...args])).exitCode, 2, args.join(' '));
  assert.match(comparisonSource(readComparison(base)), /fvaFunction0/);
});

const source = `import Init
namespace ${MODULE}
def clamp (n : Nat) : Nat := if n > 5 then 5 else n
def clampWrong (n : Nat) : Nat := if n ≥ 5 then 4 else n
structure Req where
  user : String
  admin : Bool
def handler (r : Req) (tags : List String) : Option Nat := if r.admin && r.user != "" then some (r.user.length + tags.length) else none
def third (xs : List Nat) : Nat := xs[2]!
end ${MODULE}
`;
// The "real code". It counts characters as Lean does, and it throws where the model returns none.
const driver = `import { createInterface } from 'node:readline';
const code = {
  clamp: n => Math.min(n, 5),
  handler: (user, admin, tags) => { if (!admin || !user) throw new Error('denied'); return [...user].length + tags.length; },
  third: xs => xs[2] ?? 0,
};
for await (const line of createInterface({ input: process.stdin })) {
  const { function: name, args } = JSON.parse(line);
  let answer;
  try { answer = { value: code[name](...args) }; } catch { answer = { refused: true }; }
  console.log(JSON.stringify(answer));
}
`;

test('live: the model and the code are run on the same inputs', live, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fva-conformance-')), target = path.join(dir, 'code.mjs');
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
    await rm(path.join(PROJECT_ROOT, 'FormalVerify/Models', `${NAME}.lean`), { force: true });
    await rm(path.join(PROJECT_ROOT, '.fva/comparisons/demo.json'), { force: true });
    for (const kind of ['olean', 'ilean', 'fva.json']) await rm(path.join(PROJECT_ROOT, '.lake/build/lib/lean/FormalVerify/Models', `${NAME}.${kind}`), { force: true });
  });
  await writeFile(target, driver);
  assert.equal((await writeModelTool({ name: NAME, source })).status, 'BUILT');
  const run = comparison => conformance({ comparison, argv: [process.execPath, target], cwd: dir, target }, { root: PROJECT_ROOT });
  const handler = { name: 'handler', lean: 'fun u a t => handler ⟨u, a⟩ t', inputs: ['String', 'Bool', 'List String'],
    planted: ['fun u a t => if a then some (u.length + t.length) else none', 'fun u a t => (handler ⟨u, a⟩ t).map (fun n => n + 1)'], relaxations: ['The code throws where the model returns none.'] };

  const agreed = await run({ ...base, tests: 300, functions: [clamp, handler] });
  assert.equal(agreed.status, 'AGREED', JSON.stringify(agreed.functions));
  assert.ok(agreed.functions[1].refusals > 0 && agreed.functions[1].planted.every(p => p.caught > 0));
  assert.match(agreed.relaxations.join(), /throws where the model returns none/);
  assert.equal(agreed.evidenceId, undefined, 'testing is never sealed as evidence');
  assert.equal(JSON.parse(await readFile(agreed.reportFile, 'utf8')).status, 'AGREED');

  const different = await run(withFunction({ lean: 'clampWrong' }));
  assert.equal(different.status, 'DIFFERENT');
  assert.deepEqual(different.functions[0].examples[0], { args: [5], model: 4, real: 5, repeats: true });

  // Values up to 3 never reach the limit, so they cannot tell the two versions apart.
  assert.equal((await run(withFunction({ inputs: [{ type: 'Nat', max: 3 }], planted: ['clampWrong'] }))).status, 'WEAK');
  // An index out of range prints a message and goes on with 0, which would agree with the code by accident.
  await assert.rejects(run(withFunction({ name: 'third', lean: 'third', inputs: ['List Nat'], planted: ['fun _ => 1'] })), /did not run: .*(?:PANIC|index)/isu);
});
