// Regression tests for private bundles with explicit missing-input state
// (FVA-059) and conservative legacy archive migration (FVA-060). Fixtures are
// synthetic and generated per run. Secret-like strings are assembled at run
// time from harmless parts so no fixture file contains one.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseLeanOutput } from '../src/compiler.mjs';
import { renderStandalone, validateProblem } from '../src/guard.mjs';
import { REQUIRED_FRESH_CHECKS, sha256Hex } from '../src/providers/lean.mjs';
import { canonicalJson, exportLeanBundle, inspectLeanBundle } from '../src/receipts/lean-bundle.mjs';
import { replayLeanBundle } from '../src/receipts/lean-replay.mjs';
import {
  MIGRATION_VERSION, PortableError, exportPrivateBundle, inspectMigration, inspectPrivateBundle, leanBundleInputFromMigration,
  migrateLegacyArchive, reassembleLeanBundle, replayPrivateBundle,
} from '../src/receipts/portable/index.mjs';

const HEARTBEATS = 1000;
const demo = Object.freeze({ id: 'demo_add_zero', statement: 'theorem demo_add_zero (n : Nat) : n + 0 = n', imports: ['Init'], opens: [] });
const demoSource = renderStandalone(validateProblem(demo), 'simp', HEARTBEATS);
const digestOf = text => sha256Hex(Buffer.from(text));

const temps = [];
async function tempDir(prefix) {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}
test.after(async () => { await Promise.all(temps.map(dir => rm(dir, { recursive: true, force: true }))); });

async function fixtureRoot() {
  const root = await tempDir('fva-portable-root-');
  await mkdir(path.join(root, 'FormalVerify', 'Models'), { recursive: true });
  await writeFile(path.join(root, 'lean-toolchain'), 'leanprover/lean4:v4.24.0\n');
  await writeFile(path.join(root, 'lakefile.toml'), 'name = "synthetic"\n');
  await writeFile(path.join(root, 'lake-manifest.json'), '{"packages":[]}\n');
  await writeFile(path.join(root, 'FormalVerify', 'Bridge.lean'), '-- synthetic bridge fixture\n');
  for (const name of ['Export', 'Checker']) await writeFile(path.join(root, 'FormalVerify', `${name}.lean`), '-- synthetic fixture\n');
  return root;
}

/** Stands in for the kernel replay. The real one is tested in kernel-replay.test.mjs. */
const fakeReplay = async () => ({ accepted: true, reason: null, detail: '', axioms: ['propext'], declarations: 1, artifacts: [] });

function fakeCompile() {
  const calls = [];
  const compile = async (projectRoot, file) => {
    calls.push(file);
    const source = await readFile(file, 'utf8');
    const theorem = /#fva_audit (\S+)\n$/.exec(source)[1];
    assert.ok(source.includes(`#fva_bind ${theorem}\naxiom ${theorem}`));
    const stdout = `${JSON.stringify({ severity: 'information', data: `FVA_BOUND:${theorem}` })}\n${JSON.stringify({ severity: 'information', fileName: file, pos: { line: 11, column: 0 },
      data: `FVA_AUDIT:${JSON.stringify({ version: 1, declaration: theorem, kind: 'theorem', kernel_checked: true, passed: true, axioms: ['propext'] })}` })}\n`;
    return { exitCode: 0, signal: null, timedOut: false, launchError: null, stdout, stderr: '', truncated: false, elapsedMs: 1, ...parseLeanOutput(stdout) };
  };
  compile.calls = calls;
  return compile;
}

const sortKeys = value => Array.isArray(value) ? value.map(sortKeys) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sortKeys(value[key])])) : value;
const canonicalFile = value => `${JSON.stringify(sortKeys(value))}\n`;

async function rewriteManifest(dir, edit) {
  const file = path.join(dir, 'manifest.json');
  const manifest = JSON.parse(await readFile(file, 'utf8'));
  edit(manifest);
  await rm(file, { force: true });
  await writeFile(file, canonicalFile(manifest));
}

async function leanBundle(root, overrides = {}) {
  return exportLeanBundle(path.join(await tempDir('fva-source-'), 'bundle'), { problem: demo, source: demoSource, heartbeats: HEARTBEATS, projectRoot: root, ...overrides });
}

const replayOptions = root => ({ replay: fakeReplay, trustedProblems: [demo], heartbeats: HEARTBEATS, projectRoot: root });

// FVA-059: private bundles.

test('a complete private bundle inspects cleanly and replays through the Lean path', async () => {
  const root = await fixtureRoot();
  const source = await leanBundle(root);
  const out = path.join(await tempDir('fva-private-'), 'private');
  const exported = await exportPrivateBundle(out, { bundleDir: source.bundleDir, trustedManifestSha256: source.manifestSha256 });
  assert.equal(exported.manifest.replay.enabled, true);
  assert.deepEqual(exported.manifest.missing, []);
  assert.equal(exported.manifest.derivedFrom.manifestSha256, source.manifestSha256);
  const inspected = await inspectPrivateBundle(out);
  assert.equal(inspected.ok, true, inspected.message);
  assert.equal(inspected.manifestSha256, exported.manifestSha256);
  const compile = fakeCompile();
  const receipt = await replayPrivateBundle({ privateDir: out, trustedManifestSha256: exported.manifestSha256, compile, ...replayOptions(root) });
  assert.equal(receipt.status, 'VERIFIED', JSON.stringify(receipt));
  assert.equal(receipt.manifestSha256, source.manifestSha256);
  assert.deepEqual(receipt.suppliedLocally, []);
  assert.equal(compile.calls.length, REQUIRED_FRESH_CHECKS);
});

test('a redacted critical input disables replay until the exact original bytes are supplied', async () => {
  const root = await fixtureRoot();
  const source = await leanBundle(root);
  const out = path.join(await tempDir('fva-private-'), 'private');
  const exported = await exportPrivateBundle(out, { bundleDir: source.bundleDir, trustedManifestSha256: source.manifestSha256,
    omit: [{ role: 'proof-source', reason: 'private' }] });
  assert.deepEqual(exported.manifest.replay, { enabled: false, blockedBy: ['proof-source'] });
  assert.deepEqual(exported.manifest.missing, [{ role: 'proof-source', reason: 'private', critical: true,
    sha256: source.manifest.subject.sourceSha256, bytes: Buffer.byteLength(demoSource) }]);
  assert.ok(!(await readdir(path.join(out, 'objects', 'sha256'))).includes(source.manifest.subject.sourceSha256));
  const inspected = await inspectPrivateBundle(out);
  assert.equal(inspected.ok, true, inspected.message);
  assert.deepEqual(inspected.replay.blockedBy, ['proof-source']);

  const compile = fakeCompile();
  const blocked = await replayPrivateBundle({ privateDir: out, trustedManifestSha256: exported.manifestSha256, compile, ...replayOptions(root) });
  assert.equal(blocked.status, 'REFUSED');
  assert.equal(blocked.reason, 'missing_private_input');
  assert.deepEqual(blocked.missing, [{ role: 'proof-source', reason: 'private' }]);
  assert.equal(compile.calls.length, 0);

  const wrong = await replayPrivateBundle({ privateDir: out, trustedManifestSha256: exported.manifestSha256, compile,
    supplied: { 'proof-source': Buffer.from(demoSource.replace('simp', 'omega')) }, ...replayOptions(root) });
  assert.equal(wrong.reason, 'supplied_input_mismatch');
  assert.equal(compile.calls.length, 0);

  const restored = await replayPrivateBundle({ privateDir: out, trustedManifestSha256: exported.manifestSha256, compile,
    supplied: { 'proof-source': Buffer.from(demoSource) }, ...replayOptions(root) });
  assert.equal(restored.status, 'VERIFIED', JSON.stringify(restored));
  assert.deepEqual(restored.suppliedLocally, ['proof-source']);
});

test('withheld digests appear nowhere in the bundle and supplied inputs still need a trusted digest', async () => {
  const root = await fixtureRoot();
  const source = await leanBundle(root);
  const out = path.join(await tempDir('fva-private-'), 'private');
  const exported = await exportPrivateBundle(out, { bundleDir: source.bundleDir, trustedManifestSha256: source.manifestSha256,
    omit: ['problem', 'proof-source', 'original-manifest'].map(role => ({ role, reason: 'withheld', publishDigest: false })) });
  for (const missing of exported.manifest.missing) assert.deepEqual([missing.sha256, missing.bytes], [null, null]);
  const shipped = [await readFile(path.join(out, 'manifest.json'), 'utf8')];
  for (const name of await readdir(path.join(out, 'objects', 'sha256')).catch(() => [])) shipped.push(await readFile(path.join(out, 'objects', 'sha256', name), 'utf8'));
  for (const secret of [demo.id, demo.statement, source.manifestSha256, source.manifest.subject.statementSha256, ...source.manifest.objects.map(entry => entry.sha256)])
    assert.ok(!shipped.join('').includes(secret), secret);
  assert.equal(exported.manifest.subject.theorem, null);
  assert.equal(exported.manifest.subject.statementSha256, null);
  const target = path.join(await tempDir('fva-reassemble-'), 'bundle');
  const supplied = { ...Object.fromEntries((await inspectLeanBundle(source.bundleDir)).objects), 'original-manifest': await readFile(path.join(source.bundleDir, 'manifest.json')) };
  const trusted = { trustedManifestSha256: exported.manifestSha256, trustedOriginalSha256: source.manifestSha256 };
  assert.equal((await reassembleLeanBundle(out, target, { trustedManifestSha256: exported.manifestSha256, supplied })).reason, 'unverifiable_supplied_input');
  const bad = await reassembleLeanBundle(out, target, { ...trusted, supplied: { ...supplied, problem: Buffer.from('{}\n') } });
  assert.equal(bad.reason, 'supplied_input_mismatch');
  const good = await reassembleLeanBundle(out, target, { ...trusted, supplied });
  assert.equal(good.status, 'REASSEMBLED');
  assert.equal(good.manifestSha256, source.manifestSha256);
  assert.equal((await replayLeanBundle({ bundleDir: good.bundleDir, trustedManifestSha256: good.manifestSha256, compile: fakeCompile(), ...replayOptions(root) })).status, 'VERIFIED');
});

test('private export refuses an omission that another shipped input would reveal', async () => {
  const root = await fixtureRoot();
  const source = await leanBundle(root);
  const attempt = async omit => exportPrivateBundle(path.join(await tempDir('fva-private-'), 'private'),
    { bundleDir: source.bundleDir, trustedManifestSha256: source.manifestSha256, omit });
  const omit = (role, publishDigest = true) => ({ role, reason: 'withheld', publishDigest });
  for (const leaky of [
    [omit('problem')], [omit('problem', false)], [omit('proof-source', false)],
    [omit('problem', false), omit('proof-source')], [omit('problem', false), omit('proof-source', false)],
    [omit('problem', false), omit('proof-source', false), omit('original-manifest')],
  ]) await assert.rejects(attempt(leaky), error => error.code === 'omission_leaks', JSON.stringify(leaky));
  for (const sound of [[omit('proof-source')], [omit('problem'), omit('proof-source')], [omit('proof-source', false), omit('original-manifest', false)]])
    assert.equal((await inspectPrivateBundle((await attempt(sound)).bundleDir)).ok, true, JSON.stringify(sound));
});

test('escaped home paths and newer token shapes refuse a Lean export', async () => {
  const root = await fixtureRoot();
  for (const note of ['C:\\Us' + 'ers\\someone\\project', '/ro' + 'ot/project', 'github_' + 'pat_' + 'A'.repeat(30), 'AS' + 'IA' + 'A'.repeat(16),
    'AI' + 'za' + 'a'.repeat(35), 'gl' + 'pat-' + 'a'.repeat(20), 'h' + 'f_' + 'a'.repeat(34), 'xa' + 'pp-1-' + 'A'.repeat(12)])
    await assert.rejects(leanBundle(root, { producerClaims: { note } }), error => error.code === 'secret_detected', note);
  await leanBundle(root, { producerClaims: { note: 'see example.com/root/file' } });
});

test('Lean bundle inspection never follows a linked directory', async () => {
  const root = await fixtureRoot();
  for (const linked of ['', 'objects', 'objects/sha256']) {
    const { bundleDir } = await leanBundle(root);
    const target = path.join(bundleDir, linked);
    const outside = path.join(await tempDir('fva-outside-'), 'moved');
    await rename(target, outside);
    await symlink(outside, target, 'dir');
    const inspected = await inspectLeanBundle(bundleDir);
    assert.equal(inspected.ok, false, linked || 'bundle root');
    assert.equal(inspected.reason, 'malformed');
  }
});

test('a migration analyzed by another reader version is metadata only', async () => {
  const legacy = await legacyArchive({ proof: renderStandalone(validateProblem(demo), 'omega', HEARTBEATS) });
  const out = path.join(await tempDir('fva-migrated-'), 'migration');
  await migrateLegacyArchive(legacy, out);
  await rewriteManifest(out, m => { m.reader.version = 2; m.subject.proofMatch = 'matches'; m.findings = []; m.replay = { ...m.replay, leanBundleEligible: true, blockedBy: [] }; });
  const inspected = await inspectMigration(out);
  assert.equal(inspected.admissible, false);
  assert.equal(inspected.reason, 'unknown_reader_version');
  assert.equal(leanBundleInputFromMigration(inspected).ok, false);
});

test('private export refuses secret-like content unless that input is omitted', async () => {
  const root = await fixtureRoot();
  const source = await leanBundle(root);
  // Build a Lean bundle whose producer claims carry a host path. Inspection does
  // not scan claims, so the private export must catch it.
  const hostPath = ['', 'Us' + 'ers', 'example-person', 'project'].join('/');
  const manifest = { ...source.manifest, producerClaims: { note: hostPath } };
  const dir = path.join(await tempDir('fva-raw-'), 'bundle');
  await mkdir(path.join(dir, 'objects', 'sha256'), { recursive: true });
  const inspected = await inspectLeanBundle(source.bundleDir);
  for (const bytes of inspected.objects.values()) await writeFile(path.join(dir, 'objects', 'sha256', sha256Hex(bytes)), bytes);
  const manifestBytes = Buffer.from(`${canonicalJson(manifest)}\n`);
  await writeFile(path.join(dir, 'manifest.json'), manifestBytes);
  const digest = sha256Hex(manifestBytes);
  const out = path.join(await tempDir('fva-private-'), 'private');
  await assert.rejects(exportPrivateBundle(out, { bundleDir: dir, trustedManifestSha256: digest }),
    error => error instanceof PortableError && error.code === 'secret_detected' && !error.message.includes('example-person'));
  await assert.rejects(stat(out), { code: 'ENOENT' });
  const withheld = await exportPrivateBundle(out, { bundleDir: dir, trustedManifestSha256: digest, omit: [{ role: 'original-manifest', reason: 'redacted' }] });
  assert.deepEqual(withheld.manifest.replay.blockedBy, ['original-manifest']);
  for (const name of await readdir(path.join(out, 'objects', 'sha256')))
    assert.ok(!(await readFile(path.join(out, 'objects', 'sha256', name), 'utf8')).includes('example-person'));
  await assert.rejects(exportPrivateBundle(path.join(await tempDir('fva-private-'), 'p'), { bundleDir: dir, trustedManifestSha256: digestOf('other') }),
    error => error.code === 'manifest_digest_mismatch');
});

test('tampered private bundles are refused by inspection', async () => {
  const root = await fixtureRoot();
  const source = await leanBundle(root);
  const make = async omit => {
    const out = path.join(await tempDir('fva-private-'), 'private');
    await exportPrivateBundle(out, { bundleDir: source.bundleDir, trustedManifestSha256: source.manifestSha256, omit });
    return out;
  };
  const claimEnabled = await make([{ role: 'proof-source', reason: 'private' }]);
  await rewriteManifest(claimEnabled, manifest => { manifest.replay = { enabled: true, blockedBy: [] }; });
  assert.equal((await inspectPrivateBundle(claimEnabled)).reason, 'replay_state_mismatch');

  const dropped = await make([{ role: 'proof-source', reason: 'private' }]);
  await rewriteManifest(dropped, manifest => { manifest.missing = []; manifest.replay = { enabled: true, blockedBy: [] }; });
  assert.equal((await inspectPrivateBundle(dropped)).reason, 'incomplete');

  const stray = await make([]);
  await writeFile(path.join(stray, 'objects', 'sha256', digestOf('stray')), 'stray');
  assert.equal((await inspectPrivateBundle(stray)).reason, 'unlisted_content');

  const swapped = await make([]);
  await rewriteManifest(swapped, manifest => {
    const problem = manifest.objects.find(entry => entry.role === 'problem');
    manifest.missing.push({ role: 'problem', reason: 'redacted', critical: true, sha256: problem.sha256, bytes: problem.bytes });
  });
  assert.equal((await inspectPrivateBundle(swapped)).reason, 'malformed');

  const nonCanonical = await make([]);
  const file = path.join(nonCanonical, 'manifest.json');
  const text = await readFile(file, 'utf8');
  await rm(file);
  await writeFile(file, JSON.stringify(JSON.parse(text), null, 2));
  assert.equal((await inspectPrivateBundle(nonCanonical)).reason, 'malformed');
});

// FVA-060: legacy archive migration.

/** A synthetic archive in the layout fva_verify writes. */
async function legacyArchive({ withDigests = true, proof = demoSource } = {}) {
  const dir = path.join(await tempDir('fva-legacy-'), `${demo.id}-abcdef012345`);
  await mkdir(path.join(dir, 'models'), { recursive: true });
  const statementHash = digestOf(demo.statement);
  const sourceHash = digestOf(demoSource);
  const receipt = {
    schemaVersion: 1, tool: 'fva_verify', toolVersion: 2, status: 'VERIFIED', id: demo.id, statement: demo.statement,
    ...(withDigests ? { statementHash, proofSourceSha256: sourceHash, programSourceSha256: null, statementLinkage: 'bound' } : {}),
    sourceHash, imports: demo.imports, opens: demo.opens, heartbeats: HEARTBEATS,
    checks: [{ kind: 'final', exitCode: 0, accepted: true, reason: null, audit: { axioms: ['propext'] }, permittedWarnings: [], errors: [] }],
    modelsUnchanged: true, models: [], role: 'property', trust: 'The kernel checked this proof about the models listed.',
    verifiedAt: '2026-01-02T03:04:05.000Z', evidenceId: 'ev_0123456789abcdef01234567',
  };
  await writeFile(path.join(dir, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
  await writeFile(path.join(dir, 'problem.json'), JSON.stringify({ id: demo.id, statement: demo.statement, imports: demo.imports, opens: demo.opens,
    ...(withDigests ? { statementSha256: statementHash } : {}) }, null, 2) + '\n');
  await writeFile(path.join(dir, `${demo.id}.lean`), proof);
  await writeFile(path.join(dir, 'notes.txt'), 'operator notes are listed, never read\n');
  const outside = path.join(await tempDir('fva-outside-'), 'outside.lean');
  await writeFile(outside, 'outside bytes must never be read\n');
  await symlink(outside, path.join(dir, 'models', 'Linked.lean'));
  return dir;
}

async function snapshotTree(dir) {
  const out = {};
  const walk = async (current, rel) => {
    for (const entry of (await readdir(current, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const full = path.join(current, entry.name);
      const key = path.join(rel, entry.name);
      const info = await stat(full).catch(() => null);
      if (entry.isDirectory()) { out[key] = 'dir'; await walk(full, key); }
      else if (entry.isSymbolicLink()) out[key] = 'link';
      else out[key] = { sha256: sha256Hex(await readFile(full)), mtimeMs: info.mtimeMs, mode: info.mode };
    }
  };
  await walk(dir, '');
  return out;
}

test('migration is side by side: originals are byte-identical and history is never admitted', async () => {
  const legacy = await legacyArchive();
  const before = await snapshotTree(legacy);
  const out = path.join(await tempDir('fva-migrated-'), 'migration');
  const { manifest, manifestSha256 } = await migrateLegacyArchive(legacy, out);
  assert.deepEqual(await snapshotTree(legacy), before, 'the legacy archive is unchanged');

  assert.equal(manifest.historical.claimedStatus, 'VERIFIED');
  assert.equal(manifest.historical.admitted, false);
  assert.equal(manifest.historical.verification, 'none');
  assert.equal(manifest.subject.statementLinkage, 'bound');
  assert.equal(manifest.subject.proofMatch, 'matches');
  assert.deepEqual(manifest.provenance, { builder: 'unknown', environment: 'unknown', closure: 'unavailable',
    ledger: { evidenceId: 'ev_0123456789abcdef01234567', status: 'claimed-unverified' } });
  assert.deepEqual(manifest.missingRoles, ['environment-pins']);
  assert.equal(manifest.guard.status, 'passes');
  assert.equal(manifest.replay.leanBundleEligible, true);
  assert.deepEqual(manifest.unrecognized, [{ name: 'models/Linked.lean', kind: 'link' }, { name: 'notes.txt', kind: 'file' }]);
  assert.deepEqual(manifest.objects.map(object => object.name), [`${demo.id}.lean`, 'problem.json', 'receipt.json']);
  assert.ok(!(await readdir(path.join(out, 'objects', 'sha256'))).includes(digestOf('outside bytes must never be read\n')));
  assert.equal(manifest.distributable, true);

  const inspected = await inspectMigration(out);
  assert.equal(inspected.ok, true, inspected.message);
  assert.equal(inspected.manifestSha256, manifestSha256);
  assert.equal(inspected.readerCurrent, true);
  assert.equal(inspected.files.get(`${demo.id}.lean`).bytes.toString('utf8'), demoSource, 'the old proof stays inspectable');
  await assert.rejects(migrateLegacyArchive(legacy, out), error => error.code === 'destination_exists');
});

test('missing provenance stays unknown for an archive written before statement digests', async () => {
  const legacy = await legacyArchive({ withDigests: false });
  const { manifest } = await migrateLegacyArchive(legacy, path.join(await tempDir('fva-migrated-'), 'migration'));
  assert.equal(manifest.subject.statementSha256, null);
  assert.equal(manifest.subject.statementLinkage, 'unknown');
  assert.equal(manifest.subject.proofMatch, 'matches', 'legacy sourceHash still names the proof file');
  assert.deepEqual(manifest.missingRoles, ['environment-pins', 'statement-digest']);
  assert.equal(manifest.historical.admitted, false);
});

test('an edited legacy proof is recorded as a mismatch and cannot be upgraded', async () => {
  const legacy = await legacyArchive({ proof: renderStandalone(validateProblem(demo), 'omega', HEARTBEATS) });
  const out = path.join(await tempDir('fva-migrated-'), 'migration');
  const { manifest } = await migrateLegacyArchive(legacy, out);
  assert.equal(manifest.subject.proofMatch, 'differs');
  assert.ok(manifest.findings.some(finding => finding.code === 'proof_digest_mismatch'));
  assert.deepEqual(manifest.replay.blockedBy, ['proof-digest']);
  assert.deepEqual(leanBundleInputFromMigration(await inspectMigration(out)), { ok: false, blockedBy: ['proof-digest'] });
});

test('tampered migrations are refused, including a minted admission', async () => {
  const legacy = await legacyArchive();
  const make = async () => {
    const out = path.join(await tempDir('fva-migrated-'), 'migration');
    await migrateLegacyArchive(legacy, out);
    return out;
  };
  const minted = await make();
  await rewriteManifest(minted, manifest => { manifest.historical.admitted = true; manifest.historical.verification = 'VERIFIED'; });
  assert.equal((await inspectMigration(minted)).reason, 'historical_admission');

  const relabeled = await make();
  await rewriteManifest(relabeled, manifest => { manifest.subject.statementLinkage = 'unknown'; manifest.subject.statementSha256 = null; });
  assert.equal((await inspectMigration(relabeled)).reason, 'analysis_mismatch');

  const edited = await make();
  const object = path.join(edited, 'objects', 'sha256', digestOf(demoSource));
  await rm(object);
  await writeFile(object, demoSource.replace('simp', 'decide'));
  assert.equal((await inspectMigration(edited)).reason, 'digest_mismatch');

  const future = await make();
  await rewriteManifest(future, manifest => { manifest.version = MIGRATION_VERSION + 1; });
  const metadata = await inspectMigration(future);
  assert.equal(metadata.ok, true);
  assert.equal(metadata.admissible, false);
  assert.equal(metadata.reason, 'unknown_version');
  assert.deepEqual(leanBundleInputFromMigration(metadata), { ok: false, blockedBy: ['inspection'] });
});

test('a migrated proof can be re-exported as a Lean bundle and earns credit only from a fresh replay', async () => {
  const root = await fixtureRoot();
  const legacy = await legacyArchive();
  const out = path.join(await tempDir('fva-migrated-'), 'migration');
  await migrateLegacyArchive(legacy, out);
  const inspected = await inspectMigration(out);
  const prepared = leanBundleInputFromMigration(inspected);
  assert.equal(prepared.ok, true);
  assert.equal(prepared.input.producerClaims.legacyClaimedStatus, 'VERIFIED');
  const bundle = await exportLeanBundle(path.join(await tempDir('fva-upgraded-'), 'bundle'), { ...prepared.input, projectRoot: root });
  const compile = fakeCompile();
  const receipt = await replayLeanBundle({ bundleDir: bundle.bundleDir, trustedManifestSha256: bundle.manifestSha256, compile, ...replayOptions(root) });
  assert.equal(receipt.status, 'VERIFIED', JSON.stringify(receipt));
  assert.equal(receipt.producerClaimsUsed, false);
  assert.equal(compile.calls.length, REQUIRED_FRESH_CHECKS);
});
