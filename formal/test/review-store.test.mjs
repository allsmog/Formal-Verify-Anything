import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile, chmod } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readBundle } from '../src/review/bundle.mjs';
import { snapshotDirectory, diffClosures, resolveTarget } from '../src/review/scope.mjs';
import { check, compare, exportBundle, inspect, replay, explain } from '../src/review/service.mjs';
import { canonicalize, sha256Hex } from '../src/review/canonical.mjs';

const EXAMPLES = fileURLToPath(new URL('../../examples/queue/', import.meta.url));
const now = new Date('2026-12-17T00:00:00Z');

async function workspace(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fva-review-store-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const name of ['base', 'edited', 'weakened', 'restored']) await cp(path.join(EXAMPLES, name), path.join(root, name), { recursive: true });
  return root;
}

async function baseBundle(t) {
  const root = await workspace(t);
  const result = await check({ target: 'base', contract: 'base', out: 'bundle', cwd: root, now });
  assert.equal(result.base.result, 'established');
  return { root, bundle: path.join(root, 'bundle') };
}

const rejects = (promise, code) => assert.rejects(promise, error => error.code === code, `expected ${code}`);

async function editManifest(bundle, mutate) {
  const file = path.join(bundle, 'manifest.json');
  const manifest = JSON.parse(await readFile(file, 'utf8'));
  mutate(manifest);
  await writeFile(file, canonicalize(manifest));
}

test('a check bundle round-trips through the strict reader', async (t) => {
  const { bundle } = await baseBundle(t);
  const read = await readBundle(bundle);
  assert.equal(read.supported, true);
  assert.equal(read.receipt.result, 'established');
  assert.equal(read.contract.post, '0 <= active <= 5');
  assert.equal(read.subject.programSourceSha256, null, 'an abstract model has no program digest');
  assert.deepEqual(read.replayMissing, []);
  const certificate = read.artifacts[0].value;
  assert.equal(certificate.states.length, 6);
  assert.equal(certificate.edgeCount, 10);
  const shown = await inspect({ bundle });
  assert.equal(shown.admitted, false);
  assert.equal(shown.view.freshness, 'unknown');
  assert.ok(shown.view.reasons.includes('UNVERIFIED_IMPORT'));
});

test('FVA-007: bad lengths, extra fields, missing digests and unlisted content are rejected', async (t) => {
  const cases = {
    BAD_LENGTH: (b) => editManifest(b, m => { m.objects[0].bytes += 1; }),
    UNKNOWN_FIELD: (b) => editManifest(b, m => { m.extra = true; }),
    MISSING_FIELD: (b) => editManifest(b, m => { delete m.roots.receipt; }),
    SCHEMA_VIOLATION: (b) => editManifest(b, m => { m.roots.receipt = m.roots.receipt.toUpperCase(); }),
    DUPLICATE_OBJECT: (b) => editManifest(b, m => { m.objects.push(m.objects[0]); }),
    MISSING_OBJECT: async (b) => {
      const read = await readBundle(b);
      await rm(path.join(b, 'objects', 'sha256', read.manifest.roots.receipt));
    },
    UNLISTED_CONTENT: (b) => writeFile(path.join(b, 'objects', 'sha256', 'f'.repeat(64)), 'x'),
    DIGEST_MISMATCH: async (b) => {
      const read = await readBundle(b);
      const file = path.join(b, 'objects', 'sha256', read.manifest.roots.contract);
      const bytes = await readFile(file);
      bytes[bytes.length - 3] ^= 1;
      await writeFile(file, bytes);
    },
    INVALID_JSON: async (b) => {
      const file = path.join(b, 'manifest.json');
      const text = await readFile(file, 'utf8');
      await writeFile(file, text.replace('{"missing"', '{"missing":[],"missing"'));
    },
  };
  for (const [code, mutate] of Object.entries(cases)) {
    const { bundle } = await baseBundle(t);
    await mutate(bundle);
    await rejects(readBundle(bundle), code);
    await rejects(inspect({ bundle }), code);
  }
});

test('reader refuses links, stray root entries and noncanonical objects', async (t) => {
  {
    const { bundle } = await baseBundle(t);
    await writeFile(path.join(bundle, 'run.sh'), 'echo never executed');
    await rejects(readBundle(bundle), 'UNLISTED_CONTENT');
  }
  {
    const { root, bundle } = await baseBundle(t);
    const read = await readBundle(bundle);
    const file = path.join(bundle, 'objects', 'sha256', read.manifest.roots.subject);
    const copy = path.join(root, 'subject-copy');
    await cp(file, copy);
    await rm(file);
    await symlink(copy, file);
    await rejects(readBundle(bundle), 'UNLISTED_CONTENT');
  }
  {
    const { root, bundle } = await baseBundle(t);
    const link = path.join(root, 'link');
    await symlink(bundle, link);
    await rejects(readBundle(link), 'INPUT_SYMLINK');
  }
  {
    const { bundle } = await baseBundle(t);
    const read = await readBundle(bundle);
    const sha = read.manifest.roots.contract;
    const pretty = Buffer.from(JSON.stringify(read.contract, null, 2));
    const newSha = sha256Hex(pretty);
    await writeFile(path.join(bundle, 'objects', 'sha256', newSha), pretty);
    await editManifest(bundle, m => {
      m.objects.push({ sha256: newSha, bytes: pretty.length, roles: ['proposed-contract'] });
      m.roots.proposedContract = newSha;
    });
    await rejects(readBundle(bundle), 'NONCANONICAL_OBJECT');
  }
  {
    const { bundle } = await baseBundle(t);
    await editManifest(bundle, m => { m.version = 'fva.review.bundle/99'; });
    const read = await readBundle(bundle);
    assert.equal(read.supported, false, 'unknown versions are metadata only');
    assert.equal((await inspect({ bundle })).admitted, false);
  }
});

test('a receipt cannot be re-pointed at a different request', async (t) => {
  const { root, bundle } = await baseBundle(t);
  const other = await check({ target: 'edited', contract: 'base', out: 'edited-bundle', cwd: root, now });
  assert.equal(other.base.result, 'refuted');
  const otherRead = await readBundle(path.join(root, 'edited-bundle'));
  await editManifest(bundle, m => { m.roots.request = otherRead.requestSha256; });
  await rejects(readBundle(bundle), 'MISSING_OBJECT');
});

test('FVA-005: a nested input edit stales the result and unknown inputs block reuse', async (t) => {
  const root = await workspace(t);
  await mkdir(path.join(root, 'base', 'lib', 'deep'), { recursive: true });
  await writeFile(path.join(root, 'base', 'lib', 'deep', 'helper.json'), '{"v":1}\n');
  await check({ target: 'base', contract: 'base', out: 'bundle', cwd: root, now });
  const current = await compare({ base: 'bundle', against: 'base', cwd: root, now });
  assert.equal(current.freshness, 'current');
  assert.equal(current.exitCode, 0);

  await writeFile(path.join(root, 'base', 'lib', 'deep', 'helper.json'), '{"v":2}\n');
  const nested = await compare({ base: 'bundle', against: 'base', cwd: root, now });
  assert.equal(nested.freshness, 'stale');
  assert.deepEqual(nested.closureChanges, [{ path: 'lib/deep/helper.json', change: 'modified', role: 'source' }]);
  assert.equal(nested.modelChanges.length, 0);
  assert.equal(nested.exitCode, 2);

  await writeFile(path.join(root, 'base', 'lib', 'deep', 'helper.json'), '{"v":1}\n');
  await symlink('/etc/hosts', path.join(root, 'base', 'lib', 'outside'));
  const unknown = await compare({ base: 'bundle', against: 'base', cwd: root, now });
  assert.equal(unknown.freshness, 'unknown');
  assert.ok(unknown.reasons.includes('UNKNOWN_INPUT'));
  const checked = await check({ target: 'base', contract: 'bundle', cwd: root, now });
  assert.ok(checked.base.gaps.some(gap => gap.includes('unresolved')), 'unresolved closure is a blocking gap');
  assert.equal(checked.base.view.decision, 'hold');
});

test('snapshot records exclusions, executable bits, deletions and renames conservatively', async (t) => {
  const root = await workspace(t);
  const dir = path.join(root, 'base');
  await mkdir(path.join(dir, '.git'));
  await writeFile(path.join(dir, '.git', 'HEAD'), 'ref');
  await writeFile(path.join(dir, '.env'), 'TOKEN=synthetic-not-a-secret');
  await writeFile(path.join(dir, 'tool.sh'), '#!/bin/sh\n');
  await chmod(path.join(dir, 'tool.sh'), 0o755);
  const first = await snapshotDirectory(dir);
  assert.deepEqual(first.closure.excluded, [{ path: '.env', reason: 'credential-like' }, { path: '.git', reason: 'vcs-internal' }]);
  assert.equal(first.closure.entries.find(entry => entry.path === 'tool.sh').executable, true);
  assert.ok(!first.files.has('.env'));
  await chmod(path.join(dir, 'tool.sh'), 0o644);
  await cp(path.join(dir, 'queue.invariant.json'), path.join(dir, 'renamed.json'));
  await rm(path.join(dir, 'queue.invariant.json'));
  const second = await snapshotDirectory(dir);
  assert.deepEqual(diffClosures(first.closure, second.closure).map(change => `${change.path}:${change.change}`),
    ['queue.invariant.json:removed', 'renamed.json:added', 'tool.sh:mode']);
  const raw = await readFile(path.join(dir, 'queue.model.json'));
  assert.equal(second.closure.entries.find(entry => entry.path === 'queue.model.json').sha256, sha256Hex(raw), 'raw bytes, no normalization');
});

test('target resolution rejects unsafe or malformed inputs', async (t) => {
  const root = await workspace(t);
  await writeFile(path.join(root, 'base', 'fva-review.json'), (await readFile(path.join(root, 'base', 'fva-review.json'), 'utf8')).replace('queue.model.json', '../edited/queue.model.json'));
  await rejects(resolveTarget('base', { cwd: root }), 'INVALID_PATH');
  await writeFile(path.join(root, 'edited', 'queue.model.json'), '{"version":"queue.model/1","initial":0,"capacity":5,"guard":"lt","guard":"le","finish":"decrement-positive"}');
  await rejects(resolveTarget('edited', { cwd: root }), 'INVALID_JSON');
  await writeFile(path.join(root, 'weakened', 'queue.model.json'), '{"version":"queue.model/1","initial":0,"capacity":5,"guard":"lt","finish":"decrement-positive","eval":"process.exit(1)"}');
  await rejects(resolveTarget('weakened', { cwd: root }), 'UNKNOWN_FIELD');
  await rm(path.join(root, 'restored', 'fva-review.json'));
  await rejects(resolveTarget('restored', { cwd: root }), 'PROJECT_MISSING');
  await rejects(resolveTarget('does-not-exist', { cwd: root }), 'INPUT_MISSING');
  const builtin = await resolveTarget('queue.base', { cwd: root });
  assert.equal(builtin.origin, 'fixture');
});

test('edited-file workflow: stale after edit, refuted on check, current again after restoring bytes', async (t) => {
  const root = await workspace(t);
  const first = await check({ target: 'base', contract: 'base', out: 'bundle', cwd: root, now });
  const modelFile = path.join(root, 'base', 'queue.model.json');
  const original = await readFile(modelFile);
  await writeFile(modelFile, original.toString('utf8').replace('"lt"', '"le"'));
  const stale = await compare({ base: 'bundle', against: 'base', cwd: root, now });
  assert.equal(stale.freshness, 'stale');
  assert.equal(stale.firstChange, 'guard changed from < to <=');
  const refuted = await check({ target: 'base', contract: 'bundle', cwd: root, now });
  assert.equal(refuted.base.result, 'refuted');
  assert.deepEqual(refuted.base.trace.states, [0, 1, 2, 3, 4, 5, 6]);
  assert.equal(refuted.historical.freshness, 'stale');
  assert.equal(refuted.exitCode, 1);
  await writeFile(modelFile, original);
  const again = await check({ target: 'base', contract: 'bundle', cwd: root, now });
  assert.equal(again.base.result, 'established');
  assert.equal(again.base.requestSha256, first.base.requestSha256);
  assert.notEqual(again.base.runId, first.base.runId);
  assert.equal(again.historical.freshness, 'current');
});

test('single-file targets check against an invariant file', async (t) => {
  const root = await workspace(t);
  const result = await check({ target: 'edited/queue.model.json', contract: 'base/queue.invariant.json', cwd: root, now });
  assert.equal(result.target.kind, 'file');
  assert.equal(result.base.result, 'refuted');
  assert.equal(result.base.explanation.why, 'the last admission now succeeds at active = 5');
});

test('replay creates a linked record; export refuses occupied destinations and suspected secrets', async (t) => {
  const { root, bundle } = await baseBundle(t);
  const plan = await replay({ bundle, profile: 'finite-local', cwd: root });
  assert.equal(plan.executed, false);
  assert.equal(plan.exitCode, 2);
  await rejects(replay({ bundle, profile: 'shell', cwd: root }), 'PROFILE_NOT_ALLOWED');
  const fresh = await replay({ bundle, profile: 'finite-local', execute: true, out: 'replayed', cwd: root, now });
  assert.equal(fresh.replay, 'same-engine');
  assert.equal(fresh.exitCode, 0);
  const linked = await readBundle(path.join(root, 'replayed'));
  assert.equal(linked.receipt.parentReceiptSha256, (await readBundle(bundle)).receiptSha256);
  assert.equal(linked.manifest.provenance.derivation, 'replay');

  const exported = await exportBundle({ bundle, out: 'exported', cwd: root });
  assert.equal(exported.uploaded, false);
  assert.equal((await readBundle(path.join(root, 'exported'))).receiptSha256, (await readBundle(bundle)).receiptSha256);
  await rejects(exportBundle({ bundle, out: 'exported', cwd: root }), 'DESTINATION_OCCUPIED');
  await rejects(check({ target: 'base', contract: 'base', out: 'exported', cwd: root, now }), 'DESTINATION_OCCUPIED');

  await writeFile(path.join(root, 'base', 'notes.txt'), 'synthetic -----BEGIN RSA PRIVATE KEY----- marker');
  await check({ target: 'base', contract: 'base', out: 'leaky', cwd: root, now });
  await rejects(exportBundle({ bundle: 'leaky', out: 'leaky-export', cwd: root }), 'SECRET_SUSPECTED');
  assert.deepEqual((await readdir(root)).includes('leaky-export'), false);
});

test('replay of a tampered verdict is disputed, retaining both records', async (t) => {
  const { root } = await baseBundle(t);
  await check({ target: 'edited', contract: 'base', out: 'edited-bundle', cwd: root, now });
  const dir = path.join(root, 'edited-bundle');
  const read = await readBundle(dir);
  const forged = { ...read.receipt, result: 'established', basis: 'exhaustion' };
  const bytes = Buffer.from(canonicalize(forged));
  const sha = sha256Hex(bytes);
  await writeFile(path.join(dir, 'objects', 'sha256', sha), bytes);
  await editManifest(dir, m => {
    m.objects = m.objects.filter(o => o.sha256 !== read.receiptSha256);
    m.objects.push({ sha256: sha, bytes: bytes.length, roles: ['receipt'] });
    m.roots.receipt = sha;
  });
  await rm(path.join(dir, 'objects', 'sha256', read.receiptSha256));
  const result = await replay({ bundle: dir, profile: 'finite-local', execute: true, cwd: root, now });
  assert.equal(result.replay, 'diverged');
  assert.equal(result.fresh.view.decision, 'disputed');
  assert.equal(result.exitCode, 3);
  assert.ok(result.fresh.view.evidence.includes(sha));
  const explained = await explain({ bundle: dir, cwd: root, now });
  assert.equal(explained.reported.result, 'established', 'inspect shows the reported claim without admitting it');
  assert.equal(explained.view.decision, 'hold');
});
