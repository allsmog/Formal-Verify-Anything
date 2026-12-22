import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkModelSource } from '../src/models.mjs';

const server = fileURLToPath(new URL('../src/mcp-server.mjs', import.meta.url));
const integration = process.env.FVA_INTEGRATION === '1';
const model = `import Init
namespace FormalVerify.Models.FvaTestCounter
/-- A bounded counter. -/
structure Counter where
  value : Nat
  limit : Nat
  deriving DecidableEq, Repr
@[simp] def inc (c : Counter) : Counter := if c.value < c.limit then { c with value := c.value + 1 } else c
end FormalVerify.Models.FvaTestCounter
`;

function connect(env = {}) {
  const child = spawn(process.execPath, [server], { stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, ...env } });
  let buffer = '', id = 0;
  const waiting = new Map();
  child.stdout.on('data', chunk => {
    buffer += chunk;
    for (let i; (i = buffer.indexOf('\n')) >= 0;) {
      const message = JSON.parse(buffer.slice(0, i)); buffer = buffer.slice(i + 1);
      waiting.get(message.id)?.(message); waiting.delete(message.id);
    }
  });
  const call = (method, params) => new Promise(resolve => {
    const n = ++id; waiting.set(n, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n');
  });
  const tool = async (name, args) => {
    const reply = await call('tools/call', { name, arguments: args });
    return { ...JSON.parse(reply.result.content[0].text), isError: reply.result.isError };
  };
  return { call, tool, close: () => child.stdin.end() };
}

test('the model guard admits definitions and refuses proofs, axioms and build-time code', () => {
  assert.equal(checkModelSource(model, 'FvaTestCounter').module, 'FormalVerify.Models.FvaTestCounter');
  assert.ok(checkModelSource('import Init\n/-- a theorem in prose -/\ndef x : Nat := 1\n-- sorry\n', 'X'));
  for (const [source, pattern] of [
    ['import Init\ntheorem t : True := trivial\n', /theorem/], ['import Init\naxiom a : False\n', /axiom/],
    ['import Init\ndef x : Nat := sorry\n', /sorry/], ['import Init\n#eval IO.println 1\n', /#/],
    ['import Init\nset_option maxHeartbeats 0\n', /set_option/], ['import Init\nmacro "x" : term => `(1)\n', /macro/],
    ['import Init\n@[implemented_by y] def x : Nat := 1\n', /implemented_by/], ['import Init\n@[csimp] def x : Nat := 1\n', /attribute/],
    ['import FormalVerify.Examples.TokenModel\ndef x : Nat := 1\n', /imports/], ['def x : Nat := 1\n', /import/],
    ['import Init\ndef x : IO Unit := IO.println 1\n', /executable/], ['import FormalVerify.Models.X\ndef x : Nat := 1\n', /imports/],
  ]) assert.throws(() => checkModelSource(source, 'X'), pattern, source);
  assert.throws(() => checkModelSource(model, 'lowercase'), /capitalized/);
});

test('the server reads the folders that the client has open, also when it runs somewhere else', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fva-roots-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const project = path.join(dir, 'my project'), other = path.join(dir, 'other'), root = path.join(dir, 'fva');
  for (const folder of [project, other]) { await mkdir(folder); await writeFile(path.join(folder, 'a.md'), 'Only admins may export.\n'); }
  const child = spawn(process.execPath, [server], { cwd: other, stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, FVA_ROOT: root, FVA_SOURCE_ROOTS: '' } });
  t.after(() => child.kill());
  let open = [{ uri: pathToFileURL(project).href }, { uri: 'https://example.com/x' }, { uri: 7 }], asked = 0;
  const waiting = new Map();
  createInterface({ input: child.stdout }).on('line', line => {
    const message = JSON.parse(line);
    if (message.method === 'roots/list') { asked++; child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { roots: open } }) + '\n'); }
    else waiting.get(message.id)?.(message);
  });
  const write = message => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const call = (id, method, params) => new Promise(resolve => { waiting.set(id, resolve); write({ id, method, params }); });
  const cite = (id, file) => call(id, 'tools/call', { name: 'fva_cite_source', arguments: { path: file, lineStart: 1, lineEnd: 1, quote: 'Only admins may export', sourceKind: 'vendor-docs' } }).then(r => r.result);
  await call(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: { roots: { listChanged: true } } });
  write({ method: 'notifications/initialized' });
  assert.equal((await cite(2, path.join(project, 'a.md'))).isError, false);
  assert.equal((await cite(3, 'a.md')).isError, false, 'a relative path starts at the open project');
  assert.equal((await cite(4, path.join(dir, 'secret.md'))).isError, true);
  open = [];
  write({ method: 'notifications/roots/list_changed' });
  assert.equal((await cite(5, path.join(project, 'a.md'))).isError, true, 'a closed project is no longer readable');
  assert.equal(asked, 2);
});

test('the MCP server answers initialize and tools/list, and refuses bad input as a tool result', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fva-mcp-'));
  const client = connect({ FVA_ROOT: root });
  try {
    const init = await client.call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } });
    assert.equal(init.result.protocolVersion, '2025-06-18');
    assert.equal(init.result.serverInfo.name, 'formal-verify-anything');
    assert.match(init.result.instructions, /fva_verify/);
    const tools = (await client.call('tools/list', {})).result.tools.map(t => t.name);
    assert.deepEqual(tools, ['fva_doctor', 'fva_write_model', 'fva_read_model', 'fva_refute', 'fva_check', 'fva_solve', 'fva_verify', 'fva_record_finding',
      'fva_cite_source', 'fva_search_prior_art', 'fva_record_review', 'fva_ledger']);
    assert.equal((await client.call('tools/call', { name: 'nope', arguments: {} })).error.code, -32602);
    assert.equal((await client.call('unknown/method', {})).error.code, -32601);
    const refused = await client.tool('fva_write_model', { name: 'Bad', source: 'import Init\ntheorem t : False := sorry\n' });
    assert.equal(refused.status, 'REFUSED'); assert.equal(refused.isError, true);
    const missing = await client.tool('fva_check', { problem: { id: 't', statement: 'theorem t : True',
      imports: ['FormalVerify.Models.Missing'] } });
    assert.match(missing.reason, /does not exist/);
    const escape = await client.tool('fva_verify', { problem: { id: 't', statement: 'theorem t : True' }, proof: 'sorry' });
    assert.equal(escape.status, 'REFUSED');
    const badRole = await client.tool('fva_verify', { problem: { id: 't', statement: 'theorem t : True' }, proof: 'trivial', role: 'bug' });
    assert.equal(badRole.status, 'REFUSED'); assert.match(badRole.reason, /role/);
    const badFinding = await client.tool('fva_record_finding', { finding: { id: 'x' }, exportDir: root });
    assert.equal(badFinding.status, 'REFUSED'); assert.match(badFinding.reason, /finding\./);
    const badCite = await client.tool('fva_cite_source', { path: '/etc/hostname', lineStart: 1, lineEnd: 1, quote: 'not a real quote', sourceKind: 'code' });
    assert.equal(badCite.status, 'REFUSED'); assert.match(badCite.reason, /outside the source roots/);
    assert.equal((await client.tool('fva_ledger', {})).status, 'INTACT');
  } finally { client.close(); await rm(root, { recursive: true, force: true }); }
});

test('an agent can write a model, check a partial proof, and verify a proof with real Lean', { skip: !integration, timeout: 600000 }, async () => {
  const client = connect();
  const exportDir = await mkdtemp(path.join(os.tmpdir(), 'fva-export-'));
  const problem = { id: 'fva_test_inc_le_limit', statement: 'theorem fva_test_inc_le_limit (c : Counter) (h : c.value ≤ c.limit) : (inc c).value ≤ c.limit',
    imports: ['FormalVerify.Models.FvaTestCounter'], opens: ['FormalVerify.Models.FvaTestCounter'] };
  try {
    assert.equal((await client.tool('fva_write_model', { name: 'FvaTestCounter', source: model })).status, 'BUILT');
    const first = await client.tool('fva_check', { problem, proof: '' });
    assert.equal(first.status, 'OPEN'); assert.match(first.goals[0], /⊢ \(inc c\)\.value ≤ c\.limit/);
    const split = await client.tool('fva_check', { problem, proof: 'unfold inc\nsplit' });
    assert.equal(split.status, 'OPEN'); assert.equal(split.goals.length, 2);
    const typo = await client.tool('fva_check', { problem, proof: 'unfold inc\nsplitt' });
    assert.equal(typo.status, 'ERROR'); assert.equal(typo.errors[0].proofLine, 2);
    const proof = 'unfold inc\nsplit <;> simp_all <;> omega';
    assert.equal((await client.tool('fva_check', { problem, proof })).status, 'CLOSED');
    const verified = await client.tool('fva_verify', { problem, proof, exportDir });
    assert.equal(verified.status, 'VERIFIED');
    assert.deepEqual(verified.checks.map(c => c.kind), ['final', 'recheck']);
    assert.ok(verified.checks.every(c => c.audit.axioms.every(a => ['propext', 'Classical.choice', 'Quot.sound'].includes(a))));
    assert.equal(verified.models[0].reviewed, false);
    assert.equal(verified.role, 'property'); assert.equal(verified.evidence, undefined);
    const cx = await client.tool('fva_verify', { problem, proof, role: 'counterexample' });
    assert.equal(cx.status, 'VERIFIED'); assert.equal(cx.role, 'counterexample'); assert.equal(cx.evidence, 'model-only');
    assert.match(cx.evidenceId, /^ev_[0-9a-f]{24}$/, cx.ledgerError);
    const sealed = await client.tool('fva_ledger', { evidenceId: cx.evidenceId });
    assert.equal(sealed.status, 'FOUND'); assert.equal(sealed.record.payload.role, 'counterexample');
    const wrong = await client.tool('fva_verify', { problem, proof: 'simp' });
    assert.equal(wrong.status, 'REJECTED');
  } finally {
    client.close();
    await rm(exportDir, { recursive: true, force: true });
    const root = fileURLToPath(new URL('../../', import.meta.url));
    await rm(path.join(root, 'FormalVerify/Models/FvaTestCounter.lean'), { force: true });
  }
});

test('opt-in review tools agree with CLI data and cannot grant themselves execution', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fva-read-'));
  const { check, inspect } = await import('../src/review/service.mjs');
  const bundle = path.join(root, 'current');
  t.after(() => rm(root, { recursive: true, force: true }));
  await check({ target: 'builtin:queue.edited', contract: 'builtin:queue.base', out: bundle });
  const client = connect({ FVA_REVIEW_ROOT: root });
  t.after(client.close);
  const expected = await inspect({ bundle });
  const got = await client.tool('fva_inspect', { bundleId: 'current' });
  assert.equal(got.isError, false, JSON.stringify(got));
  assert.equal(got.reported.result, 'refuted');
  assert.deepEqual(got.view, expected.view);
  const receiptId = 'current';
  assert.equal((await client.tool('fva_explain', { receiptId })).receiptSha256, got.receiptSha256);
  const args = { receiptId, profile: 'finite-local' };
  assert.equal((await client.tool('fva_replay', args)).executed, false);
  for (const extra of [{ execute: true }, { grant: 'self' }, { receiptId: '../x' }, { profile: 'shell' }])
    assert.equal((await client.tool('fva_replay', { ...args, ...extra })).isError, true);
});

test('the read-only review profile denies legacy tools and remains usable after refusal', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fva-only-'));
  t.after(() => rm(root, {recursive:true,force:true}));
  const client = connect({FVA_REVIEW_ROOT:root,FVA_REVIEW_ONLY:'1'});
  t.after(client.close);
  const init = await client.call('initialize',{protocolVersion:'2025-06-18'});
  assert.match(init.result.instructions,/cannot execute/);
  const result = await client.call('tools/list',{});
  assert.deepEqual(result.result.tools.map(t=>t.name),['fva_inspect','fva_explain','fva_replay']);
  const denied = await client.call('tools/call',{name:'fva_solve',arguments:{}});
  assert.equal(denied.error.code,-32602);
  assert.deepEqual((await client.call('ping',{})).result,{});
});
