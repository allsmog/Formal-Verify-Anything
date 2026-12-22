// Regression tests for compiler-derived Rust closure capture (FVA-005, FVA-034).
// Unit tests use synthetic dep-info text over benign temporary files. Live tests
// compile only the bundled demo crate and are skipped when rustc is unavailable.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  parseDepInfo, buildClosureRecord, closureIdentity, recheckRustClosure, compareWithConservative,
  stageDemoCrate, applyDemoVariant, disposeStage, captureRustClosure, rustcIdentity, escapeDepEnv,
  buildEnvironment, RUST_CLOSURE_SCHEMA,
} from '../src/review/rust-closure.mjs';
import { snapshotDirectory } from '../src/review/scope.mjs';

const TOOLCHAIN = Object.freeze({ release: '0.0.0-test', verboseSha256: 'a'.repeat(64) });
const NO_PROFILE = Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== 'FVA_DEMO_PROFILE'));

async function tempCrate(files) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fva-rust-closure-test-'));
  for (const [file, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), text);
  }
  return root;
}

const DEP_INFO = [
  '/tmp/out/demo.d: src/lib.rs src/hidden.rs src/../data/table.txt',
  '',
  'src/lib.rs:',
  'src/hidden.rs:',
  'src/../data/table.txt:',
  '',
  '# env-dep:FVA_DEMO_PROFILE',
  '',
].join('\n');

const FILES = {
  'src/lib.rs': 'mod hidden;\n',
  'src/hidden.rs': 'pub(crate) const LIMIT: u32 = 10;\n',
  'data/table.txt': 'alpha\n',
  'README.md': 'docs\n',
};

test('parseDepInfo reads prerequisites, continuations, escaped spaces and env deps', () => {
  const parsed = parseDepInfo('out.d: a.rs \\\n  dir/with\\ space.rs a.rs\n\na.rs:\n# env-dep:B=x\\ny\n# env-dep:A\n# checksum:ignored\n');
  assert.deepEqual(parsed.inputs, ['a.rs', 'dir/with space.rs']);
  assert.deepEqual(parsed.env, { A: null, B: 'x\\ny' });
  assert.throws(() => parseDepInfo('no rule here\n'), { code: 'INVALID_DEP_INFO' });
  assert.throws(() => parseDepInfo('# env-dep:A=1\n# env-dep:A=2\n'), { code: 'INVALID_DEP_INFO' });
});

test('escapeDepEnv matches rustc escaping and buildEnvironment passes only allowlisted names', () => {
  assert.equal(escapeDepEnv('a\\b\nc\r'), 'a\\\\b\\nc\\r');
  const env = buildEnvironment({ PATH: '/bin', FVA_DEMO_PROFILE: 'x', SECRET_TOKEN: 'nope' });
  assert.deepEqual(env, { PATH: '/bin', FVA_DEMO_PROFILE: 'x' });
});

test('closure identity is canonical and independent of the host root', async () => {
  const a = await tempCrate(FILES);
  const b = await tempCrate(FILES);
  try {
    const ra = await buildClosureRecord(DEP_INFO, a, { toolchain: TOOLCHAIN });
    const rb = await buildClosureRecord(DEP_INFO.replace('src/lib.rs src/hidden.rs', 'src/hidden.rs src/lib.rs'), b, { toolchain: TOOLCHAIN });
    assert.equal(ra.schema, RUST_CLOSURE_SCHEMA);
    assert.equal(ra.status, 'complete');
    assert.deepEqual(ra.inputs.map(entry => entry.path), ['data/table.txt', 'src/hidden.rs', 'src/lib.rs']);
    assert.equal(ra.closureSha256, rb.closureSha256);
    assert.equal(ra.closureSha256, closureIdentity(ra));
    assert.ok(!JSON.stringify(ra).includes(a), 'record must not embed the host root');
    assert.ok(Object.isFrozen(ra.inputs));
  } finally { await rm(a, { recursive: true }); await rm(b, { recursive: true }); }
});

test('missing, outside and symlinked inputs mark the closure incomplete and block reuse', async () => {
  const root = await tempCrate({ 'src/lib.rs': 'x', 'real.rs': 'y' });
  try {
    await symlink(path.join(root, 'real.rs'), path.join(root, 'src/linked.rs'));
    const record = await buildClosureRecord('out.d: src/lib.rs src/gone.rs ../escape.rs /etc/hosts src/linked.rs\n', root, { toolchain: TOOLCHAIN });
    assert.equal(record.status, 'incomplete');
    assert.deepEqual(record.blockers.map(item => item.code).sort(), ['INPUT_MISSING', 'INPUT_OUTSIDE', 'INPUT_OUTSIDE', 'INPUT_SYMLINK']);
    assert.ok(!JSON.stringify(record).includes('/etc'), 'outside paths are reduced to base names');
    const recheck = await recheckRustClosure(record, root, { toolchain: TOOLCHAIN, env: {} });
    assert.equal(recheck.decision, 'blocked');
    const tree = { entries: [] };
    const compared = compareWithConservative({ base: tree, head: tree, record, recheck });
    assert.equal(compared.decision, 'blocked');
    assert.equal(compared.optimizationEnabled, false);
  } finally { await rm(root, { recursive: true }); }
});

test('an unreported crate root or unknown toolchain blocks reuse', async () => {
  const root = await tempCrate(FILES);
  try {
    const noRoot = await buildClosureRecord('out.d: src/hidden.rs\n', root, { toolchain: TOOLCHAIN });
    assert.deepEqual(noRoot.blockers.map(item => item.code), ['CRATE_ROOT_UNREPORTED']);
    const noTool = await buildClosureRecord(DEP_INFO, root, {});
    assert.deepEqual(noTool.blockers.map(item => item.code), ['TOOLCHAIN_UNKNOWN']);
  } finally { await rm(root, { recursive: true }); }
});

test('recheck: hidden edit and missing input stale, env and toolchain changes stale, tampering blocks', async () => {
  const root = await tempCrate(FILES);
  try {
    const record = await buildClosureRecord(DEP_INFO, root, { toolchain: TOOLCHAIN });
    assert.equal((await recheckRustClosure(record, root, { toolchain: TOOLCHAIN, env: {} })).decision, 'reuse');
    await writeFile(path.join(root, 'README.md'), 'docs edited\n');
    assert.equal((await recheckRustClosure(record, root, { toolchain: TOOLCHAIN, env: {} })).decision, 'reuse');
    const envChange = await recheckRustClosure(record, root, { toolchain: TOOLCHAIN, env: { FVA_DEMO_PROFILE: 'secret-value' } });
    assert.deepEqual(envChange, { decision: 'stale', reasons: [{ code: 'ENV_CHANGED', path: 'FVA_DEMO_PROFILE' }] });
    assert.ok(!JSON.stringify(envChange).includes('secret-value'));
    const tool = await recheckRustClosure(record, root, { toolchain: { ...TOOLCHAIN, verboseSha256: 'b'.repeat(64) }, env: {} });
    assert.deepEqual(tool.reasons, [{ code: 'TOOLCHAIN_CHANGED', path: '' }]);
    await writeFile(path.join(root, 'src/hidden.rs'), 'pub(crate) const LIMIT: u32 = 11;\n');
    await rm(path.join(root, 'data/table.txt'));
    const stale = await recheckRustClosure(record, root, { toolchain: TOOLCHAIN, env: {} });
    assert.equal(stale.decision, 'stale');
    assert.deepEqual(stale.reasons, [{ code: 'INPUT_CHANGED', path: 'src/hidden.rs' }, { code: 'INPUT_MISSING', path: 'data/table.txt' }]);
    const tampered = { ...record, inputs: record.inputs.slice(1) };
    assert.equal((await recheckRustClosure(tampered, root, { toolchain: TOOLCHAIN, env: {} })).decision, 'blocked');
  } finally { await rm(root, { recursive: true }); }
});

test('conservative comparison: docs-only reuses, closure and build-control edits stale, missed dependency disables optimization', async () => {
  const root = await tempCrate(FILES);
  try {
    const record = await buildClosureRecord(DEP_INFO, root, { toolchain: TOOLCHAIN });
    const entry = (p, sha) => ({ path: p, sha256: sha, executable: false, role: 'source' });
    const byPath = Object.fromEntries(record.inputs.map(item => [item.path, item.sha256]));
    const base = { entries: [...Object.entries(byPath).map(([p, s]) => entry(p, s)), entry('README.md', '1'.repeat(64))] };
    const ok = { decision: 'reuse', reasons: [] };
    const docs = { entries: base.entries.map(item => item.path === 'README.md' ? entry('README.md', '2'.repeat(64)) : item) };
    const reused = compareWithConservative({ base, head: docs, record, recheck: ok, shadow: record });
    assert.equal(reused.conservative, 'stale');
    assert.equal(reused.decision, 'reuse');

    const hidden = { entries: base.entries.map(item => item.path === 'src/hidden.rs' ? entry('src/hidden.rs', '3'.repeat(64)) : item) };
    const stale = compareWithConservative({ base, head: hidden, record, recheck: { decision: 'stale', reasons: [{ code: 'INPUT_CHANGED', path: 'src/hidden.rs' }] } });
    assert.equal(stale.decision, 'stale');
    assert.ok(stale.reasons.some(item => item.code === 'CLOSURE_INPUT_CHANGED' && item.path === 'src/hidden.rs'));

    const cargo = { entries: [...docs.entries, entry('Cargo.toml', '4'.repeat(64))] };
    assert.equal(compareWithConservative({ base, head: cargo, record, recheck: ok }).decision, 'stale');

    const missed = { ...record, inputs: [...record.inputs, { path: 'src/extra.rs', sha256: '5'.repeat(64), bytes: 1 }] };
    const disabled = compareWithConservative({ base, head: docs, record, recheck: ok, shadow: missed });
    assert.equal(disabled.optimizationEnabled, false);
    assert.equal(disabled.decision, 'stale');
    assert.ok(disabled.reasons.some(item => item.code === 'MISSED_DEPENDENCY'));

    const foreign = { ...record, inputs: record.inputs.map((input, i) => i ? input : { ...input, sha256: '6'.repeat(64) }) };
    foreign.closureSha256 = closureIdentity(foreign);
    const otherTree = compareWithConservative({ base, head: docs, record: foreign, recheck: ok, shadow: foreign });
    assert.equal(otherTree.decision, 'stale', 'a record of another tree cannot be reused');
    assert.ok(otherTree.reasons.some(item => item.code === 'CLOSURE_INPUT_CHANGED'));
    const noShadow = compareWithConservative({ base, head: docs, record, recheck: ok });
    assert.equal(noShadow.decision, 'stale', 'without a recapture the conservative decision stands');
    assert.ok(noShadow.reasons.some(item => item.code === 'SHADOW_MISSING'));

    const noRecheck = compareWithConservative({ base, head: docs, record });
    assert.equal(noRecheck.decision, 'stale');
    assert.equal(compareWithConservative({ base, head: base, record: null }).mode, 'conservative-only');
  } finally { await rm(root, { recursive: true }); }
});

test('only the bundled demo crate can be compiled', async () => {
  await assert.rejects(captureRustClosure({ root: os.tmpdir() }), { code: 'UNTRUSTED_SOURCE' });
  const stage = await stageDemoCrate();
  try {
    await writeFile(path.join(stage.root, 'src/lib.rs'), 'pub fn other() {}\n');
    await assert.rejects(captureRustClosure(stage, { env: NO_PROFILE }), { code: 'UNTRUSTED_SOURCE' });
    await assert.rejects(applyDemoVariant(stage, 'not-a-variant'), { code: 'UNKNOWN_VARIANT' });
  } finally { await disposeStage(stage); }
});

const rustcAvailable = await rustcIdentity({ env: NO_PROFILE }).then(() => true, () => false);
const live = { skip: rustcAvailable ? false : 'rustc is not installed' };

async function liveCompare(mutate, { env = NO_PROFILE } = {}) {
  const baseline = await stageDemoCrate();
  const edited = await stageDemoCrate();
  try {
    const record = await captureRustClosure(baseline, { env: NO_PROFILE });
    const base = (await snapshotDirectory(baseline.root)).closure;
    await mutate(edited);
    const head = (await snapshotDirectory(edited.root)).closure;
    const recheck = await recheckRustClosure(record, edited.root, { env });
    const shadow = await captureRustClosure(edited, { env }).catch(() => undefined);
    return { record, recheck, result: compareWithConservative({ base, head, record, recheck, shadow }) };
  } finally { await disposeStage(baseline); await disposeStage(edited); }
}

test('live rustc: dep-info closure covers the hidden module, included data and env dependency', live, async () => {
  const { record, result } = await liveCompare(async () => {});
  assert.equal(record.status, 'complete');
  assert.deepEqual(record.inputs.map(entry => entry.path), ['data/table.txt', 'src/hidden.rs', 'src/lib.rs']);
  assert.deepEqual(record.env, { FVA_DEMO_PROFILE: null });
  assert.equal(result.decision, 'reuse');
  const again = await liveCompare(async () => {});
  assert.equal(again.record.closureSha256, record.closureSha256, 'identity is stable across staging roots');
});

test('live rustc: a docs-only edit reuses while the conservative tree is stale', live, async () => {
  const { result } = await liveCompare(stage => applyDemoVariant(stage, 'docs-only'));
  assert.equal(result.conservative, 'stale');
  assert.equal(result.optimizationEnabled, true);
  assert.equal(result.decision, 'reuse');
});

for (const variant of ['hidden-definition', 'hidden-doc-comment', 'data-table']) {
  test(`live rustc: ${variant} edit stales the result`, live, async () => {
    const { result } = await liveCompare(stage => applyDemoVariant(stage, variant));
    assert.equal(result.decision, 'stale');
    assert.ok(result.reasons.some(item => item.code === 'INPUT_CHANGED'));
  });
}

test('live rustc: a missing input and an environment change stale the result', live, async () => {
  const missing = await liveCompare(stage => rm(path.join(stage.root, 'data/table.txt')));
  assert.equal(missing.result.decision, 'stale');
  assert.ok(missing.recheck.reasons.some(item => item.code === 'INPUT_MISSING'));
  const env = await liveCompare(async () => {}, { env: { ...NO_PROFILE, FVA_DEMO_PROFILE: 'demo' } });
  assert.equal(env.result.decision, 'stale');
  assert.deepEqual(env.recheck.reasons, [{ code: 'ENV_CHANGED', path: 'FVA_DEMO_PROFILE' }]);
});
