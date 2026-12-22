// The ways a first run goes wrong: linked paths, a missing Lean, a user's own repository, bad input.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runProcess } from '../src/compiler.mjs';
import { witness } from '../src/witness.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const temp = async t => { const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fva use '))); t.after(() => rm(dir, { recursive: true, force: true })); return dir; };
const run = (args, options = {}) => runProcess(process.execPath, args, { cwd: root, timeoutMs: 60000, ...options });
const cli = (...args) => run([path.join(root, 'formal/src/cli.mjs'), ...args]);
const digest = data => createHash('sha256').update(data).digest('hex');

test('programs work when they are reached through a link', async t => {
  const dir = await temp(t), link = path.join(dir, 'fva');
  await symlink(root, link);
  const help = await run([path.join(link, 'formal/src/cli.mjs'), '--help']);
  assert.match(help.stdout, /fva_verify/);
  const server = await run([path.join(link, 'formal/src/mcp-server.mjs')], { input: '{"jsonrpc":"2.0","id":1,"method":"ping"}\nnull\n' });
  const replies = server.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.ok(replies.some(reply => reply.id === 1 && reply.result), server.stderr);
  assert.ok(replies.some(reply => reply.id === null && reply.error.code === -32600), 'a null message gets an answer');
});

test('no program compares the typed path with its own path unresolved', async () => {
  const files = (await readdir(root, { recursive: true })).filter(file => file.endsWith('.mjs') && !/(^|\/)(\.lake|\.git|node_modules)\//u.test(file));
  for (const file of files) if (!/(src\/main|bench\/reference\/cli|test\/usability\.test)\.mjs$/u.test(file))
    assert.doesNotMatch(await readFile(path.join(root, file), 'utf8'), /process\.argv\[1\]/u, `${file} must use isMain`);
});

test('every command answers --help, and the words after -- are left alone', async () => {
  for (const command of ['setup', 'prepare', 'doctor', 'solve', 'verify', 'gate', 'witness', 'ledger', 'mcp', 'check-model', 'inspect-anneal', 'inspect-anneal-run', 'approve']) {
    const result = await cli(command, '--help');
    assert.equal(result.exitCode, 0, `${command}: ${result.stderr}`);
    assert.match(result.stdout, /Usage|Review commands/u, command);
  }
  assert.doesNotMatch((await cli('witness', '--', 'node', '--help')).stdout, /Usage/u);
});

test('check-model reads a manifest and sources in another repository', async t => {
  const dir = await temp(t);
  const doc = JSON.parse(await readFile(path.join(root, 'examples/security/sqli/sqli-fixed.provenance.json'), 'utf8'));
  for (const { path: file } of doc.sourceFiles) await cp(path.join(root, file), path.join(dir, file));
  await writeFile(path.join(dir, 'model.json'), JSON.stringify(doc));
  const inside = await run([path.join(root, 'formal/src/cli.mjs'), 'check-model', 'model.json'], { cwd: dir });
  assert.equal(inside.exitCode, 0, inside.stdout + inside.stderr);

  // The user's copy is the one that is checked, not the bundled file with the same name.
  const source = path.join(dir, doc.sourceFiles[0].path);
  await writeFile(source, `${await readFile(source, 'utf8')}\n// edited\n`);
  const edited = await run([path.join(root, 'formal/src/cli.mjs'), 'check-model', 'model.json'], { cwd: dir });
  assert.equal(edited.exitCode, 1);
  assert.match(edited.stdout, /Source SHA-256 mismatch/);

  await mkdir(path.join(dir, 'checks'));
  await writeFile(path.join(dir, 'checks/model.json'), JSON.stringify({ ...doc,
    sourceFiles: await Promise.all(doc.sourceFiles.map(async f => ({ ...f, sha256: digest(await readFile(path.join(dir, f.path))) }))) }));
  assert.match((await cli('check-model', path.join(dir, 'checks/model.json'))).stderr, /use --project/);
  assert.equal((await cli('check-model', path.join(dir, 'checks/model.json'), '--project', dir)).exitCode, 0);

  await writeFile(path.join(dir, 'escape.json'), JSON.stringify({ ...doc, sourceRoot: '../' }));
  assert.notEqual((await cli('check-model', path.join(dir, 'escape.json'))).exitCode, 0);
  await writeFile(path.join(dir, 'broken.json'), '{');
  assert.match((await cli('check-model', path.join(dir, 'broken.json'))).stderr, /broken\.json is not valid JSON/);
});

test('a missing Lean is never reported as a rejected proof', async t => {
  const dir = await temp(t);
  await cp(path.join(root, 'examples/first/problem.json'), path.join(dir, 'problem.json')).catch(() => {});
  const problem = { id: 'one', statement: 'theorem one : 1 = 1', imports: ['Mathlib'], opens: [] };
  await writeFile(path.join(dir, 'problem.json'), JSON.stringify(problem));
  const { renderStandalone, validateProblem } = await import('../src/guard.mjs');
  await writeFile(path.join(dir, 'one.lean'), renderStandalone(validateProblem(problem), 'by rfl', 200000));
  const result = await run([path.join(root, 'formal/src/cli.mjs'), 'verify', path.join(dir, 'problem.json'), path.join(dir, 'one.lean')],
    { env: { ...process.env, PATH: dir, FVA_ROOT: path.join(dir, 'empty') } });
  assert.equal(result.exitCode, 2, result.stdout + result.stderr);
  assert.equal(JSON.parse(result.stdout).status, 'UNAVAILABLE');
});

test('a reproduction that never started is refused and not recorded', async t => {
  const dir = await temp(t), target = path.join(dir, 'a.txt');
  await writeFile(target, 'x');
  await assert.rejects(witness({ argv: [path.join(dir, 'missing')], cwd: dir, expect: 'x', decision: 'value', target }), /could not start .*Nothing was recorded/u);
});

test('an empty ledger is not damage, and a ledger without its key is', async t => {
  const dir = await temp(t), env = { ...process.env, FVA_ROOT: dir };
  const command = [path.join(root, 'formal/src/cli.mjs'), 'ledger', 'verify'];
  const fresh = await run(command, { env });
  assert.equal(fresh.exitCode, 0, fresh.stderr);
  assert.equal(JSON.parse(fresh.stdout).status, 'EMPTY');
  await mkdir(path.join(dir, '.fva/ledger'), { recursive: true });
  await writeFile(path.join(dir, '.fva/ledger/chain.jsonl'), '{}\n');
  const damaged = await run(command, { env });
  assert.notEqual(damaged.exitCode, 0);
  assert.match(damaged.stderr, /key is missing/);
});

test('input errors name the problem', async t => {
  const dir = await temp(t);
  await writeFile(path.join(dir, 'null.json'), 'null');
  assert.match((await cli('gate', path.join(dir, 'null.json'))).stderr, /must hold one finding object/);
  assert.match((await cli('setup', '--agent')).stderr, /Missing value for --agent/);
});
