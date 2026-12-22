// Where builds, models and evidence live, and that nothing downloads unless asked.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runProcess } from '../src/compiler.mjs';
import { buildFreshness } from '../src/kernel-replay.mjs';
import { CODE_ROOT, missingPackages, resolveRoot, syncWorkspace, workspaceFor } from '../src/root.mjs';
import { leanEnvironment } from '../src/sandbox.mjs';

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const server = fileURLToPath(new URL('../src/mcp-server.mjs', import.meta.url));
const temp = async t => { const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fva root '))); t.after(() => rm(dir, { recursive: true, force: true })); return dir; };

test('a checkout is its own root, a plugin install uses the home workspace, FVA_ROOT wins', () => {
  const plugin = '/home/u/.claude/plugins/cache/market/formal-verify-anything/0.4.0';
  assert.equal(resolveRoot({ env: {}, codeRoot: '/src/fva', home: '/home/u' }), '/src/fva');
  assert.equal(resolveRoot({ env: {}, codeRoot: plugin, home: '/home/u' }), workspaceFor('/home/u'));
  for (const folder of ['/home/u/.gemini/config/plugins/fva', '/work/app/.agents/plugins/fva'])
    assert.equal(resolveRoot({ env: {}, codeRoot: folder, home: '/home/u' }), workspaceFor('/home/u'), folder);
  assert.equal(resolveRoot({ env: { FVA_ROOT: '/other' }, codeRoot: plugin, home: '/home/u' }), '/other');
});

test('a workspace gets the Lean files, keeps user data across updates, and never takes over another folder', async t => {
  const dir = await temp(t), root = path.join(dir, 'workspace');
  const first = await syncWorkspace(root);
  assert.equal(first.managed, true);
  assert.ok(first.updated.includes(path.join('FormalVerify', 'Checker.lean')));
  assert.ok(!first.updated.some(file => file.includes('Models')), 'models belong to the user');
  const model = path.join(root, 'FormalVerify/Models/Mine.lean');
  await mkdir(path.dirname(model), { recursive: true });
  await writeFile(model, 'def mine := 1\n');
  await writeFile(path.join(root, 'FormalVerify/Checker.lean'), '-- an older version\n');
  assert.deepEqual((await syncWorkspace(root)).updated, [path.join('FormalVerify', 'Checker.lean')]);
  assert.equal(await readFile(path.join(root, 'FormalVerify/Checker.lean'), 'utf8'), await readFile(path.join(CODE_ROOT, 'FormalVerify/Checker.lean'), 'utf8'));
  assert.equal(await readFile(model, 'utf8'), 'def mine := 1\n');

  const checkout = path.join(dir, 'checkout');
  await mkdir(checkout);
  await writeFile(path.join(checkout, 'lakefile.toml'), 'name = "theirs"\n');
  assert.deepEqual(await syncWorkspace(checkout), { managed: false, updated: [] });
  assert.equal(await readFile(path.join(checkout, 'lakefile.toml'), 'utf8'), 'name = "theirs"\n');
  const documents = path.join(dir, 'documents');
  await mkdir(documents);
  await writeFile(path.join(documents, 'letter.txt'), 'hello');
  await assert.rejects(syncWorkspace(documents), /neither an FVA checkout nor an FVA workspace/);
});

test('without Mathlib no command starts Lake, which would download it', { skip: process.platform === 'win32' }, async t => {
  const dir = await temp(t), root = path.join(dir, 'workspace'), bin = path.join(dir, 'bin'), ran = path.join(dir, 'lake-ran');
  await syncWorkspace(root);
  assert.ok((await missingPackages(root)).includes('mathlib'));
  await mkdir(bin);
  await writeFile(path.join(bin, 'lake'), `#!/bin/sh\n[ "$1" = --version ] || echo "$@" >> '${ran}'\necho 'Lake version 5.0.0 (Lean version 4.24.0)'\n`);
  await chmod(path.join(bin, 'lake'), 0o755);
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, FVA_ROOT: root };

  const freshness = await buildFreshness(root, [], { lake: path.join(bin, 'lake') });
  assert.equal(freshness.reason, 'not_prepared');
  await assert.rejects(leanEnvironment(root, { lake: path.join(bin, 'lake') }), error => error.code === 'not_prepared' && /prepare/.test(error.message));

  const doctor = await runProcess(process.execPath, [cli, 'doctor'], { env, timeoutMs: 30000 });
  assert.equal(doctor.exitCode, 1);
  const report = JSON.parse(doctor.stdout);
  assert.equal(report.status, 'NOT_READY');
  const remedy = report.checks.find(c => c.name === 'Mathlib build cache').remedy;
  assert.match(remedy, /prepare/);
  assert.ok(remedy.includes(`FVA_ROOT='${root}'`), 'a folder name with a space is quoted');

  const call = (id, name, args) => JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
  const input = [call(1, 'fva_doctor', {}), call(2, 'fva_write_model', { name: 'M', source: 'import Init\ndef m : Nat := 1\n' }),
    call(3, 'fva_check', { problem: { id: 't', statement: 'theorem t : True', imports: ['Init'] } }),
    call(4, 'fva_verify', { problem: { id: 't', statement: 'theorem t : True', imports: ['Init'] }, proof: 'trivial' })].join('\n') + '\n';
  const mcp = await runProcess(process.execPath, [server], { env, input, timeoutMs: 60000 });
  const replies = mcp.stdout.trim().split('\n').map(JSON.parse);
  assert.equal(replies.length, 4);
  for (const reply of replies.slice(1)) assert.match(JSON.stringify(reply), /not set up yet/);
  await assert.rejects(readFile(ran), { code: 'ENOENT' }, 'lake ran');
});
