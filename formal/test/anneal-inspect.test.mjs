import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assessReceiptBytes, inspectAnneal } from '../src/providers/anneal/read.mjs';
import { auditRetained, INVENTORY_KIND, isRetainedConsistent } from '../src/providers/anneal/inspect.mjs';
import { LIMITS, parseStrictJson } from '../src/providers/anneal/json.mjs';
import { ANNEAL_PINS } from '../src/providers/anneal/schema.mjs';

const fixturePath = fileURLToPath(new URL('./fixtures/anneal/receipt.json', import.meta.url));
const fixtureBytes = await readFile(fixturePath);
const fixture = () => JSON.parse(fixtureBytes.toString('utf8'));
const sha = (b) => createHash('sha256').update(b).digest('hex');
const codes = (a) => a.findings.map((f) => f.code);

async function tmp(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fva-anneal-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
async function inspectText(t, text) {
  const p = path.join(await tmp(t), 'receipt.json');
  await writeFile(p, text);
  return inspectAnneal(p);
}
const inspectObject = (t, obj) => inspectText(t, JSON.stringify(obj, null, 2));

const ARTIFACTS = {
  request: '{"synthetic":"normalized request"}\n',
  capture: '{"schema_version":5,"program":{"mir_profile_version":1}}\n',
  source: 'pub fn zero() -> u64 { 0 }\n',
  modules: [
    ['Trusted.MirSemantics', 'model', '-- synthetic model\n'],
    ['Captured', 'capture', '-- synthetic capture\n'],
    ['Spec', 'specification', '-- synthetic spec\n'],
    ['Proof', 'proof', '-- synthetic proof\n'],
    ['Expected', 'expected', '-- synthetic expected\n'],
  ],
};

// Best case synthetic receipt derived from the upstream fixture shape.
function cleanReceipt(art = ARTIFACTS) {
  const r = fixture();
  r.request_sha256 = sha(art.request);
  r.capture_sha256 = sha(art.capture);
  r.capture_binary_sha256 = sha('synthetic capture binary');
  r.model_manifest_sha256 = sha('synthetic model manifest');
  r.specification_manifest_sha256 = sha('synthetic spec manifest');
  r.spec_closure_sha256 = sha('synthetic closure');
  r.candidate_features = ['capture_alpha', 'mir_ast', 'mir_semantics'];
  r.correspondence_provenance = { applicable: true, reason: 'synthetic' };
  r.scope = { kind: 'selected_unit', roots: ['zero'] };
  r.selected = [{ def_id: 1, path: 'zero', body_index: 0 }];
  r.census = [{ def_id: 1, path: 'zero', kind: 'fn', has_body: true, selected: true, required: true }];
  r.sources = [{ relative_path: 'src/lib.rs', sha256: sha(art.source) }];
  r.configuration.crate_root = 'src/lib.rs';
  r.configuration.crate_name = 'scalar';
  r.configuration.declared_source_files = ['src/lib.rs'];
  r.assumptions = [];
  r.toolchain_identity.sha256_recorded = [];
  r.audit.mirProfileVersion = 1;
  r.audit.toolchain = ANNEAL_PINS.research.leanToolchain;
  r.audit.specificationEnvelope.gaps = [];
  r.audit.specificationEnvelope.entries = [{
    identity: 'rust-path-v1::zero', is_unsafe: false, terminates: true, no_unwind: true, no_abort: true, require_inhabited: true,
  }];
  r.audit.sources = art.modules.map(([module, role, bytes]) => ({ module, role, sourceSha256: sha(bytes) }));
  r.audit.bindings = {
    requestSha256: r.request_sha256,
    captureSha256: r.capture_sha256,
    modelManifestSha256: r.model_manifest_sha256,
    specificationManifestSha256: r.specification_manifest_sha256,
  };
  return r;
}

const RECEIPT_ONLY_BLOCKERS = [
  'correspondence-unaudited', 'host-identity-absent', 'not-replayed', 'producer-pin-unknown', 'retained-bytes-unverified',
];

test('upstream v3 fixture is decoded, preserved by digest and held without any approval path', async () => {
  const a = await inspectAnneal(fixturePath);
  assert.equal(a.decision, 'hold');
  assert.equal(a.admissible, false);
  assert.equal(a.approvalPath, null);
  assert.equal(a.input.sha256, sha(fixtureBytes));
  assert.equal(a.input.bytes, fixtureBytes.length);
  assert.equal(a.input.authority, 'untrusted');
  assert.deepEqual(a.native, fixture());
  assert.deepEqual(JSON.parse(JSON.stringify(a)), a);
  assert.equal(a.dialect.known, true);
  assert.deepEqual(a.unknownFields, []);
  for (const code of [
    'host-identity-absent', 'producer-pin-unknown', 'not-replayed', 'retained-bytes-unverified', 'placeholder-digest',
    'unreviewed-feature', 'mir-profile-unsupported', 'correspondence-unbridged', 'envelope-gap',
  ]) assert.ok(a.blockers.includes(code), `expected blocker ${code}`);
  for (const code of ['binding-mismatch', 'scope-mismatch', 'census-mismatch', 'source-set-mismatch', 'unapproved-axiom', 'malformed-field']) {
    assert.ok(!codes(a).includes(code), `unexpected ${code}`);
  }
  const placeholders = a.findings.filter((f) => f.code === 'placeholder-digest').map((f) => f.path);
  assert.ok(placeholders.includes('/request_sha256'));
  assert.ok(placeholders.includes('/capture_binary_sha256'));
  assert.ok(!placeholders.includes('/capture_sha256'));
  assert.deepEqual(a.findings.filter((f) => f.code === 'unreviewed-feature').map((f) => f.path),
    ['/candidate_features/0', '/candidate_features/3', '/candidate_features/4']);
  assert.equal(a.decoded.claim.authority, 'external');
  assert.equal(a.decoded.claim.status, 'selected_unit_verified');
  assert.equal(a.decoded.claim.wording, 'external claim');
  assert.equal(a.decoded.scalarPilot.eligible, false);
  assert.ok(a.decoded.scalarPilot.reasons.includes('root is not zero'));
  assert.equal(a.replay.performed, false);
  assert.equal(a.linuxVerification.status, 'unqualified');
  assert.match(a.presentation.headline, /external claim, not verified by FVA/);
  assert.equal(a.presentation.referenceCorrespondence.status, 'unbridged');
  assert.equal(a.presentation.referenceCorrespondence.inheritsFromCapture, false);
  assert.ok(a.presentation.notImplied.includes('the deployed or linked binary'));
  assert.deepEqual(await inspectAnneal(fixturePath), a, 'inspection is deterministic');
});

test('best case synthetic receipt still holds: inspection alone never passes', async (t) => {
  const a = await inspectObject(t, cleanReceipt());
  assert.equal(a.decision, 'hold');
  assert.equal(a.admissible, false);
  assert.deepEqual([...a.blockers].sort(), RECEIPT_ONLY_BLOCKERS);
  assert.deepEqual(a.decoded.scalarPilot, { eligible: false, reasons: ['inspection never qualifies a pilot run'] });
  assert.equal(a.presentation.referenceCorrespondence.status, 'claimed, separate audit required');
});

test('unknown fields are denied at every known level', async (t) => {
  const r = fixture();
  r.future_field = true;
  r.audit.newThing = 1;
  r.scope.extra = 'x';
  const a = await inspectObject(t, r);
  assert.equal(a.decision, 'hold');
  assert.deepEqual([...a.unknownFields].sort(), ['/audit/newThing', '/future_field', '/scope/extra']);
  assert.equal(a.findings.filter((f) => f.code === 'unknown-field').length, 3);
});

test('duplicate keys, malformed fields and missing required fields reject', async (t) => {
  const dup = fixtureBytes.toString('utf8').replace('"status": "selected_unit_verified",',
    '"status": "selected_unit_verified",\n  "status": "proof_failed",');
  const a = await inspectText(t, dup);
  assert.equal(a.decision, 'reject');
  assert.ok(codes(a).includes('malformed-json'));
  assert.match(a.findings[0].message, /duplicate key/);

  const bad = fixture();
  bad.status = 5;
  const b = await inspectObject(t, bad);
  assert.equal(b.decision, 'reject');
  assert.deepEqual(b.findings.filter((f) => f.code === 'malformed-field').map((f) => f.path), ['/status']);
  assert.equal(b.decoded, null);

  const missing = fixture();
  delete missing.audit;
  const c = await inspectObject(t, missing);
  assert.equal(c.decision, 'reject');
  assert.ok(c.findings.some((f) => f.code === 'missing-required-field' && f.path === '/audit'));
});

test('unknown dialect is metadata only', async (t) => {
  for (const version of [4, '3', null]) {
    const r = fixture();
    r.schema_version = version;
    const a = await inspectObject(t, r);
    assert.equal(a.decision, 'hold');
    assert.equal(a.dialect.known, false);
    assert.equal(a.decoded, null);
    assert.ok(codes(a).includes('unknown-dialect'));
    assert.equal(a.presentation.headline, 'metadata only: unknown dialect');
  }
});

test('taint, binding drift, axioms and placeholders each block', async (t) => {
  const r = cleanReceipt();
  r.taint_reasons = ['synthetic taint'];
  r.audit.bindings.captureSha256 = sha('different capture');
  r.audit.axioms.push('sorryAx');
  r.audit.sorryDeclarations = ['Proof.helper'];
  r.audit.kernelsSkipped = ['nanoda'];
  r.audit.specificationEnvelope.stubs = ['stubbed'];
  r.deferred = ['obligation'];
  const a = await inspectObject(t, r);
  for (const code of ['tainted', 'binding-mismatch', 'unapproved-axiom', 'sorry', 'kernel-skipped', 'stub', 'deferred-obligation']) {
    assert.ok(a.blockers.includes(code), code);
  }
  assert.equal(a.admissible, false);
});

test('each unreviewed or missing producer fact adds its own blocker', () => {
  const read = (mutate) => {
    const r = cleanReceipt();
    mutate(r);
    const a = assessReceiptBytes(Buffer.from(JSON.stringify(r)));
    assert.equal(a.decision, 'hold');
    return a.blockers.filter((c) => !RECEIPT_ONLY_BLOCKERS.includes(c));
  };
  assert.deepEqual(read(() => {}), []);
  const entry = (o) => (r) => Object.assign(r.audit.specificationEnvelope.entries[0], o);
  const cases = [
    [(r) => { r.audit.specificationEnvelope.refutations = ['zero is undefined behavior']; }, 'refutation'],
    [(r) => { r.audit.specificationEnvelope.entries = []; }, 'envelope-entry-gap'],
    [entry({ terminates: false }), 'envelope-entry-gap'],
    [entry({ no_unwind: false }), 'envelope-entry-gap'],
    [entry({ no_abort: false }), 'envelope-entry-gap'],
    [entry({ no_abort: undefined }), 'envelope-entry-gap'],
    [entry({ is_unsafe: true }), 'envelope-entry-gap'],
    [(r) => { r.audit.kernelsPassed = ['lean4', 'my-kernel']; }, 'unreviewed-kernel'],
    [(r) => { r.audit.toolchain = 'leanprover/lean4:v4.24.0'; }, 'toolchain-mismatch'],
    [(r) => { delete r.audit.toolchain; }, 'toolchain-mismatch'],
    [(r) => { r.audit.replayedDeclarations = 0; }, 'no-replayed-declarations'],
    [(r) => { delete r.audit.replayedDeclarations; }, 'no-replayed-declarations'],
    [(r) => { r.audit.theorem = 'Proof.helper'; }, 'theorem-linkage'],
    [(r) => { delete r.toolchain_identity; }, 'toolchain-identity-absent'],
    [(r) => { r.configuration.allow_foreign_exports = true; }, 'foreign-exports-allowed'],
  ];
  for (const [mutate, code] of cases) assert.deepEqual(read(mutate), [code], code);
});

test('scope, census and source path inconsistencies block', async (t) => {
  const r = cleanReceipt();
  r.scope.roots = ['zero', 'one'];
  r.census.push({ def_id: 2, path: 'two', kind: 'fn', has_body: true, selected: true, required: true });
  r.sources.push({ relative_path: '../escape.rs', sha256: sha('x') });
  const a = await inspectObject(t, r);
  for (const code of ['scope-mismatch', 'census-mismatch', 'unsafe-path', 'source-set-mismatch']) assert.ok(a.blockers.includes(code), code);
});

test('hostile text is neutralized for display but preserved natively', async (t) => {
  const hostile = '\u001b[32mPASS\u001b[0m <script>x</script> \u202e';
  const r = fixture();
  r.status = hostile;
  r['future_\u001b'] = 1;
  const a = await inspectObject(t, r);
  assert.equal(a.native.status, hostile);
  const shown = a.presentation.externalClaim.status;
  assert.ok(!shown.includes('\u001b') && !shown.includes('<') && !shown.includes('\u202e'));
  assert.ok(a.blockers.includes('status-not-verified'));
  assert.ok(a.findings.every((f) => !f.path.includes('\u001b') && !f.message.includes('\u001b')));
});

test('file level refusals reject without throwing', async (t) => {
  const dir = await tmp(t);
  const missing = await inspectAnneal(path.join(dir, 'absent.json'));
  assert.equal(missing.decision, 'reject');
  assert.deepEqual(missing.blockers, ['missing-file']);

  const asDir = await inspectAnneal(dir);
  assert.deepEqual(asDir.blockers, ['not-regular-file']);

  const link = path.join(dir, 'link.json');
  await symlink(fixturePath, link);
  assert.deepEqual((await inspectAnneal(link)).blockers, ['symlink-refused']);

  const big = path.join(dir, 'big.json');
  await writeFile(big, Buffer.alloc(LIMITS.receiptBytes + 1, 0x20));
  assert.deepEqual((await inspectAnneal(big)).blockers, ['oversize']);

  const utf = path.join(dir, 'utf.json');
  await writeFile(utf, Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]));
  assert.deepEqual((await inspectAnneal(utf)).blockers, ['malformed-json']);

  const bom = assessReceiptBytes(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), fixtureBytes]));
  assert.equal(bom.decision, 'reject');

  const deep = assessReceiptBytes(Buffer.from(`${'['.repeat(65)}${']'.repeat(65)}`));
  assert.equal(deep.decision, 'reject');
  assert.equal(assessReceiptBytes(Buffer.from('[1,2]')).decision, 'reject');

  await assert.rejects(() => inspectAnneal(''), TypeError);
  await assert.rejects(() => inspectAnneal(42), TypeError);
});

test('strict JSON parser edge cases', () => {
  const p = parseStrictJson('{"__proto__":{"polluted":true}}');
  assert.equal(Object.getPrototypeOf(p), Object.prototype);
  assert.ok(Object.hasOwn(p, '__proto__'));
  assert.equal({}.polluted, undefined);
  assert.deepEqual(parseStrictJson(`${'['.repeat(64)}${']'.repeat(64)}`).length, 1);
  for (const bad of ['{"a":1,}', '[1,]', '01', '{"a":1}x', '"\u0001"', '{"a":1,"a":2}', '-', '1e999', "{'a':1}", '"\\x"']) {
    assert.throws(() => parseStrictJson(bad), { name: 'StrictJsonError' }, bad);
  }
  assert.deepEqual(parseStrictJson(' {"a":[true,false,null,-0.5e2,"\\u00e9\\n"]} '), { a: [true, false, null, -50, '\u00e9\n'] });
});

async function writeTree(t, art = ARTIFACTS) {
  const dir = await tmp(t);
  const receiptBytes = Buffer.from(JSON.stringify(cleanReceipt(art), null, 2));
  const files = [
    ['receipt.json', 'receipt', receiptBytes, {}],
    ['request.normalized.json', 'request-normalized', art.request, {}],
    ['capture/capture.json', 'capture', art.capture, {}],
    ['src/lib.rs', 'source', art.source, { relative_path: 'src/lib.rs' }],
    ...art.modules.map(([module, , bytes]) => [`lean/${module}.lean`, 'lean-module', bytes, { module }]),
  ];
  for (const [rel, , bytes] of files) {
    await mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await writeFile(path.join(dir, rel), bytes);
  }
  const inventory = {
    kind: INVENTORY_KIND,
    files: files.map(([rel, role, bytes, extra]) => ({ path: rel, role, sha256: sha(bytes), bytes: Buffer.byteLength(bytes), ...extra })),
  };
  return { dir, receiptPath: path.join(dir, 'receipt.json'), inventory };
}

test('retained audit: consistent synthetic tree verifies bytes yet still holds', async (t) => {
  const { dir, receiptPath, inventory } = await writeTree(t);
  const r = await auditRetained({ receiptPath, artifactsRoot: dir, inventory });
  assert.equal(r.decision, 'hold');
  assert.equal(r.admissible, false);
  assert.equal(r.nativeInspector.performed, false);
  assert.ok(r.files.every((f) => f.status === 'verified'));
  assert.equal(r.files.length, inventory.files.length);
  assert.deepEqual(r.findings.map((f) => f.code), ['retained-artifacts-consistent']);
  assert.deepEqual([...r.blockers].sort(), RECEIPT_ONLY_BLOCKERS);
  const inventoryPath = path.join(await tmp(t), 'inventory.json');
  await writeFile(inventoryPath, JSON.stringify(inventory));
  const again = await auditRetained({ receiptPath, artifactsRoot: dir, inventory: inventoryPath });
  assert.deepEqual(again.findings, r.findings);
  assert.equal(isRetainedConsistent(r), true);
  const pairCheck = await readFile(new URL('../scripts/check-anneal-pair.mjs', import.meta.url), 'utf8');
  assert.match(pairCheck, /assert\.ok\(isRetainedConsistent\(audit\)/);
});

test('retained audit: tampered, missing, unlisted and linked content block', async (t) => {
  const { dir, receiptPath, inventory } = await writeTree(t);
  await writeFile(path.join(dir, 'src/lib.rs'), 'pub fn zero() -> u64 { 1 }\n');
  await rm(path.join(dir, 'capture/capture.json'));
  await writeFile(path.join(dir, 'notes.txt'), 'unlisted');
  await symlink(path.join(dir, 'receipt.json'), path.join(dir, 'lean/alias.lean'));
  const r = await auditRetained({ receiptPath, artifactsRoot: dir, inventory });
  for (const code of ['digest-mismatch', 'source-digest-mismatch', 'missing-bytes', 'unlisted-content', 'symlink-refused']) {
    assert.ok(r.blockers.includes(code), code);
  }
  assert.ok(!r.findings.some((f) => f.code === 'retained-artifacts-consistent'));
  // The decision alone cannot tell this tree from a matching one. The pair check needs this.
  assert.equal(isRetainedConsistent(r), false);
  assert.equal(r.decision, 'hold');
  assert.equal(r.admissible, false);
});

test('retained audit: capture schema and profile are checked explicitly', async (t) => {
  const v4 = await writeTree(t, { ...ARTIFACTS, capture: '{"schema_version":4,"program":{"mir_profile_version":1}}\n' });
  assert.ok((await auditRetained({ receiptPath: v4.receiptPath, artifactsRoot: v4.dir, inventory: v4.inventory })).blockers
    .includes('capture-schema-unsupported'));
  const implicit = await writeTree(t, { ...ARTIFACTS, capture: '{"schema_version":5,"program":{}}\n' });
  assert.ok((await auditRetained({ receiptPath: implicit.receiptPath, artifactsRoot: implicit.dir, inventory: implicit.inventory })).blockers
    .includes('capture-mir-profile-implicit'));
});

test('retained audit: unsafe inventory rejects and the upstream fixture cannot be linked to bytes', async (t) => {
  const { dir, receiptPath, inventory } = await writeTree(t);
  inventory.files.push({ path: '../escape', role: 'log', sha256: sha('x'), bytes: 1 });
  const bad = await auditRetained({ receiptPath, artifactsRoot: dir, inventory });
  assert.equal(bad.decision, 'reject');
  assert.ok(bad.blockers.includes('unsafe-path'));

  const empty = await tmp(t);
  const up = await auditRetained({ receiptPath: fixturePath, artifactsRoot: empty, inventory: { kind: INVENTORY_KIND, files: [] } });
  assert.equal(up.decision, 'hold');
  for (const code of ['receipt-not-retained', 'missing-bytes', 'source-not-retained', 'module-not-retained', 'placeholder-digest']) {
    assert.ok(up.blockers.includes(code), code);
  }
  assert.deepEqual(await readdir(empty), [], 'audit wrote nothing');
});

test('native v3 module edges and artifact parts are metadata with strict nested types', () => {
  const r = fixture();
  r.artifacts = '/out/artifacts';
  r.specification_manifest_version = 2;
  r.configuration.allow_foreign_exports = true;
  r.observed_anneal_unstable_features = [{ id: 'capture_alpha', source: 'capture' }];
  r.audit.graph = { Proof: ['Spec', { module: 'Expected', isExported: true, isMeta: false, importAll: false }] };
  r.audit.moduleIdentities = { Proof: { sourceSha256: sha('source'), artifacts: [{ part: 'Proof.olean', sha256: sha('compiled') }] } };
  r.audit.sources[0].artifacts = [{ sha256: sha('compiled') }];
  const read = () => assessReceiptBytes(Buffer.from(JSON.stringify(r)));
  assert.equal(read().decision, 'hold');
  assert.deepEqual(read().unknownFields, []);
  r.audit.graph.Proof[1].isMeta = 'false';
  assert.equal(read().decision, 'reject');
  r.audit.graph.Proof[1].isMeta = false;
  delete r.audit.moduleIdentities.Proof.artifacts[0].sha256;
  assert.equal(read().decision, 'reject');
});

test('a short native audit failure cannot supply a successful claim', () => {
  const r = { schema_version: 3, status: 'proof_failed', phase: 'audit', taint_reasons: [],
    detail: 'Proof.lean:20:56: Type mismatch for Spec.expectedReturn', artifacts: '/out/artifacts',
    elaboration_sandbox: 'linux_bwrap', hint: 'Check the return value' };
  const inspect = (overrides) => assessReceiptBytes(Buffer.from(JSON.stringify({ ...r, ...overrides })));
  const failed = inspect({});
  assert.equal(failed.decision, 'hold');
  assert.equal(failed.decoded, null);
  assert.equal(failed.presentation.externalClaim, null);
  assert.equal(failed.presentation.producerFailure.phase, 'audit');
  assert.ok(failed.blockers.includes('status-not-verified'));
  assert.equal(inspect({ detail: 1 }).decision, 'reject');
  assert.equal(inspect({ status: 'selected_unit_verified' }).decision, 'reject');
  assert.equal(inspect({ audit: fixture().audit }).decision, 'reject');
});
