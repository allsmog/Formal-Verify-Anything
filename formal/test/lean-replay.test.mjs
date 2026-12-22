// Regression tests for the typed Lean provider, portable bundle and trusted
// replay (FVA-015, FVA-016, FVA-017, FVA-032). Offline tests use only
// synthetic fixtures plus the repository's pinned v2 artifacts, with an
// injected fake compiler. Set FVA_INTEGRATION=1 to also run real Lean checks.
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseLeanOutput } from '../src/compiler.mjs';
import { renderStandalone, validateProblem } from '../src/guard.mjs';
import {
  REQUIRED_FRESH_CHECKS, admitLeanFinal, checkLeanFinal, describeLeanProvider, prepareLeanFinal, sha256Hex,
} from '../src/providers/lean.mjs';
import { BundleError, buildLeanBundle, canonicalJson, exportLeanBundle, inspectLeanBundle } from '../src/receipts/lean-bundle.mjs';
import { replayLeanBundle } from '../src/receipts/lean-replay.mjs';
import { V2_EXPECTED_SUCCESSES, parseReplayV2Args, replayV2Successes } from '../scripts/replay-v2.mjs';

const formalRoot = fileURLToPath(new URL('../', import.meta.url));
const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const HEARTBEATS = 1000;
const demo = Object.freeze({ id: 'demo_add_zero', statement: 'theorem demo_add_zero (n : Nat) : n + 0 = n', imports: ['Init'], opens: [] });
const modelDemo = Object.freeze({ id: 'demo_model_limit', statement: 'theorem demo_model_limit : demoLimit = 3', imports: ['FormalVerify.Models.DemoModel'], opens: [] });
const sourceFor = (problem, body) => renderStandalone(validateProblem(problem), body, HEARTBEATS);
const demoSource = sourceFor(demo, 'simp');
const modelSource = sourceFor(modelDemo, 'rfl');
const unusedWarning = 'unused variable `h`\n\nNote: This linter can be disabled with `set_option linter.unusedVariables false`';

const temps = [];
async function tempDir(prefix) {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}
test.after(async () => { await Promise.all(temps.map(dir => rm(dir, { recursive: true, force: true }))); });

async function fixtureRoot() {
  const root = await tempDir('fva-lean-root-');
  await mkdir(path.join(root, 'FormalVerify', 'Models'), { recursive: true });
  await writeFile(path.join(root, 'lean-toolchain'), 'leanprover/lean4:v4.24.0\n');
  await writeFile(path.join(root, 'lakefile.toml'), 'name = "synthetic"\n');
  await writeFile(path.join(root, 'lake-manifest.json'), '{"packages":[]}\n');
  await writeFile(path.join(root, 'FormalVerify', 'Bridge.lean'), '-- synthetic bridge fixture\n');
  for (const name of ['Export', 'Checker']) await writeFile(path.join(root, 'FormalVerify', `${name}.lean`), '-- synthetic fixture\n');
  await writeFile(path.join(root, 'FormalVerify', 'Models', 'DemoModel.lean'), 'def demoLimit : Nat := 3\n');
  return root;
}

/** Stands in for the kernel replay. The real one is tested in kernel-replay.test.mjs. */
const fakeReplay = async () => ({ accepted: true, reason: null, detail: '', axioms: ['propext'], declarations: 1, artifacts: [] });

/** Fake compiler that emits real JSON diagnostics through the existing parser. */
function fakeCompile({ axioms = ['propext'], error = null, warning = null, failIds = [], onCall = null } = {}) {
  const calls = [];
  const compile = async (projectRoot, file) => {
    const info = await stat(file);
    calls.push({ projectRoot, file, dir: path.dirname(file), writable: (info.mode & 0o222) !== 0 });
    if (onCall) await onCall(calls.length);
    const source = await readFile(file, 'utf8');
    const theorem = /#fva_audit (\S+)\n$/.exec(source)[1];
    assert.ok(source.includes(`#fva_bind ${theorem}\naxiom ${theorem}`));
    const failing = error ?? (failIds.includes(theorem) ? 'unsolved goals' : null);
    const lines = [{ severity: 'information', data: `FVA_BOUND:${theorem}` }];
    if (failing) lines.push({ severity: 'error', data: failing, fileName: file, pos: { line: 9, column: 2 } });
    if (warning) lines.push({ severity: 'warning', data: warning, fileName: file, pos: { line: 9, column: 2 } });
    lines.push({ severity: 'information', fileName: file, pos: { line: 11, column: 0 },
      data: `FVA_AUDIT:${JSON.stringify({ version: 1, declaration: theorem, kind: 'theorem', kernel_checked: true, passed: true, axioms })}` });
    const stdout = `${lines.map(line => JSON.stringify(line)).join('\n')}\n`;
    return { exitCode: failing ? 1 : 0, signal: null, timedOut: false, launchError: null, stdout, stderr: '', truncated: false,
      elapsedMs: 1, ...parseLeanOutput(stdout) };
  };
  compile.calls = calls;
  return compile;
}

async function writeRawBundle(dir, manifest, blobs) {
  await mkdir(path.join(dir, 'objects', 'sha256'), { recursive: true });
  for (const bytes of blobs) await writeFile(path.join(dir, 'objects', 'sha256', sha256Hex(bytes)), bytes);
  const manifestBytes = Buffer.from(`${canonicalJson(manifest)}\n`);
  await writeFile(path.join(dir, 'manifest.json'), manifestBytes);
  return sha256Hex(manifestBytes);
}

async function exported(root, overrides = {}) {
  const dir = path.join(await tempDir('fva-bundle-'), 'bundle');
  return exportLeanBundle(dir, { problem: demo, source: demoSource, heartbeats: HEARTBEATS, projectRoot: root, ...overrides });
}

const replay = (root, bundle, overrides = {}) => replayLeanBundle({ replay: fakeReplay,
  bundleDir: bundle.bundleDir, trustedManifestSha256: bundle.manifestSha256, trustedProblems: [demo, modelDemo],
  heartbeats: HEARTBEATS, projectRoot: root, ...overrides,
});

// FVA-015: typed provider wrapping the existing final checks.

test('provider describes a static capability row with two fresh checks and explicit limitations', () => {
  const row = describeLeanProvider();
  assert.equal(row.freshChecks, 2);
  assert.deepEqual([...row.allowedAxioms], ['propext', 'Classical.choice', 'Quot.sound']);
  assert.ok(row.limitations.length >= 3);
  assert.ok(Object.isFrozen(row));
});

test('prepare freezes an exact plan and refuses changed theorems, placeholders and bad budgets', () => {
  const ok = prepareLeanFinal({ problem: demo, source: demoSource, heartbeats: HEARTBEATS });
  assert.equal(ok.ok, true);
  assert.equal(ok.plan.sourceSha256, sha256Hex(demoSource));
  assert.equal(ok.plan.statementSha256, sha256Hex(demo.statement));
  const changed = prepareLeanFinal({ problem: { ...demo, statement: 'theorem demo_add_zero (n : Nat) : n = n' }, source: demoSource, heartbeats: HEARTBEATS });
  assert.deepEqual([changed.ok, changed.refusal.reason], [false, 'guard_rejected']);
  const sorry = prepareLeanFinal({ problem: demo, source: demoSource.replace('  simp', '  sorry'), heartbeats: HEARTBEATS });
  assert.deepEqual([sorry.ok, sorry.refusal.reason], [false, 'guard_rejected']);
  const budget = prepareLeanFinal({ problem: demo, source: demoSource, heartbeats: HEARTBEATS + 1 });
  assert.equal(budget.ok, false);
  assert.equal(prepareLeanFinal({ problem: demo, source: demoSource, heartbeats: 0 }).ok, false);
  const escape = prepareLeanFinal({ problem: demo, source: demoSource.replace('  simp', '  run_tac pure ()'), heartbeats: HEARTBEATS });
  assert.equal(escape.ok, false);
});

test('two fresh checks run in separate read-only scratch copies that are removed afterwards', async () => {
  const root = await fixtureRoot();
  const compile = fakeCompile();
  const result = await admitLeanFinal({ problem: demo, source: demoSource, heartbeats: HEARTBEATS }, { projectRoot: root, compile, replay: fakeReplay });
  assert.equal(result.disposition, 'ADMITTED');
  assert.equal(compile.calls.length, REQUIRED_FRESH_CHECKS);
  assert.notEqual(compile.calls[0].dir, compile.calls[1].dir);
  assert.ok(compile.calls.every(call => !call.writable && call.projectRoot === root));
  assert.deepEqual(result.checks.map(check => check.kind), ['final', 'recheck']);
  for (const call of compile.calls) await assert.rejects(stat(call.dir), { code: 'ENOENT' });
  assert.ok(result.checks.every(check => !check.stdout.includes(compile.calls[check.index].dir)), 'scratch paths are scrubbed');
});

test('existing final dispositions are retained by the provider', async () => {
  const root = await fixtureRoot();
  const cases = [
    [{ error: 'unsolved goals' }, 'REJECTED', 'unsolved_goals', 1],
    [{ warning: 'declaration uses something odd' }, 'REJECTED', 'rejected_warning', 1],
    [{ warning: unusedWarning }, 'ADMITTED', null, 2],
    [{ axioms: ['propext', 'sorryAx'] }, 'REJECTED', 'axiom_audit', 1],
    [{ axioms: ['Demo.cheat'] }, 'REJECTED', 'axiom_audit', 1],
    [{ axioms: ['propext', 'Classical.choice', 'Quot.sound'] }, 'ADMITTED', null, 2],
  ];
  for (const [options, disposition, reason, calls] of cases) {
    const compile = fakeCompile(options);
    const result = await admitLeanFinal({ problem: demo, source: demoSource, heartbeats: HEARTBEATS }, { projectRoot: root, compile, replay: fakeReplay });
    assert.deepEqual([result.disposition, result.reason, compile.calls.length], [disposition, reason, calls], JSON.stringify(options));
  }
  const refused = await admitLeanFinal({ problem: demo, source: `${demoSource}#eval 1\n`, heartbeats: HEARTBEATS }, { projectRoot: root, compile: fakeCompile(), replay: fakeReplay });
  assert.deepEqual([refused.disposition, refused.reason], ['REFUSED', 'guard_rejected']);
});

test('a second-check failure stops admission even after a passing first check', async () => {
  const root = await fixtureRoot();
  let n = 0;
  const pass = fakeCompile();
  const fail = fakeCompile({ error: 'unknown identifier x' });
  const compile = async (...args) => (++n === 1 ? pass : fail)(...args);
  const plan = prepareLeanFinal({ problem: demo, source: demoSource, heartbeats: HEARTBEATS }).plan;
  const result = await checkLeanFinal(plan, demoSource, { projectRoot: root, compile, replay: fakeReplay });
  assert.deepEqual([result.disposition, result.reason, result.checks.length], ['REJECTED', 'unknown_tactic_or_identifier', 2]);
  const swapped = await checkLeanFinal(plan, demoSource.replace('simp', 'rfl'), { projectRoot: root, compile: fakeCompile(), replay: fakeReplay });
  assert.equal(swapped.reason, 'source_changed_after_plan');
});

// FVA-016: deterministic narrow export and inspection.

test('export is deterministic, narrow, portable and contains no local paths', async () => {
  const root = await fixtureRoot();
  const first = await exported(root);
  const second = await exported(root);
  assert.equal(first.manifestSha256, second.manifestSha256);
  const bytes = await readFile(path.join(first.bundleDir, 'manifest.json'));
  assert.deepEqual(bytes, await readFile(path.join(second.bundleDir, 'manifest.json')));
  assert.equal(sha256Hex(bytes), first.manifestSha256);
  assert.ok(!bytes.toString().includes(root));
  assert.deepEqual((await readdir(first.bundleDir)).sort(), ['manifest.json', 'objects']);
  assert.equal((await readdir(path.join(first.bundleDir, 'objects', 'sha256'))).length, 2);
  assert.deepEqual(first.manifest.objects.map(o => o.role), ['problem', 'proof-source']);
  assert.deepEqual(first.manifest.roots, [sha256Hex(demoSource)]);
  assert.equal(await readFile(path.join(first.bundleDir, 'objects', 'sha256', sha256Hex(demoSource)), 'utf8'), demoSource);
  await assert.rejects(exportLeanBundle(first.bundleDir, { problem: demo, source: demoSource, heartbeats: HEARTBEATS, projectRoot: root }),
    error => error instanceof BundleError && error.code === 'destination_exists');
});

test('export refuses secrets, local paths, missing pins, unsafe models and unguarded proofs', async () => {
  const root = await fixtureRoot();
  const token = ['gh', 'p_', 'x'.repeat(36)].join('');
  await assert.rejects(exported(root, { producerClaims: { note: token } }), error => error.code === 'secret_detected');
  await assert.rejects(exported(root, { producerClaims: { log: `${'/Us'}ers/someone/project` } }), error => error.code === 'secret_detected');
  await assert.rejects(exported(root, { source: demoSource.replace('  simp', '  sorry') }), { name: 'GuardError' });
  await writeFile(path.join(root, 'FormalVerify', 'Models', 'DemoModel.lean'), 'axiom cheat : False\n');
  await assert.rejects(exported(root, { problem: modelDemo, source: modelSource }), { name: 'GuardError' });
  await rm(path.join(root, 'lakefile.toml'));
  await assert.rejects(exported(root), error => error.code === 'dependency_unavailable');
});

test('inspection rejects unlisted, missing, tampered, linked, non-canonical and unknown-version bundles', async () => {
  const root = await fixtureRoot();
  const good = await inspectLeanBundle((await exported(root)).bundleDir);
  assert.deepEqual([good.ok, good.admissible], [true, true]);

  const extra = await exported(root);
  await writeFile(path.join(extra.bundleDir, 'run.sh'), 'echo hi\n');
  assert.equal((await inspectLeanBundle(extra.bundleDir)).reason, 'unlisted_content');

  const extraObject = await exported(root);
  await writeFile(path.join(extraObject.bundleDir, 'objects', 'sha256', sha256Hex('x')), 'x');
  assert.equal((await inspectLeanBundle(extraObject.bundleDir)).reason, 'unlisted_content');

  const tampered = await exported(root);
  const blob = path.join(tampered.bundleDir, 'objects', 'sha256', sha256Hex(demoSource));
  await chmod(blob, 0o644);
  await appendFile(blob, '  rfl\n');
  assert.equal((await inspectLeanBundle(tampered.bundleDir)).reason, 'digest_mismatch');

  const missing = await exported(root);
  await rm(path.join(missing.bundleDir, 'objects', 'sha256', sha256Hex(demoSource)), { force: true });
  assert.equal((await inspectLeanBundle(missing.bundleDir)).reason, 'incomplete');

  const linked = await exported(root);
  const target = path.join(linked.bundleDir, 'objects', 'sha256', sha256Hex(demoSource));
  await rm(target, { force: true });
  await symlink(path.join(root, 'lean-toolchain'), target);
  assert.equal((await inspectLeanBundle(linked.bundleDir)).reason, 'malformed');

  const pretty = await exported(root);
  const manifestFile = path.join(pretty.bundleDir, 'manifest.json');
  await chmod(manifestFile, 0o644);
  await writeFile(manifestFile, JSON.stringify(pretty.manifest, null, 2));
  assert.equal((await inspectLeanBundle(pretty.bundleDir)).reason, 'malformed');

  const future = await exported(root);
  const futureFile = path.join(future.bundleDir, 'manifest.json');
  await chmod(futureFile, 0o644);
  await writeFile(futureFile, canonicalJson({ ...future.manifest, version: 99 }));
  const unknown = await inspectLeanBundle(future.bundleDir);
  assert.deepEqual([unknown.ok, unknown.admissible, unknown.reason], [true, false, 'unknown_version']);
});

// FVA-017: trusted clean replay, separate from inspection.

test('replay verifies an exported bundle with two fresh checks against trusted inputs only', async () => {
  const root = await fixtureRoot();
  const bundle = await exported(root, { producerClaims: { status: 'whatever the producer says' } });
  const compile = fakeCompile();
  const receipt = await replay(root, bundle, { compile });
  assert.equal(receipt.status, 'VERIFIED', JSON.stringify(receipt));
  assert.equal(receipt.checks.length, 2);
  assert.equal(compile.calls.length, 2);
  assert.equal(receipt.producerClaimsUsed, false);
  assert.equal(receipt.closureStable, true);
  assert.ok(receipt.limitations.length > 0);

  const modelBundle = await exported(root, { problem: modelDemo, source: modelSource });
  assert.equal(modelBundle.manifest.models.length, 1);
  assert.equal((await replay(root, modelBundle, { compile: fakeCompile() })).status, 'VERIFIED');
});

test('replay refuses without a separately supplied exact digest and never trusts bundle claims', async () => {
  const root = await fixtureRoot();
  const bundle = await exported(root, { producerClaims: { verdict: 'VERIFIED', axioms: [] } });
  const compile = fakeCompile();
  assert.equal((await replay(root, bundle, { compile, trustedManifestSha256: undefined })).reason, 'trusted_digest_required');
  assert.equal((await replay(root, bundle, { compile, trustedManifestSha256: 'f'.repeat(64) })).reason, 'manifest_digest_mismatch');
  assert.equal((await replay(root, bundle, { compile, trustedManifestSha256: bundle.manifestSha256.toUpperCase() })).reason, 'trusted_digest_required');
  assert.equal(compile.calls.length, 0);
  const failing = await replay(root, bundle, { compile: fakeCompile({ error: 'unsolved goals' }) });
  assert.deepEqual([failing.status, failing.reason], ['REJECTED', 'unsolved_goals']);
});

test('a changed theorem cannot pass even when its own digest is supplied', async () => {
  const root = await fixtureRoot();
  const weakened = { ...demo, statement: 'theorem demo_add_zero (n : Nat) : n + 0 = n + 0' };
  const bundle = await exported(root, { problem: weakened, source: sourceFor(weakened, 'rfl') });
  const compile = fakeCompile();
  const receipt = await replay(root, bundle, { compile });
  assert.deepEqual([receipt.status, receipt.reason], ['REFUSED', 'statement_binding_mismatch']);
  assert.equal((await replay(root, await exported(root), { compile, trustedProblems: [] })).reason, 'unapproved_theorem');
  assert.equal((await replay(root, await exported(root), { compile, heartbeats: HEARTBEATS * 2 })).reason, 'budget_mismatch');
  assert.equal(compile.calls.length, 0);
});

test('an unexpected axiom cannot pass replay', async () => {
  const root = await fixtureRoot();
  const bundle = await exported(root);
  for (const axioms of [['sorryAx'], ['propext', 'Demo.cheat'], ['Lean.ofReduceBool']]) {
    const receipt = await replay(root, bundle, { compile: fakeCompile({ axioms }) });
    assert.deepEqual([receipt.status, receipt.reason], ['REJECTED', 'axiom_audit'], axioms.join(','));
  }
});

test('hand-built bundles with placeholders or compiled inputs are refused before compilation', async () => {
  const root = await fixtureRoot();
  const built = await buildLeanBundle({ problem: demo, source: demoSource, heartbeats: HEARTBEATS, projectRoot: root });
  const problemBytes = built.blobs.get('problem');
  const bad = Buffer.from(demoSource.replace('  simp', '  sorry'));
  const badDigest = sha256Hex(bad);
  const manifest = structuredClone(built.manifest);
  Object.assign(manifest.objects.find(o => o.role === 'proof-source'), { sha256: badDigest, bytes: bad.length });
  manifest.roots = [badDigest];
  manifest.subject.sourceSha256 = badDigest;
  const dir = path.join(await tempDir('fva-raw-'), 'bundle');
  const digest = await writeRawBundle(dir, manifest, [problemBytes, bad]);
  const compile = fakeCompile();
  const receipt = await replayLeanBundle({ bundleDir: dir, trustedManifestSha256: digest, trustedProblems: [demo], heartbeats: HEARTBEATS, projectRoot: root, compile, replay: fakeReplay });
  assert.deepEqual([receipt.status, receipt.reason], ['REFUSED', 'guard_rejected']);

  const olean = Buffer.from('compiled');
  const withCache = structuredClone(built.manifest);
  withCache.objects.push({ role: 'olean', sha256: sha256Hex(olean), bytes: olean.length, mediaType: 'application/octet-stream' });
  const dir2 = path.join(await tempDir('fva-raw-'), 'bundle');
  const digest2 = await writeRawBundle(dir2, withCache, [...built.blobs.values(), olean]);
  const cached = await replayLeanBundle({ bundleDir: dir2, trustedManifestSha256: digest2, trustedProblems: [demo], heartbeats: HEARTBEATS, projectRoot: root, compile, replay: fakeReplay });
  assert.deepEqual([cached.status, cached.reason], ['REFUSED', 'inspection_malformed']);
  assert.equal(compile.calls.length, 0);
});

test('environment pins and model bytes are trusted locally and must match', async () => {
  const root = await fixtureRoot();
  const bundle = await exported(root);
  const modelBundle = await exported(root, { problem: modelDemo, source: modelSource });
  await appendFile(path.join(root, 'lakefile.toml'), '# changed\n');
  const pins = await replay(root, bundle, { compile: fakeCompile() });
  assert.deepEqual([pins.status, pins.reason], ['REFUSED', 'environment_pin_mismatch']);
  assert.deepEqual(pins.differences.map(d => d.file), ['lakefile.toml']);

  const root2 = await fixtureRoot();
  const modelBundle2 = await exported(root2, { problem: modelDemo, source: modelSource });
  await writeFile(path.join(root2, 'FormalVerify', 'Models', 'DemoModel.lean'), 'def demoLimit : Nat := 4\n');
  assert.equal((await replay(root2, modelBundle2, { compile: fakeCompile() })).reason, 'model_binding_mismatch');
  await writeFile(path.join(root2, 'FormalVerify', 'Models', 'DemoModel.lean'), 'axiom cheat : False\n');
  assert.equal((await replay(root2, modelBundle2, { compile: fakeCompile() })).reason, 'model_guard_rejected');
  await rm(path.join(root2, 'FormalVerify', 'Models', 'DemoModel.lean'));
  assert.equal((await replay(root2, modelBundle2, { compile: fakeCompile() })).reason, 'dependency_unavailable');
  assert.ok(modelBundle);
});

test('an environment change during replay invalidates the result', async () => {
  const root = await fixtureRoot();
  const bundle = await exported(root);
  const compile = fakeCompile({ onCall: async n => { if (n === 1) await appendFile(path.join(root, 'FormalVerify', 'Bridge.lean'), '-- edit\n'); } });
  const receipt = await replay(root, bundle, { compile });
  assert.deepEqual([receipt.status, receipt.reason, receipt.closureStable], ['REJECTED', 'environment_changed_during_replay', false]);
});

// FVA-032: all 28 archived v2 successes, pinned local inputs only.

test('v2 replay attempts all 28 archived successes from pinned repository inputs', async () => {
  const seen = [];
  const summary = await replayV2Successes({ replay: fakeReplay, compile: fakeCompile({ axioms: ['propext', 'Classical.choice', 'Quot.sound'] }), onResult: r => seen.push(r) });
  assert.equal(summary.expectedSuccesses, V2_EXPECTED_SUCCESSES);
  assert.equal(summary.recordedSuccesses, 28);
  assert.equal(summary.attempted, 28);
  assert.equal(seen.length, 28);
  assert.equal(summary.complete, true);
  assert.deepEqual(summary.counts, { VERIFIED: 28, REJECTED: 0, REFUSED: 0, UNAVAILABLE: 0 }, JSON.stringify(summary.results.filter(r => r.status !== 'VERIFIED')));
  assert.equal(summary.status, 'VERIFIED');
  assert.deepEqual(new Set(summary.results.map(r => r.method)), new Set(['deterministic-v2', 'codex']));
  assert.ok(summary.results.every(r => /^[0-9a-f]{64}$/.test(r.manifestSha256) && r.checks.length === 2));
});

test('v2 replay keeps every failure visible with an explicit reason', async () => {
  const first = await replayV2Successes({ replay: fakeReplay, compile: fakeCompile(), only: [] });
  assert.equal(first.status, 'PARTIAL');
  const all = await replayV2Successes({ replay: fakeReplay, compile: fakeCompile({ failIds: ['mathd_algebra_293'] }) });
  assert.equal(all.attempted, 28);
  assert.equal(all.status, 'FAILED');
  const failed = all.results.filter(r => r.status !== 'VERIFIED');
  assert.ok(failed.length >= 1 && failed.every(r => r.id === 'mathd_algebra_293' && r.status === 'REJECTED' && r.reason === 'unsolved_goals'));
  assert.ok(failed.every(r => typeof r.checks[0].stdout === 'string'), 'failed rows retain native output');
  const axioms = await replayV2Successes({ replay: fakeReplay, compile: fakeCompile({ axioms: ['sorryAx'] }) });
  assert.equal(axioms.counts.REJECTED, 28);
});

test('v2 replay argument parsing rejects malformed options', () => {
  assert.deepEqual(parseReplayV2Args(['--only', 'codex/a', '--only', 'deterministic-v2/b', '--timeout-ms', '5']),
    { only: ['codex/a', 'deterministic-v2/b'], timeoutMs: 5 });
  assert.throws(() => parseReplayV2Args(['--timeout-ms', '0']));
  assert.throws(() => parseReplayV2Args(['--proposer', 'codex']));
  assert.throws(() => parseReplayV2Args(['--only']));
});

test('replay modules import no proposer, model, network or session code', async () => {
  const forbiddenModules = /(?:proposer|codex|claude|mcp-server|engine|lean-session|tools|setup)\.mjs$/;
  const forbiddenBuiltins = /^node:(?:http|https|http2|net|dgram|dns|tls|worker_threads|vm)$/;
  const seen = new Set();
  const visit = async file => {
    if (seen.has(file)) return;
    seen.add(file);
    const text = await readFile(file, 'utf8');
    assert.ok(!/\bfetch\s*\(|\beval\s*\(|new Function\b/.test(text), `dynamic code or fetch in ${file}`);
    for (const [, spec] of text.matchAll(/(?:from\s+|import\s*\(\s*)['"]([^'"]+)['"]/g)) {
      assert.ok(!forbiddenBuiltins.test(spec), `${file} imports ${spec}`);
      if (!spec.startsWith('.')) continue;
      const target = path.resolve(path.dirname(file), spec);
      assert.ok(!forbiddenModules.test(target), `${file} imports ${spec}`);
      await visit(target);
    }
  };
  for (const entry of ['src/providers/lean.mjs', 'src/receipts/lean-bundle.mjs', 'src/receipts/lean-replay.mjs', 'scripts/replay-v2.mjs'])
    await visit(path.join(formalRoot, entry));
  assert.ok(seen.size >= 6);
});

// Optional: real Lean against the installed pinned cache.

test('integration: real fresh replay of one archived success and a false synthetic theorem', { skip: process.env.FVA_INTEGRATION !== '1' }, async () => {
  const one = await replayV2Successes({ only: ['deterministic-v2/mathd_algebra_176', 'codex/mathd_algebra_176'], timeoutMs: 300_000 });
  assert.ok(one.attempted >= 1);
  assert.ok(one.results.every(r => r.status === 'VERIFIED'), JSON.stringify(one.results, null, 2));
  const falseProblem = { id: 'demo_false_succ', statement: 'theorem demo_false_succ (n : Nat) : n + 1 = n', imports: ['Init'], opens: [] };
  const source = renderStandalone(validateProblem(falseProblem), 'omega', 200_000);
  const bundle = await exportLeanBundle(path.join(await tempDir('fva-int-'), 'bundle'), { problem: falseProblem, source, heartbeats: 200_000, projectRoot: repoRoot });
  const receipt = await replayLeanBundle({ bundleDir: bundle.bundleDir, trustedManifestSha256: bundle.manifestSha256,
    trustedProblems: [falseProblem], heartbeats: 200_000, projectRoot: repoRoot, timeoutMs: 300_000 });
  assert.equal(receipt.status, 'REJECTED', JSON.stringify(receipt, null, 2));
});

test('replay refuses a changed transitive local import before invoking Lean', async () => {
  const root = await fixtureRoot();
  const models = path.join(root, 'FormalVerify', 'Models');
  const leaf = path.join(models, 'Helper.lean');
  await writeFile(leaf, 'import Init\ndef helperValue : Nat := 3\n');
  await writeFile(path.join(models, 'DemoModel.lean'), 'import FormalVerify.Models.Helper\ndef demoLimit := helperValue\n');
  const bundle = await exported(root, { problem: modelDemo, source: modelSource });
  assert.deepEqual(bundle.manifest.models.map(m => m.module), ['FormalVerify.Models.DemoModel', 'FormalVerify.Models.Helper']);
  await writeFile(leaf, 'import Init\ndef helperValue : Nat := 4\n');
  const compile = fakeCompile();
  assert.equal((await replay(root, bundle, { compile })).reason, 'model_binding_mismatch');
  assert.equal(compile.calls.length, 0);
});
