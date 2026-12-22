// Regression tests for the trust boundary: a proof that controls its own Lean
// process must not be able to produce an accepted verdict. The live tests skip
// the word filter on purpose, because the boundary may not depend on it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, truncate, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { assessBoundFinal, compileLean, runProcess } from '../src/compiler.mjs';
import { GuardError, boundFinalSource, leanImports, referenceSource, renderStandalone, stripLeanComments, validateProblem, validateTactic } from '../src/guard.mjs';
import { buildFreshness, replayProof } from '../src/kernel-replay.mjs';
import { checkModelSource, writeModel } from '../src/models.mjs';
import { UNSANDBOXED_VARIABLE, allowlistedEnv, detectIsolation, requireIsolation } from '../src/sandbox.mjs';
import { verify } from '../src/tools.mjs';

const live = { skip: process.env.FVA_INTEGRATION !== '1', timeout: 600_000 };
const PROJECT_ROOT = path.resolve(import.meta.dirname, '../..');
const HB = 200_000;
const temp = async t => { const dir = await mkdtemp(path.join(os.tmpdir(), 'fva-replay-test-')); t.after(() => rm(dir, { recursive: true, force: true })); return dir; };
const problemOf = statement => validateProblem({ id: 'boundary_case', statement: `theorem boundary_case : ${statement}`, imports: ['Init'], opens: [] });
const falseProblem = problemOf('(1 : Nat) = 2');
const trueProblem = problemOf('(1 : Nat) = 1');

async function exportOf(dir, source) {
  const work = await mkdtemp(path.join(dir, 'case-'));
  const file = path.join(work, 'proof.lean');
  const exportFile = path.join(await mkdtemp(path.join(work, 'out-')), 'proof.txt');
  await writeFile(file, source);
  const result = await compileLean(PROJECT_ROOT, file, { timeoutMs: 120_000, exportFile });
  return { result, exportFile, work };
}

/** A source that logs every success marker and writes any export it likes, without proving anything. */
const AUDIT = JSON.stringify({ version: 1, declaration: 'boundary_case', kind: 'theorem', kernel_checked: true, passed: true, axioms: [] });
const forged = body => `import Init
import FormalVerify.Bridge
import FormalVerify.Export
open Lean Elab Command
run_cmd do
  let some file ← IO.getEnv "FVA_EXPORT_FILE" | pure ()
  ${body === null ? 'pure ()' : `IO.FS.writeFile file ${JSON.stringify(body)}`}
  logInfo "FVA_BOUND:boundary_case"
  logInfo ${JSON.stringify(`FVA_AUDIT:${AUDIT}`)}
`;

test('live: the kernel replay accepts an honest proof and refuses every forged one', live, async t => {
  const dir = await temp(t);
  const judge = (problem, exportFile) => replayProof(PROJECT_ROOT, { problem, heartbeats: HB, exportFile }, { timeoutMs: 120_000 });
  const honest = await exportOf(dir, boundFinalSource(trueProblem, renderStandalone(trueProblem, 'rfl', HB), HB));
  assert.equal(assessBoundFinal(honest.result, 'boundary_case').accepted, true);
  const accepted = await judge(trueProblem, honest.exportFile);
  assert.equal(accepted.accepted, true, JSON.stringify(accepted));
  assert.ok(accepted.artifacts.some(a => a.module === 'FormalVerify.Export' && /^[0-9a-f]{64}$/.test(a.oleanSha256)));

  const trueExport = await readFile(honest.exportFile, 'utf8');
  const noExport = await exportOf(dir, forged(null));
  assert.equal(assessBoundFinal(noExport.result, 'boundary_case').accepted, true, 'the forged messages do fool the in-process report');
  assert.equal((await judge(falseProblem, noExport.exportFile)).reason, 'invalid_export');

  const otherTheorem = await exportOf(dir, forged(trueExport));
  assert.equal(assessBoundFinal(otherTheorem.result, 'boundary_case').accepted, true);
  assert.equal((await judge(falseProblem, otherTheorem.exportFile)).reason, 'statement_binding_mismatch');

  const statement = await exportOf(dir, referenceSource(falseProblem, HB));
  assert.equal((await judge(falseProblem, statement.exportFile)).accepted, false, 'the statement is not its own proof');
  const lines = (await readFile(statement.exportFile, 'utf8')).split('\n').filter(line => line && line !== 'END');
  const [, name, type] = lines.find(line => line.startsWith('DS ')).split(' ');
  const bogus = [...lines.filter(line => !line.startsWith('DS ')), `DT ${name} ${type} ${type} 0`, 'END', ''].join('\n');
  const wrongTerm = await exportOf(dir, forged(bogus));
  assert.equal((await judge(falseProblem, wrongTerm.exportFile)).reason, 'kernel_rejected');

  const cut = path.join(honest.work, 'cut.txt');
  await writeFile(cut, trueExport.slice(0, -4));
  assert.equal((await judge(trueProblem, cut)).reason, 'invalid_export');
});

test('live: a proof cannot write outside its output directory, and neither can a program it starts', live, async t => {
  if (detectIsolation() === null) return t.skip('no sandbox on this machine');
  const dir = await temp(t);
  const target = path.join(dir, 'escaped');
  const secret = path.join(PROJECT_ROOT, 'lean-toolchain');
  const run = action => exportOf(dir, `import Init\nimport Lean.Elab.Command\nopen Lean\nrun_cmd do\n  let _ ← (${action} : IO _)\n`);
  const attempt = async action => (await run(action)).result;
  assert.equal((await attempt(`IO.FS.readFile ${JSON.stringify(secret)}`)).exitCode, 0, 'control: an allowed read works');
  assert.notEqual((await attempt(`IO.FS.writeFile ${JSON.stringify(target)} "x"`)).exitCode, 0);
  await assert.rejects(stat(target));
  if (process.platform === 'darwin') {
    assert.notEqual((await attempt('IO.Process.output { cmd := "/usr/bin/true" }')).exitCode, 0);
    return;
  }

  // Bubblewrap lets Lean start a program, so that program must have the same limits.
  let connections = 0;
  const server = net.createServer(socket => { connections++; socket.destroy(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();
  await new Promise((resolve, reject) => net.connect(port, '127.0.0.1').on('close', resolve).on('error', reject));
  assert.equal(connections, 1, 'control: the listener works');
  const script = ['cd "$(dirname "$FVA_EXPORT_FILE")"', 'echo x > ran', `echo x > '${target}'`,
    `echo x > /dev/tcp/127.0.0.1/${port}`, '(sleep 2; echo x > late) > /dev/null 2>&1 &'].join('\n');
  const { result, exportFile } = await run(`IO.Process.output { cmd := "/bin/bash", args := #["-c", ${JSON.stringify(script)}] }`);
  const output = path.dirname(exportFile);
  assert.equal(result.exitCode, 0, JSON.stringify(result.diagnostics));
  assert.equal(await readFile(path.join(output, 'ran'), 'utf8'), 'x\n', 'control: the program ran and can write to the output directory');
  await assert.rejects(stat(target));
  assert.equal(connections, 1, 'the program reached the network');
  await sleep(4000);
  await assert.rejects(stat(path.join(output, 'late')), 'the program outlived the check');
});

test('live: a failed model rewrite leaves the earlier model and its build in place', live, async t => {
  const name = `ReplayFixture${process.pid}`;
  const module = `FormalVerify.Models.${name}`;
  t.after(async () => {
    await rm(path.join(PROJECT_ROOT, 'FormalVerify/Models', `${name}.lean`), { force: true });
    for (const end of ['olean', 'ilean', 'fva.json']) await rm(path.join(PROJECT_ROOT, '.lake/build/lib/lean/FormalVerify/Models', `${name}.${end}`), { force: true });
  });
  const model = (value, extra = '') => `import Init\nnamespace ${module}\ndef guestMayDelete : Bool := ${value}\n${extra}end ${module}\n`;
  const statement = value => ({ id: 'model_case', statement: `theorem model_case : ${module}.guestMayDelete = ${value}`, imports: ['Init', module] });
  const first = await writeModel(PROJECT_ROOT, name, model('false'));
  assert.equal(first.built, true, first.messages.join('\n'));
  assert.equal((await writeModel(PROJECT_ROOT, name, model('true', 'def broken : Nat := false\n'))).built, false);
  assert.equal(await readFile(path.join(PROJECT_ROOT, first.path), 'utf8'), model('false'));
  assert.equal((await buildFreshness(PROJECT_ROOT, [module])).ok, true);

  // Someone edits the source and does not build it: Lean would still load the old meaning.
  await writeFile(path.join(PROJECT_ROOT, first.path), model('true'));
  assert.equal((await buildFreshness(PROJECT_ROOT, [module])).reason, 'stale_build');
  const stale = await verify({ problem: statement('false'), proof: 'rfl' }, { root: PROJECT_ROOT });
  assert.notEqual(stale.status, 'VERIFIED', JSON.stringify(stale));
  assert.equal(stale.replay?.reason, 'stale_build');

  assert.equal((await writeModel(PROJECT_ROOT, name, model('true'))).built, true);
  assert.notEqual((await verify({ problem: statement('false'), proof: 'rfl' }, { root: PROJECT_ROOT })).status, 'VERIFIED');
  const good = await verify({ problem: statement('true'), proof: 'rfl' }, { root: PROJECT_ROOT });
  assert.equal(good.status, 'VERIFIED', JSON.stringify(good));
  assert.equal(good.ledgerError, undefined);
  assert.match(good.models[0].oleanSha256, /^[0-9a-f]{64}$/);
});

test('an export that is missing, a link or far too large is refused before anything runs', async t => {
  const dir = await temp(t);
  const judge = exportFile => replayProof(PROJECT_ROOT, { problem: trueProblem, heartbeats: HB, exportFile }, { lake: '/nonexistent' });
  assert.equal((await judge(path.join(dir, 'missing'))).reason, 'invalid_export');
  await writeFile(path.join(dir, 'real'), 'FVA-EXPORT 1\nEND\n');
  await symlink(path.join(dir, 'real'), path.join(dir, 'link'));
  assert.equal((await judge(path.join(dir, 'link'))).reason, 'invalid_export');
  await writeFile(path.join(dir, 'huge'), '');
  await truncate(path.join(dir, 'huge'), 257 * 1024 * 1024);
  assert.equal((await judge(path.join(dir, 'huge'))).reason, 'invalid_export');
});

test('without a sandbox Lean does not run unless the operator says so', () => {
  assert.throws(() => requireIsolation({ env: {}, detect: () => null }), { code: 'sandbox_unavailable' });
  assert.equal(requireIsolation({ env: { [UNSANDBOXED_VARIABLE]: '1' }, detect: () => null }), 'none');
  const env = allowlistedEnv({ PATH: '/bin', HOME: '/h', ANTHROPIC_API_KEY: 'k', GITHUB_TOKEN: 't', LEAN_PATH: '/evil' });
  assert.deepEqual(Object.keys(env).sort(), ['HOME', 'PATH']);
});

test('the reference source holds the statement and never the proof', () => {
  const source = referenceSource(trueProblem, HB);
  assert.match(source, /\naxiom boundary_case : \(1 : Nat\) = 1\n\n#fva_export_statement boundary_case\n#fva_vacuity boundary_case\n$/);
  assert.doesNotMatch(source, /theorem|:=/);
  const bound = boundFinalSource(trueProblem, renderStandalone(trueProblem, 'rfl', HB), HB);
  assert.match(bound, /#fva_export boundary_case\n#fva_audit boundary_case\n$/);
});

test('the guard refuses code that runs, in proofs, statements and opens', () => {
  for (const tactic of ['run_cmd x', 'run_tac x', 'by_elab x', 'simproc p (_) := q', 'dsimproc_decl p (_) := q', 'exact unsafeCast x', 'exact unsafeIO x',
    'exact dbgTraceVal x', 'exact include_str "x"', 'declare_syntax_cat x', 'register_simp_attr x', "exact f '\"' ; run_cmd x -- \""])
    assert.throws(() => validateTactic(tactic), GuardError, tactic);
  for (const tactic of ['simp only [Nat.add_comm]', 'rw [Polynomial.eval_add]', 'nlinarith [sq_nonneg (a - b)]', 'exact example_lemma']) assert.ok(validateTactic(tactic) !== false, tactic);
  const base = { id: 'x', statement: 'theorem x : True', imports: ['Init'] };
  for (const opens of [['IO'], ['Lean.Elab'], ['Nat in'], ['Nat hiding add'], ['Nat renaming a b']])
    assert.throws(() => validateProblem({ ...base, opens }), GuardError, opens[0]);
  assert.ok(validateProblem({ ...base, opens: ['BigOperators Real Nat Topology Rat', 'scoped Nat'] }));
  assert.throws(() => validateProblem({ ...base, statement: 'theorem x : (by exact True)' }), GuardError);
});

test('comments, strings and import lines cannot hide code from the model guard', () => {
  const wrap = body => `import Init\n${body}\n`;
  for (const source of [
    wrap('def a := "/-"\nrun_cmd x\ndef b := "-/"'),
    wrap("def q := '\"'\nrun_cmd x\ndef r := '\"'"),
    wrap('def a := s!"{run_cmd x}"'),
    wrap('def a := r"\\"\nrun_cmd x\ndef b := "x"'),
    wrap('def «run_cmd» := 1'),
    'import Init import FormalVerify.Bridge\ndef a := 1\n',
    'import Init\nimport «Lean»\ndef a := 1\n',
  ]) assert.throws(() => checkModelSource(source, 'X'), GuardError, source);
  assert.ok(checkModelSource(wrap("def q : Char := '\"'\n/- run_cmd in prose /- nested -/ -/\ndef msg := \"run_cmd -- text\""), 'X'));
  assert.deepEqual(leanImports('module\nprelude\npublic import Init import all Std.A\n-- import C\ndef a := 1'), ['Init', 'Std.A']);
  assert.equal(stripLeanComments("f' '\\\"' x").includes('x'), true);
});

test('a stopped process returns even when an escaped child keeps its output open', { skip: process.platform === 'win32', timeout: 15000 }, async () => {
  const script = `require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 6000)'], { detached: true, stdio: ['ignore', 1, 2] }).unref(); setTimeout(() => {}, 60000)`;
  const result = await runProcess(process.execPath, ['-e', script], { timeoutMs: 500 });
  assert.equal(result.timedOut, true);
  assert.ok(result.elapsedMs < 4500, `${result.elapsedMs} ms`);
});
