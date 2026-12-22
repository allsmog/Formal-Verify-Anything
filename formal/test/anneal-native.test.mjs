// Offline tests for the guarded native Anneal worker (FVA-018 to 021).
// No test spawns a real process: every execution path uses an injected fake.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { chmod, mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ANNEAL_PINS, SCALAR_FIXTURE } from '../src/providers/anneal/schema.mjs';
import { REQUIRED_CONTROLS } from '../../workers/supervisor/controls.mjs';
import { LOCK_KIND } from '../../workers/anneal/pins.mjs';
import {
  CONFIG_KIND, CONFIG_PATH, checkAbsolutePath, checkOwnership, validateWorkerConfig,
} from '../../workers/anneal-linux/native-config.mjs';
import {
  INPUT_NAMES, checkAncestors, collectPreflight, evaluateHost, evaluateResources, isIssuedPreflight,
} from '../../workers/anneal-linux/native-preflight.mjs';
import {
  buildStageCommand, childEnvironment, diagnose, runStage, terminalKind,
} from '../../workers/anneal-linux/native-exec.mjs';
import { executeRun, exitFor, main, parseArgs } from '../../workers/anneal-linux/run.mjs';

const h = (s) => createHash('sha256').update(s).digest('hex');
const LINUX = Object.freeze({ platform: 'linux', arch: 'x64', glibc: '2.35', uid: 1000, totalMemBytes: 64 * 1024 ** 3, cores: 16 });
const MAC = Object.freeze({ platform: 'darwin', arch: 'arm64', glibc: null, uid: 501, totalMemBytes: 16 * 1024 ** 3, cores: 8 });
const EXE_BYTES = Object.freeze({ 'cargo-anneal': 'fake-a', 'anneal-audit': 'fake-b', lean: 'fake-c', 'sandbox-launcher': 'fake-d' });
const ROOT = '/srv/fva-anneal';

function baseConfig(dirs = { bin: `${ROOT}/bin`, base: `${ROOT}/input-base`, variant: `${ROOT}/input-variant`, out: `${ROOT}/out` }) {
  return {
    kind: CONFIG_KIND,
    workerId: 'linux-worker-a',
    lock: {
      kind: LOCK_KIND,
      revision: ANNEAL_PINS.research.revision,
      leanToolchain: ANNEAL_PINS.research.leanToolchain,
      image: `sha256:${h('image')}`,
      platform: 'x86_64-linux-gnu',
      rustToolchainEpoch: 'epoch-2025-06-01',
      archiveSha256: h('archive'),
      semanticEpochs: { mir: 1 },
      executables: Object.fromEntries(Object.entries(EXE_BYTES).map(([k, v]) => [k, h(v)])),
      compilerBuildIds: { rustc: 'build-1' },
      systemLibraries: [{ name: 'libc.so.6', sha256: h('libc') }],
      sandboxProbe: { status: 'passed', sha256: h('probe') },
    },
    executables: {
      'cargo-anneal': { path: `${dirs.bin}/cargo-anneal` },
      'anneal-audit': { path: `${dirs.bin}/anneal-audit` },
      lean: { path: `${dirs.bin}/lean` },
    },
    launcher: {
      name: 'sandbox-launcher',
      path: `${dirs.bin}/sandbox-launcher`,
      args: ['--unshare-all', '--ro-bind', '{input}', '/input', '--bind', '{out}', '/out', '--'],
    },
    inputRoots: { base: dirs.base, variant: dirs.variant },
    outRoot: dirs.out,
    controls: Object.fromEntries(REQUIRED_CONTROLS.map((c) => [c, true])),
    budget: { wallSeconds: 60, memoryBytes: 1024 ** 3, cores: 1, scratchBytes: 1024 ** 2, processes: 16 },
  };
}
const codes = (r) => r.problems.map((p) => p.code);

test('config: a complete reviewed configuration validates', () => {
  const r = validateWorkerConfig(baseConfig());
  assert.deepEqual(r.problems, []);
  assert.equal(r.ok, true);
  assert.equal(CONFIG_PATH.startsWith('/etc/'), true);
});

test('config: substitutions, missing guarantees and unsafe launcher options fail closed', () => {
  const cases = [
    [(c) => { c.lock.revision = ANNEAL_PINS.observedLater.revision; c.lock.qualification = 'separate'; }, 'unreviewed-revision'],
    [(c) => { c.lock.rustToolchainEpoch = 'nightly'; }, 'lock-unresolved-pin'],
    [(c) => { c.lock.platform = 'aarch64-linux-gnu'; }, 'lock-wrong-platform'],
    [(c) => { c.controls.networkDisabled = false; }, 'control-not-guaranteed'],
    [(c) => { delete c.controls.processGroupKill; }, 'control-not-guaranteed'],
    [(c) => { c.budget.wallSeconds = 10 ** 6; }, 'budget-over-ceiling'],
    [(c) => { delete c.budget.memoryBytes; }, 'budget-missing-budget'],
    [(c) => { c.executables.cargo = { path: '/usr/bin/cargo' }; }, 'unapproved-executable'],
    [(c) => { c.executables.lean.path = 'bin/lean'; }, 'executable-path'],
    [(c) => { c.executables.lean.path = '/opt/../tmp/lean'; }, 'executable-path'],
    [(c) => { delete c.lock.executables.lean; }, 'executable-unlocked'],
    [(c) => { delete c.lock.executables['sandbox-launcher']; }, 'launcher-unlocked'],
    [(c) => { c.launcher.args.push('--share-net'); }, 'launcher-network-option'],
    [(c) => { c.launcher.args = c.launcher.args.filter((a) => a !== '{out}'); }, 'launcher-args'],
    [(c) => { c.launcher.args.push('<pinned-absolute-lean-path>'); }, 'launcher-args'],
    [(c) => { c.launcher.name = 'cargo-anneal'; }, 'bad-launcher-name'],
    [(c) => { c.outRoot = `${ROOT}/input-base/out`; }, 'out-root-overlaps-input'],
    [(c) => { c.inputRoots.variant = `${ROOT}/input-base/v`; }, 'input-roots-overlap'],
    [(c) => { c.extra = true; }, 'unknown-field'],
    [(c) => { c.kind = 'other'; }, 'wrong-kind'],
  ];
  for (const [mutate, code] of cases) {
    const c = structuredClone(baseConfig());
    mutate(c);
    const r = validateWorkerConfig(c);
    assert.equal(r.ok, false, code);
    assert.ok(codes(r).includes(code), `${code} in ${JSON.stringify(codes(r))}`);
  }
  assert.equal(validateWorkerConfig(null).ok, false);
  assert.equal(checkAbsolutePath('/a/{input}'), 'path has control, brace, angle or backslash characters');
});

test('ownership: admin files and private output roots are enforced without following links', () => {
  const st = (o) => ({ mode: 0o100644, uid: 0, isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false, ...o });
  assert.deepEqual(checkOwnership(st({}), 'admin-file'), []);
  assert.ok(checkOwnership(st({ uid: 1000 }), 'admin-file').includes('not-admin-owned'));
  assert.ok(checkOwnership(st({ mode: 0o100666 }), 'admin-file').includes('group-or-other-writable'));
  assert.ok(checkOwnership(st({ mode: 0o104755 }), 'admin-file').includes('setid-bit'));
  assert.ok(checkOwnership(st({ isSymbolicLink: () => true }), 'admin-file').includes('symlink-refused'));
  const dir = (o) => st({ mode: 0o40700, uid: 1000, isFile: () => false, isDirectory: () => true, ...o });
  assert.deepEqual(checkOwnership(dir({}), 'owner-private-dir', { ownerUid: 1000 }), []);
  assert.ok(checkOwnership(dir({ mode: 0o40755 }), 'owner-private-dir', { ownerUid: 1000 }).includes('mode-too-open'));
  assert.ok(checkOwnership(dir({ uid: 0 }), 'owner-private-dir', { ownerUid: 1000 }).includes('wrong-owner'));
  assert.deepEqual(checkOwnership(null, 'admin-file'), ['stat-unavailable']);
});

test('host: only unprivileged x86_64 glibc Linux is admitted', () => {
  assert.deepEqual(evaluateHost(LINUX), []);
  assert.ok(evaluateHost(MAC).every((p) => p.code === 'wrong-host'));
  assert.ok(evaluateHost({ ...LINUX, arch: 'arm64' }).some((p) => p.field === 'arch'));
  assert.ok(evaluateHost({ ...LINUX, glibc: null }).some((p) => p.field === 'libc'));
  assert.ok(evaluateHost({ ...LINUX, glibc: '2.12' }).some((p) => p.field === 'libc'));
  assert.ok(evaluateHost({ ...LINUX, uid: 0 }).some((p) => p.code === 'running-as-root'));
  assert.ok(evaluateHost({ ...LINUX, uid: null }).some((p) => p.code === 'uid-unknown'));
  const budget = baseConfig().budget;
  assert.deepEqual(evaluateResources(LINUX, budget, 10 ** 12), []);
  assert.ok(evaluateResources({ ...LINUX, totalMemBytes: 1 }, budget, 10 ** 12).some((p) => p.code === 'insufficient-memory'));
  assert.ok(evaluateResources({ ...LINUX, cores: 0 }, budget, 10 ** 12).some((p) => p.code === 'insufficient-cores'));
  assert.ok(evaluateResources(LINUX, budget, 0).some((p) => p.code === 'insufficient-scratch'));
});

async function writeFixtureTree(dir, { inputBytes = (name) => `not the pinned ${name}` } = {}) {
  const dirs = { bin: path.join(dir, 'bin'), base: path.join(dir, 'input-base'), variant: path.join(dir, 'input-variant'), out: path.join(dir, 'out') };
  for (const d of Object.values(dirs)) await mkdir(d, { mode: 0o755 });
  await chmod(dirs.out, 0o700);
  for (const [name, bytes] of Object.entries(EXE_BYTES)) {
    await writeFile(path.join(dirs.bin, name), bytes, { mode: 0o755 });
    await chmod(path.join(dirs.bin, name), 0o755);
  }
  for (const root of [dirs.base, dirs.variant]) {
    for (const name of INPUT_NAMES) {
      await writeFile(path.join(root, name), inputBytes(name), { mode: 0o644 });
      await chmod(path.join(root, name), 0o644);
    }
  }
  const configPath = path.join(dir, 'config.json');
  await writeFile(configPath, JSON.stringify(baseConfig(dirs)), { mode: 0o644 });
  await chmod(configPath, 0o644);
  return { dirs, configPath };
}

test('preflight: offline fixture tree passes every check except the pinned input digests', async (t) => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fva-native-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await chmod(dir, 0o755);
  const { configPath } = await writeFixtureTree(dir);
  const uid = process.getuid();
  const report = await collectPreflight({
    configPath, host: { ...LINUX, uid }, adminUid: uid, statfsImpl: async () => ({ bavail: 10 ** 9, bsize: 4096 }),
  });
  assert.equal(report.executes, false);
  assert.equal(report.ready, false);
  assert.equal(report.qualification, 'none');
  const remaining = new Set(codes(report));
  assert.deepEqual([...remaining], ['plan-input-digest-mismatch'], JSON.stringify(report.problems));
  assert.equal(isIssuedPreflight(report), false);
});

test('preflight: wrong host, unowned config and tampered executable are all reported', async (t) => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fva-native-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await chmod(dir, 0o755);
  const { configPath, dirs } = await writeFixtureTree(dir);
  await writeFile(path.join(dirs.bin, 'lean'), 'substituted', { mode: 0o755 });
  const uid = process.getuid();
  const viaMac = await collectPreflight({ configPath, host: MAC, statfsImpl: async () => ({ bavail: 0, bsize: 0 }) });
  assert.ok(codes(viaMac).includes('wrong-host'));
  if (uid !== 0) assert.ok(codes(viaMac).includes('config-not-admin-owned'));
  const viaLinux = await collectPreflight({ configPath, host: { ...LINUX, uid }, adminUid: uid, statfsImpl: async () => ({ bavail: 10 ** 9, bsize: 4096 }) });
  assert.ok(viaLinux.problems.some((p) => p.code === 'executable-digest-mismatch' && p.field === 'lean'));
  const missing = await collectPreflight({ configPath: path.join(dir, 'absent.json'), host: LINUX });
  assert.ok(codes(missing).includes('config-missing'));
});

test('preflight: a directory that others can write above a trusted path is reported', async (t) => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fva-native-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await chmod(dir, 0o755);
  const uid = process.getuid();
  const open = path.join(dir, 'open');
  const inner = path.join(open, 'inner');
  await mkdir(inner, { recursive: true });
  await chmod(inner, 0o755);
  const { configPath } = await writeFixtureTree(inner);
  const run = () => collectPreflight({
    configPath, host: { ...LINUX, uid }, adminUid: uid, statfsImpl: async () => ({ bavail: 10 ** 9, bsize: 4096 }),
  });
  await chmod(open, 0o777);
  const found = new Set(codes(await run()));
  for (const c of ['config', 'executable', 'input-root', 'out-root']) assert.ok(found.has(`${c}-ancestor-writable`), c);
  // Sticky: others may add entries there but cannot replace ours.
  await chmod(open, 0o1777);
  assert.deepEqual([...new Set(codes(await run()))], ['plan-input-digest-mismatch']);

  await symlink(inner, path.join(dir, 'alias'));
  assert.ok((await checkAncestors(path.join(dir, 'alias', 'config.json'), [uid])).includes('ancestor-symlink'));
  if (uid !== 0) assert.ok((await checkAncestors(configPath, [])).includes('ancestor-not-admin-owned'));
  assert.ok((await checkAncestors(path.join(dir, 'absent', 'x'), [uid])).includes('ancestor-missing'));
});

test('execute: a hand-built ready report cannot authorize a run and nothing is spawned', async (t) => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fva-native-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let spawned = 0;
  const forged = { kind: 'fva.anneal.native-preflight/1', ready: true, executes: false, config: { ...baseConfig(), outRoot: dir }, problems: [] };
  const r = await executeRun({ preflight: forged, spawnImpl: () => { spawned += 1; } });
  assert.equal(r.exit, 2);
  assert.equal(r.record.status, 'refused');
  assert.equal(spawned, 0);
  assert.deepEqual(await readdir(dir), []);
});

test('cli: execute refuses on a non-admitted host before any process starts', async () => {
  let spawned = 0;
  const out = [];
  const stream = { write: (s) => { out.push(s); return true; } };
  const exit = await main(['--execute'], { stdout: stream, stderr: stream, host: MAC, spawnImpl: () => { spawned += 1; } });
  assert.equal(exit, 2);
  assert.equal(spawned, 0);
  const parsed = JSON.parse(out.join(''));
  assert.equal(parsed.status, 'refused');
  assert.ok(parsed.preflight.problems.some((p) => p.code === 'wrong-host'));
  assert.equal(parsed.preflight.config, undefined);
});

test('cli: argument parsing is strict', () => {
  assert.ok(parseArgs([]).error);
  assert.ok(parseArgs(['--preflight', '--execute']).error);
  assert.ok(parseArgs(['--execute', '--config', '/tmp/x.json']).error);
  assert.ok(parseArgs(['--execute', '--run-id', 'BAD ID']).error);
  assert.ok(parseArgs(['--preflight', '--run-id', 'run-00000001']).error);
  assert.ok(parseArgs(['--execute', '--', 'sh']).error);
  assert.ok(parseArgs(['--execute', '--run-id']).error);
  assert.deepEqual(parseArgs(['--execute', '--variant', '--run-id', 'run-00000001']).opts, { mode: 'execute', configPath: null, runId: 'run-00000001', variant: true });
});

test('stage command uses only the reviewed argv through the locked launcher', () => {
  const c = baseConfig();
  const cmd = buildStageCommand(c, 'verify', { inputDir: '/data/in', outDir: '/data/out' });
  assert.equal(cmd.ok, true);
  assert.equal(cmd.file, c.launcher.path);
  assert.deepEqual(cmd.args.slice(0, 8), ['--unshare-all', '--ro-bind', '/data/in', '/input', '--bind', '/data/out', '/out', '--']);
  assert.equal(cmd.args[8], c.executables['cargo-anneal'].path);
  assert.deepEqual(cmd.args.slice(9, 13), ['verify', '--request', '/input/request.json', '--artifacts']);
  const inspect = buildStageCommand(c, 'inspect', { inputDir: '/data/in', outDir: '/data/out' });
  for (const flag of ['--unknown-fields', '--require-exact-artifacts', '--require-untainted', '--require-containment']) assert.ok(inspect.args.includes(flag));
  assert.equal(buildStageCommand(c, 'audit', { inputDir: '/a', outDir: '/b' }).ok, false);
  assert.equal(buildStageCommand(c, 'sh', { inputDir: '/a', outDir: '/b' }).ok, false);
  assert.deepEqual(Object.keys(childEnvironment()).sort(), ['LANG', 'LC_ALL', 'PATH', 'TZ']);
});

function fakeSpawn(behavior) {
  const calls = [];
  const kills = [];
  let child;
  const spawnImpl = (file, args, opts) => {
    calls.push({ file, args, opts });
    child = new EventEmitter();
    child.pid = 4242;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    setImmediate(() => behavior(child));
    return child;
  };
  const killGroup = (pid, sig) => {
    kills.push([pid, sig]);
    if (!child.closed) { child.closed = true; setImmediate(() => child.emit('close', null, sig)); }
  };
  return { spawnImpl, killGroup, calls, kills };
}

test('runStage: normal exit reaps the group and uses no shell and a fresh group', async () => {
  const f = fakeSpawn((c) => { c.stdout.emit('data', Buffer.from('{}')); c.closed = true; c.emit('close', 0, null); });
  const r = await runStage({ file: '/x/launcher', args: ['a'], cwd: '/tmp', env: childEnvironment(), wallMs: 1000, ...f });
  assert.equal(r.exitCode, 0);
  assert.equal(r.stdout.toString(), '{}');
  assert.equal(terminalKind(r), null);
  assert.equal(f.calls[0].opts.shell, false);
  assert.equal(f.calls[0].opts.detached, true);
  assert.equal(f.calls[0].opts.env.HOME, undefined);
  assert.deepEqual(f.kills, [[4242, 'SIGKILL']]);
});

test('runStage: timeout, cancellation and output overflow kill the process group', async () => {
  const hang = fakeSpawn(() => {});
  const timed = await runStage({ file: '/x', args: [], cwd: '/tmp', env: {}, wallMs: 10, ...hang });
  assert.equal(timed.stopped, 'timed_out');
  assert.equal(terminalKind(timed), 'timed_out');
  assert.deepEqual(hang.kills[0], [4242, 'SIGKILL']);

  const ac = new AbortController();
  const cancel = fakeSpawn(() => ac.abort());
  const cancelled = await runStage({ file: '/x', args: [], cwd: '/tmp', env: {}, wallMs: 10_000, signal: ac.signal, ...cancel });
  assert.equal(terminalKind(cancelled), 'cancelled');
  assert.deepEqual(cancel.kills[0], [4242, 'SIGKILL']);

  const flood = fakeSpawn((c) => c.stdout.emit('data', Buffer.alloc(64)));
  const over = await runStage({ file: '/x', args: [], cwd: '/tmp', env: {}, wallMs: 10_000, maxOutputBytes: 16, ...flood });
  assert.equal(terminalKind(over), 'infrastructure_failed');

  const broken = await runStage({ file: '/x', args: [], cwd: '/tmp', env: {}, wallMs: 1000, spawnImpl: () => { throw Object.assign(new Error('x'), { code: 'ENOENT' }); }, killGroup: () => {} });
  assert.equal(terminalKind(broken), 'infrastructure_failed');
  const pre = new AbortController();
  pre.abort();
  let n = 0;
  const early = await runStage({ file: '/x', args: [], cwd: '/tmp', env: {}, wallMs: 1000, signal: pre.signal, spawnImpl: () => { n += 1; }, killGroup: () => {} });
  assert.equal(terminalKind(early), 'cancelled');
  assert.equal(n, 0);
});

test('runStage: a descendant that keeps the pipes open cannot hold a stopped run', { timeout: 5000 }, async () => {
  const destroyed = [];
  const f = fakeSpawn((c) => {
    c.stdout.destroy = () => destroyed.push('stdout');
    c.stderr.destroy = () => destroyed.push('stderr');
    c.stdout.emit('data', Buffer.from('partial'));
  });
  // The group is killed, but no close event follows: a process in its own session has stdout.
  const kills = [];
  const r = await runStage({
    file: '/x', args: [], cwd: '/tmp', env: {}, wallMs: 10, killGraceMs: 20, spawnImpl: f.spawnImpl, killGroup: (pid, sig) => kills.push([pid, sig]),
  });
  assert.equal(terminalKind(r), 'timed_out');
  assert.equal(r.stdout.toString(), 'partial');
  assert.deepEqual(kills, [[4242, 'SIGKILL']]);
  assert.deepEqual(destroyed, ['stdout', 'stderr']);
});

test('exit code is zero only for a completed base run', () => {
  const exit = (finding, variant = false, state = 'recorded') => exitFor({ state, variant, finding });
  assert.equal(exit('native-run-completed'), 0);
  for (const f of ['native-not-verified', 'incomplete-output', 'altered-snapshot', 'receipt-subject-mismatch', undefined]) assert.equal(exit(f), 1, f);
  assert.equal(exit('native-run-completed', false, 'timed_out'), 1);
  assert.equal(exit('variant-certified-zero', true), 1);
  assert.equal(exit('variant-inconclusive', true), 1);
  assert.equal(exit('native-run-completed', true), 1);
  assert.equal(exit('variant-rejected-needs-attribution', true), 3);
});

test('diagnose: a changed return never certifies zero and an altered snapshot dominates', () => {
  const ok = [{ stage: 'verify', exitCode: 0 }, { stage: 'inspect', exitCode: 0 }];
  const inputs = Object.entries(SCALAR_FIXTURE.inputs).map(([name, sha256]) => ({ name, sha256, root: '/input' }));
  const receipt = (status, change = () => {}) => {
    const decoded = {
      claim: { status, roots: ['zero'], expected: 'Expected.claim' },
      sources: [{ relative_path: 'lib.rs', sha256: SCALAR_FIXTURE.inputs['lib.rs'] }],
      auditSources: ['Spec', 'Proof'].map((module) => ({ module, sourceSha256: SCALAR_FIXTURE.inputs[`${module}.lean`] })),
    };
    change(decoded);
    return { decision: 'hold', decoded };
  };
  const verified = receipt('selected_unit_verified');
  const run = (o = {}) => diagnose({
    variant: false, stages: ok, receipt: verified, inputs, inputsUnchanged: true, executablesUnchanged: true, nativeInspectParsed: true, ...o,
  });
  const base = run();
  assert.equal(base.finding, 'native-run-completed');
  assert.deepEqual(base.notes, []);
  assert.equal(base.wording, 'inspection completed');
  assert.equal(base.promotable, false);
  assert.equal(run({ variant: true }).finding, 'variant-certified-zero');
  assert.equal(run({ variant: true, receipt: receipt('proof_failed') }).finding, 'variant-rejected-needs-attribution');
  assert.equal(run({ inputsUnchanged: false }).finding, 'altered-snapshot');
  assert.equal(run({ executablesUnchanged: false }).finding, 'altered-snapshot');
  assert.equal(run({ executablesUnchanged: undefined }).finding, 'altered-snapshot');
  assert.equal(run({ nativeInspectParsed: false }).finding, 'incomplete-output');
  assert.equal(run({ stages: [], receipt: null, nativeInspectParsed: false }).finding, 'incomplete-output');

  // A verified receipt about anything other than the hashed inputs is not this run's result.
  const other = [
    (d) => { d.claim.roots = ['other_fn']; },
    (d) => { d.claim.expected = 'Other.claim'; },
    (d) => { d.sources[0].sha256 = h('other source'); },
    (d) => { d.sources = []; },
    (d) => { d.auditSources[1].sourceSha256 = h('other proof'); },
    (d) => { d.auditSources.pop(); },
  ];
  for (const change of other) {
    const r = run({ receipt: receipt('selected_unit_verified', change) });
    assert.equal(r.finding, 'receipt-subject-mismatch', change.toString());
    assert.equal(r.wording, 'external claim not established');
  }
  assert.equal(run({ inputs: undefined }).finding, 'receipt-subject-mismatch');
});

test('fixture digests remain the reviewed scalar pins', () => {
  assert.deepEqual(INPUT_NAMES, Object.keys(SCALAR_FIXTURE.inputs));
});
