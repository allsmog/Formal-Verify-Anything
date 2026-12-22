// Regression tests for protected builder identity (FVA-058), attested Lean
// replay, signed release inventories with locked workers (FVA-064), provider
// upgrade, rollback and retirement (FVA-065) and the supported set with its
// limitations register (FVA-068). All keys are generated in memory per test
// run. Qualification digests are synthetic test data, not study results.
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseLeanOutput } from '../src/compiler.mjs';
import { renderStandalone, validateProblem } from '../src/guard.mjs';
import { REQUIRED_FRESH_CHECKS, sha256Hex } from '../src/providers/lean.mjs';
import { exportLeanBundle } from '../src/receipts/lean-bundle.mjs';
import {
  POLICY_SCHEMA, PortableError, attestLeanBundle, buildReleaseInventory, changedProviders, generateEphemeralKeyPair,
  inventoryBytes, keyIdOf, leanReplayInputs, limitationsRegister, makeStatement, makeWorker, policyKeyEntry,
  renderLimitationsRegister, replayAttestedLeanBundle, resolveWorker, retireWorker, rollbackWorker, signReleaseInventory,
  signStatement, upgradeWorker, verifyAttestation, verifyReleaseInventory, workerDigest, workersFromRelease,
} from '../src/receipts/portable/index.mjs';
import release from '../release.json' with { type: 'json' };

const HEARTBEATS = 1000;
const demo = Object.freeze({ id: 'demo_add_zero', statement: 'theorem demo_add_zero (n : Nat) : n + 0 = n', imports: ['Init'], opens: [] });
const demoSource = renderStandalone(validateProblem(demo), 'simp', HEARTBEATS);
const NOW = new Date('2026-12-17T12:00:00.000Z');
const ISSUED = '2026-12-17T11:00:00.000Z';
const WINDOW = Object.freeze({ notBefore: '2026-01-01T00:00:00Z', notAfter: '2027-01-01T00:00:00Z' });
const REVISION = '0123456789abcdef0123456789abcdef01234567';
const BUILDER = Object.freeze({ issuer: 'local-test-issuer', subject: 'protected-builder', repository: 'example/formal-verify-anything', workflow: 'release.yml' });
const DEVELOPER = Object.freeze({ ...BUILDER, subject: 'developer-workstation', workflow: 'manual' });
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

/** Fake compiler emitting real JSON diagnostics through the existing parser. */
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

function keyFor(identity, purposes, overrides = {}) {
  const pair = generateEphemeralKeyPair();
  return { ...pair, identity, entry: policyKeyEntry({ publicKey: pair.publicKey, identity, purposes, ...WINDOW, ...overrides }) };
}

const policyOf = (keys, requirements = { 'lean-replay': BUILDER, 'release-inventory': BUILDER }) =>
  ({ schema: POLICY_SCHEMA, keys: keys.map(key => key.entry), requirements });

const SUBJECT = Object.freeze({ format: 'fva.lean-bundle', manifestSha256: digestOf('synthetic manifest') });
const INPUTS = Object.freeze([{ name: 'object:proof-source', sha256: digestOf('proof') }, { name: 'object:problem', sha256: digestOf('problem') }]);
const expectFor = (overrides = {}) => ({ purpose: 'lean-replay', format: SUBJECT.format, manifestSha256: SUBJECT.manifestSha256, inputs: [...INPUTS], outputs: [], ...overrides });

function signAs(key, overrides = {}) {
  const statement = makeStatement({ purpose: 'lean-replay', subject: SUBJECT, inputs: INPUTS, outputs: [], keyId: key.keyId, identity: key.identity,
    revision: REVISION, issuedAt: ISSUED, ...overrides });
  return signStatement(statement, key.privateKey);
}

/** Re-encode an envelope after changing its statement, keeping the old signature. */
function tamperPayload(envelopeBytes, edit) {
  const envelope = JSON.parse(envelopeBytes);
  const statement = JSON.parse(Buffer.from(envelope.payload, 'base64'));
  edit(statement);
  const sortKeys = value => Array.isArray(value) ? value.map(sortKeys) : value && typeof value === 'object'
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sortKeys(value[key])])) : value;
  envelope.payload = Buffer.from(JSON.stringify(sortKeys(statement))).toString('base64');
  return Buffer.from(JSON.stringify(envelope));
}

// FVA-058: identity binding.

test('an approved builder signature over the exact subject, inputs and purpose is approved', () => {
  const builder = keyFor(BUILDER, ['lean-replay']);
  const signed = signAs(builder);
  const result = verifyAttestation({ envelope: signed.envelopeBytes, policy: policyOf([builder]), expect: expectFor({ revision: REVISION }), now: NOW });
  assert.equal(result.status, 'APPROVED', JSON.stringify(result));
  assert.deepEqual(result.identity, BUILDER);
  assert.equal(result.keyId, builder.keyId);
  assert.equal(result.envelopeSha256, signed.envelopeSha256);
  assert.equal(result.revision, REVISION);
});

test('a different trusted key without the required identity cannot approve', () => {
  const builder = keyFor(BUILDER, ['lean-replay']);
  const developer = keyFor(DEVELOPER, ['lean-replay']);
  const policy = policyOf([builder, developer]);
  // The developer key is trusted and its signature is valid, but its bound identity is not the required one.
  const own = verifyAttestation({ envelope: signAs(developer).envelopeBytes, policy, expect: expectFor(), now: NOW });
  assert.equal(own.status, 'REFUSED');
  assert.equal(own.reason, 'identity_mismatch');
  // Claiming the builder identity with the developer key fails: the key is bound to its own identity.
  const impersonation = signStatement(makeStatement({ purpose: 'lean-replay', subject: SUBJECT, inputs: INPUTS, keyId: developer.keyId,
    identity: BUILDER, revision: REVISION, issuedAt: ISSUED }), developer.privateKey);
  const claimed = verifyAttestation({ envelope: impersonation.envelopeBytes, policy, expect: expectFor(), now: NOW });
  assert.equal(claimed.reason, 'identity_not_bound_to_key');
  // A key outside the policy is refused before identity is considered.
  const stranger = keyFor(BUILDER, ['lean-replay']);
  assert.equal(verifyAttestation({ envelope: signAs(stranger).envelopeBytes, policy, expect: expectFor(), now: NOW }).reason, 'untrusted_key');
});

test('purpose, subject, inputs, outputs and revision are bound', () => {
  const builder = keyFor(BUILDER, ['lean-replay']);
  const policy = policyOf([builder]);
  const envelope = signAs(builder).envelopeBytes;
  const check = expect => verifyAttestation({ envelope, policy, expect: expectFor(expect), now: NOW }).reason;
  assert.equal(check({ purpose: 'release-inventory' }), 'purpose_mismatch');
  assert.equal(check({ manifestSha256: digestOf('another manifest') }), 'subject_mismatch');
  assert.equal(check({ format: 'fva.portable.private-bundle' }), 'format_mismatch');
  assert.equal(check({ inputs: [INPUTS[0]] }), 'input_mismatch');
  assert.equal(check({ inputs: [INPUTS[0], { name: 'object:problem', sha256: digestOf('edited problem') }] }), 'input_mismatch');
  assert.equal(check({ outputs: [{ name: 'artifact:x', sha256: digestOf('x') }] }), 'output_mismatch');
  assert.equal(check({ revision: 'f'.repeat(40) }), 'revision_mismatch');
  assert.equal(verifyAttestation({ envelope, policy, expect: { purpose: 'lean-replay' }, now: NOW }).reason, 'expectation_required');
  // A key not authorized for the purpose cannot approve it even with the right identity.
  const releaseOnly = keyFor(BUILDER, ['release-inventory']);
  assert.equal(verifyAttestation({ envelope: signAs(releaseOnly).envelopeBytes, policy: policyOf([releaseOnly]), expect: expectFor(), now: NOW }).reason,
    'purpose_not_authorized');
  // No requirement for the purpose fails closed.
  assert.equal(verifyAttestation({ envelope, policy: policyOf([builder], { 'release-inventory': BUILDER }), expect: expectFor(), now: NOW }).reason,
    'no_identity_requirement');
});

test('tampered payloads, signatures and envelopes are refused', () => {
  const builder = keyFor(BUILDER, ['lean-replay']);
  const policy = policyOf([builder]);
  const { envelopeBytes } = signAs(builder);
  const verifyBytes = bytes => verifyAttestation({ envelope: bytes, policy, expect: expectFor(), now: NOW });
  assert.equal(verifyBytes(tamperPayload(envelopeBytes, s => { s.subject.manifestSha256 = digestOf('swapped'); })).reason, 'bad_signature');
  assert.equal(verifyBytes(tamperPayload(envelopeBytes, s => { s.builder.revision = 'f'.repeat(40); })).reason, 'bad_signature');
  const flipped = JSON.parse(envelopeBytes);
  const sig = Buffer.from(flipped.signatures[0].sig, 'base64');
  sig[10] ^= 1;
  flipped.signatures[0].sig = sig.toString('base64');
  assert.equal(verifyBytes(Buffer.from(JSON.stringify(flipped))).reason, 'bad_signature');
  const twice = JSON.parse(envelopeBytes);
  twice.signatures.push(twice.signatures[0]);
  assert.equal(verifyBytes(Buffer.from(JSON.stringify(twice))).reason, 'envelope_malformed');
  const loose = JSON.parse(envelopeBytes);
  loose.payload = Buffer.from(JSON.stringify(JSON.parse(Buffer.from(loose.payload, 'base64')), null, 2)).toString('base64');
  assert.equal(verifyBytes(Buffer.from(JSON.stringify(loose))).reason, 'envelope_noncanonical');
  const extra = JSON.parse(envelopeBytes);
  extra.note = 'trust me';
  assert.equal(verifyBytes(Buffer.from(JSON.stringify(extra))).reason, 'envelope_malformed');
  assert.equal(verifyBytes(Buffer.from('{"schema":"fva.portable.envelope/1","schema":"x"}')).reason, 'envelope_malformed');
});

test('revoked, expired, not yet valid and future-dated keys cannot approve', () => {
  const revoked = keyFor(BUILDER, ['lean-replay'], { revokedAt: '2026-12-01T00:00:00Z' });
  assert.equal(verifyAttestation({ envelope: signAs(revoked).envelopeBytes, policy: policyOf([revoked]), expect: expectFor(), now: NOW }).reason, 'key_revoked');
  // Backdating the statement does not escape revocation once the verifier's clock is past it.
  assert.equal(verifyAttestation({ envelope: signAs(revoked, { issuedAt: '2026-06-01T00:00:00.000Z' }).envelopeBytes, policy: policyOf([revoked]),
    expect: expectFor(), now: NOW }).reason, 'key_revoked');
  const builder = keyFor(BUILDER, ['lean-replay']);
  const policy = policyOf([builder]);
  assert.equal(verifyAttestation({ envelope: signAs(builder).envelopeBytes, policy, expect: expectFor(), now: new Date('2027-02-01T00:00:00Z') }).reason, 'key_expired');
  assert.equal(verifyAttestation({ envelope: signAs(builder, { issuedAt: '2025-12-01T00:00:00.000Z' }).envelopeBytes, policy, expect: expectFor(), now: NOW }).reason,
    'key_not_yet_valid');
  assert.equal(verifyAttestation({ envelope: signAs(builder, { issuedAt: '2026-12-18T00:00:00.000Z' }).envelopeBytes, policy, expect: expectFor(), now: NOW }).reason,
    'issued_in_future');
});

test('malformed trust policies never approve and signing refuses a mismatched key', () => {
  const builder = keyFor(BUILDER, ['lean-replay']);
  const envelope = signAs(builder).envelopeBytes;
  const withEntry = entry => verifyAttestation({ envelope, policy: { schema: POLICY_SCHEMA, keys: [entry], requirements: { 'lean-replay': BUILDER } }, expect: expectFor(), now: NOW });
  assert.equal(withEntry({ ...builder.entry, keyId: digestOf('wrong key id') }).reason, 'policy_invalid');
  assert.equal(withEntry({ ...builder.entry, purposes: ['everything'] }).reason, 'policy_invalid');
  assert.equal(withEntry({ ...builder.entry, identity: { ...BUILDER, extra: 'x' } }).reason, 'policy_invalid');
  const { publicKey: ecKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const ecDer = ecKey.export({ type: 'spki', format: 'der' });
  assert.equal(withEntry({ ...builder.entry, publicKey: ecDer.toString('base64'), keyId: sha256Hex(ecDer) }).reason, 'policy_invalid');
  const other = generateEphemeralKeyPair();
  assert.throws(() => signStatement(makeStatement({ purpose: 'lean-replay', subject: SUBJECT, inputs: INPUTS, keyId: builder.keyId, identity: BUILDER,
    revision: REVISION, issuedAt: ISSUED }), other.privateKey), error => error instanceof PortableError && error.code === 'key_mismatch');
  assert.equal(keyIdOf(builder.publicKey), builder.keyId);
});

// FVA-058 integrated with the Lean bundle and replay path.

test('attested Lean replay verifies only with the approved builder and still runs fresh checks', async () => {
  const root = await fixtureRoot();
  const bundle = await exportLeanBundle(path.join(await tempDir('fva-attested-'), 'bundle'), { problem: demo, source: demoSource, heartbeats: HEARTBEATS, projectRoot: root });
  const builder = keyFor(BUILDER, ['lean-replay']);
  const developer = keyFor(DEVELOPER, ['lean-replay']);
  const policy = policyOf([builder, developer]);
  const sign = key => attestLeanBundle(bundle, { privateKey: key.privateKey, keyId: key.keyId, identity: key.identity, revision: REVISION, issuedAt: ISSUED });
  const common = { replay: fakeReplay, bundleDir: bundle.bundleDir, policy, now: NOW, trustedProblems: [demo], heartbeats: HEARTBEATS, projectRoot: root };

  const compile = fakeCompile();
  const verified = await replayAttestedLeanBundle({ ...common, attestation: sign(builder).envelopeBytes, compile });
  assert.equal(verified.status, 'VERIFIED', JSON.stringify(verified));
  assert.equal(verified.authority, 'approved-builder-and-fresh-local-check');
  assert.deepEqual(verified.builder.identity, BUILDER);
  assert.equal(compile.calls.length, REQUIRED_FRESH_CHECKS);
  assert.ok(leanReplayInputs(bundle.manifest).some(input => input.name === 'environment:FormalVerify:Bridge.lean'));

  const refusedCompile = fakeCompile();
  const wrongIdentity = await replayAttestedLeanBundle({ ...common, attestation: sign(developer).envelopeBytes, compile: refusedCompile });
  assert.equal(wrongIdentity.status, 'REFUSED');
  assert.equal(wrongIdentity.reason, 'attestation_identity_mismatch');
  assert.equal(refusedCompile.calls.length, 0);

  const both = await replayAttestedLeanBundle({ ...common, attestation: sign(builder).envelopeBytes, trustedManifestSha256: bundle.manifestSha256, compile: refusedCompile });
  assert.equal(both.reason, 'ambiguous_authority');

  // A statement over the right manifest digest but the wrong inputs is refused.
  const lying = signStatement(makeStatement({ purpose: 'lean-replay', subject: { format: 'fva.lean-bundle', manifestSha256: bundle.manifestSha256 },
    inputs: INPUTS, keyId: builder.keyId, identity: BUILDER, revision: REVISION, issuedAt: ISSUED }), builder.privateKey);
  assert.equal((await replayAttestedLeanBundle({ ...common, attestation: lying.envelopeBytes, compile: refusedCompile })).reason, 'attestation_input_mismatch');

  // Tampering with the bundle after signing is caught by inspection before any compile.
  const proofObject = path.join(bundle.bundleDir, 'objects', 'sha256', bundle.manifest.subject.sourceSha256);
  await rm(proofObject, { force: true });
  await writeFile(proofObject, demoSource.replace('simp', 'rfl'));
  const tampered = await replayAttestedLeanBundle({ ...common, attestation: sign(builder).envelopeBytes, compile: refusedCompile });
  assert.equal(tampered.status, 'REFUSED');
  assert.equal(tampered.reason, 'inspection_digest_mismatch');
  assert.equal(refusedCompile.calls.length, 0);
});

// FVA-064, FVA-065, FVA-068: signed inventories, locked workers and lifecycle.

const PASSED = Object.freeze({
  conformance: { status: 'passed', evidenceSha256: digestOf('synthetic conformance fixture') },
  independentReplay: { status: 'passed', evidenceSha256: digestOf('synthetic replay fixture') },
});

function inventoryFixture(qualifications = { lean: PASSED, finite: PASSED }) {
  return buildReleaseInventory({
    release, workers: workersFromRelease(release, qualifications),
    artifacts: [{ name: 'formal-verify-anything.tgz', bytes: Buffer.from('synthetic package bytes') }, { name: 'release.json', bytes: Buffer.from(JSON.stringify(release)) }],
    missing: [{ name: 'anneal-image', reason: 'unavailable', critical: false }],
  });
}

const signInventory = (inventory, key) => signReleaseInventory(inventory, { privateKey: key.privateKey, keyId: key.keyId, identity: key.identity, revision: REVISION, issuedAt: ISSUED });

test('release metadata alone puts no provider in the supported set', () => {
  const workers = workersFromRelease(release);
  assert.deepEqual(workers.map(w => w.provider), ['anneal', 'finite', 'lean']);
  assert.ok(workers.every(worker => worker.status === 'experimental'));
  const anneal = workers.find(w => w.provider === 'anneal');
  assert.ok(anneal.blockers.includes('unpinned:imageDigest'));
  // Even passing records cannot support a worker with an unpinned lock field.
  assert.equal(workersFromRelease(release, { anneal: PASSED }).find(w => w.provider === 'anneal').status, 'experimental');
});

test('cold installs resolve only exact approved versions from a verified inventory', () => {
  const builder = keyFor(BUILDER, ['release-inventory']);
  const policy = policyOf([builder]);
  const inventory = inventoryFixture();
  const signed = signInventory(inventory, builder);
  const artifacts = new Map([['formal-verify-anything.tgz', Buffer.from('synthetic package bytes')], ['release.json', Buffer.from(JSON.stringify(release))]]);
  const verified = verifyReleaseInventory({ inventoryBytes: signed.inventoryBytes, envelope: signed.envelopeBytes, policy, artifacts, now: NOW, revision: REVISION });
  assert.equal(verified.status, 'APPROVED', JSON.stringify(verified));
  assert.equal(verified.replayable, true);

  const lean = resolveWorker(verified, { provider: 'lean', version: release.lean });
  assert.equal(lean.status, 'RESOLVED');
  assert.deepEqual(lean.lock, { toolchain: release.lean });
  assert.equal(lean.mandatoryCheckEligible, true);
  assert.equal(resolveWorker(verified, { provider: 'lean', version: 'leanprover/lean4:v4.25.0' }).reason, 'version_not_approved');
  assert.equal(resolveWorker(verified, { provider: 'anneal', version: release.providers.anneal.revision }).reason, 'not_supported');
  const optIn = resolveWorker(verified, { provider: 'anneal', version: release.providers.anneal.revision, allowExperimental: true });
  assert.equal(optIn.status, 'RESOLVED');
  assert.equal(optIn.mandatoryCheckEligible, false);
  assert.equal(resolveWorker(verified, { provider: 'kani', version: '1' }).reason, 'unknown_provider');

  // A developer key with a valid signature cannot publish an inventory consumers will resolve from.
  const developer = keyFor(DEVELOPER, ['release-inventory']);
  const rogue = signInventory(inventory, developer);
  const rejected = verifyReleaseInventory({ inventoryBytes: rogue.inventoryBytes, envelope: rogue.envelopeBytes, policy: policyOf([builder, developer]), now: NOW });
  assert.equal(rejected.reason, 'attestation_identity_mismatch');
  assert.equal(resolveWorker(rejected, { provider: 'lean', version: release.lean }).reason, 'unverified_inventory');

  // Artifact bytes are bound by the signed outputs.
  const bad = new Map(artifacts).set('formal-verify-anything.tgz', Buffer.from('synthetic package bytez'));
  assert.equal(verifyReleaseInventory({ inventoryBytes: signed.inventoryBytes, envelope: signed.envelopeBytes, policy, artifacts: bad, now: NOW }).reason, 'artifact_mismatch');
  const partial = new Map([...artifacts].slice(0, 1));
  assert.equal(verifyReleaseInventory({ inventoryBytes: signed.inventoryBytes, envelope: signed.envelopeBytes, policy, artifacts: partial, now: NOW }).reason, 'artifact_missing');
});

test('edited inventories are refused: asserted support, changed versions and noncanonical bytes', () => {
  const builder = keyFor(BUILDER, ['release-inventory']);
  const policy = policyOf([builder]);
  const inventory = inventoryFixture({ lean: PASSED });
  const signed = signInventory(inventory, builder);
  const edit = change => {
    const copy = structuredClone(inventory);
    change(copy);
    const sortKeys = value => Array.isArray(value) ? value.map(sortKeys) : value && typeof value === 'object'
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sortKeys(value[key])])) : value;
    return Buffer.from(`${JSON.stringify(sortKeys(copy))}\n`);
  };
  const verifyEdited = bytes => verifyReleaseInventory({ inventoryBytes: bytes, envelope: signed.envelopeBytes, policy, now: NOW });
  const asserted = edit(copy => { const finite = copy.workers.find(w => w.provider === 'finite'); finite.status = 'supported'; finite.blockers = []; });
  assert.equal(verifyEdited(asserted).reason, 'inventory_status_mismatch');
  const bumped = edit(copy => { const lean = copy.workers.find(w => w.provider === 'lean'); lean.version = 'leanprover/lean4:v4.99.0'; lean.lock.toolchain = lean.version; });
  assert.equal(verifyEdited(bumped).reason, 'attestation_subject_mismatch');
  assert.equal(verifyEdited(Buffer.from(JSON.stringify(inventory, null, 2) + '\n')).reason, 'inventory_noncanonical');
  assert.equal(verifyEdited(signed.inventoryBytes).status, 'APPROVED');
});

test('rolling back one provider leaves every other worker digest and bound result unchanged', () => {
  const inventory = inventoryFixture();
  const finiteBefore = workerDigest(inventory.workers.find(w => w.provider === 'finite'));
  const annealBefore = workerDigest(inventory.workers.find(w => w.provider === 'anneal'));
  const upgraded = upgradeWorker(inventory, 'lean', { version: 'leanprover/lean4:v4.25.0', lock: { toolchain: 'leanprover/lean4:v4.25.0' } });
  assert.deepEqual(changedProviders(inventory, upgraded), ['lean']);
  const leanUpgraded = upgraded.workers.find(w => w.provider === 'lean');
  assert.equal(leanUpgraded.status, 'experimental', 'an upgrade starts unqualified');
  assert.equal(leanUpgraded.previous.length, 1);
  assert.equal(workerDigest(upgraded.workers.find(w => w.provider === 'finite')), finiteBefore);

  const rolledBack = rollbackWorker(upgraded, 'lean');
  assert.deepEqual(changedProviders(upgraded, rolledBack), ['lean']);
  assert.ok(inventoryBytes(rolledBack).equals(inventoryBytes(inventory)), 'rollback restores the exact prior inventory');
  assert.equal(workerDigest(rolledBack.workers.find(w => w.provider === 'finite')), finiteBefore);
  assert.equal(workerDigest(rolledBack.workers.find(w => w.provider === 'anneal')), annealBefore);
  assert.throws(() => rollbackWorker(rolledBack, 'lean'), error => error.code === 'no_previous_version');
  assert.throws(() => upgradeWorker(inventory, 'lean', { version: release.lean, lock: { toolchain: release.lean } }), error => error.code === 'same_version');
});

test('retirement keeps the record inspectable, blocks future resolution and is limited to one provider', () => {
  const builder = keyFor(BUILDER, ['release-inventory']);
  const inventory = inventoryFixture();
  const retired = retireWorker(inventory, 'finite', { reason: 'Superseded queue model; keep evidence for historical review.', at: '2026-12-17T00:00:00Z' });
  assert.deepEqual(changedProviders(inventory, retired), ['finite']);
  const entry = retired.workers.find(w => w.provider === 'finite');
  assert.equal(entry.status, 'retired');
  assert.deepEqual(entry.qualification, PASSED, 'past qualification records are not rewritten');
  const signed = signInventory(retired, builder);
  const verified = verifyReleaseInventory({ inventoryBytes: signed.inventoryBytes, envelope: signed.envelopeBytes, policy: policyOf([builder]), now: NOW });
  assert.equal(verified.status, 'APPROVED');
  assert.equal(resolveWorker(verified, { provider: 'finite', version: entry.version }).reason, 'retired');
  assert.equal(resolveWorker(verified, { provider: 'lean', version: release.lean }).status, 'RESOLVED');
  assert.throws(() => upgradeWorker(retired, 'finite', { version: '2', lock: { protocol: '2', scope: 'queue-model' } }), error => error.code === 'retired');
});

test('a verifier without a usable clock refuses every key, including expired and revoked ones', () => {
  for (const overrides of [{}, { notAfter: '2026-12-17T11:30:00Z' }, { revokedAt: '2026-12-17T11:30:00Z' }]) {
    const key = keyFor(BUILDER, ['lean-replay'], overrides);
    for (const now of [new Date('not a date'), null, NOW.getTime()]) {
      const result = verifyAttestation({ envelope: signAs(key).envelopeBytes, policy: policyOf([key]), expect: expectFor(), now });
      assert.equal(result.status, 'REFUSED');
      assert.equal(result.reason, 'clock_unavailable');
    }
  }
});

test('a retired provider cannot return through rollback', () => {
  const upgraded = upgradeWorker(inventoryFixture(), 'finite', { version: '2', lock: { protocol: '2', scope: 'queue-model' }, qualification: PASSED });
  const retired = retireWorker(upgraded, 'finite', { reason: 'Unsound result found.', at: '2026-12-17T00:00:00Z' });
  assert.throws(() => rollbackWorker(retired, 'finite'), error => error.code === 'retired');
});

test('inventory approval states whether artifact bytes were checked', () => {
  const builder = keyFor(BUILDER, ['release-inventory']);
  const signed = signInventory(inventoryFixture(), builder);
  const input = { inventoryBytes: signed.inventoryBytes, envelope: signed.envelopeBytes, policy: policyOf([builder]), now: NOW };
  assert.equal(verifyReleaseInventory(input).artifactsChecked, false);
});

test('register cells cannot carry HTML, links or code spans', () => {
  const text = '<img src=x onerror=alert(1)> [click](javascript:alert(1)) `code` a & b \\ |';
  const rendered = renderLimitationsRegister(buildReleaseInventory({ release, workers: [
    makeWorker({ provider: 'html-test', version: '1', lock: { runtime: 'x' }, limitations: [text] })] }));
  const row = rendered.split('\n').find(line => line.includes('html-test'));
  assert.ok(row.includes('&lt;img src=x onerror=alert(1)&gt; \\[click\\](javascript:alert(1)) \\`code\\` a &amp; b \\\\ \\|'), row);
});

test('the limitations register lists only fully qualified providers as supported', () => {
  const inventory = buildReleaseInventory({ release, workers: [
    ...workersFromRelease(release, { lean: PASSED, finite: { ...PASSED, independentReplay: { status: 'failed', evidenceSha256: digestOf('synthetic failure') } } }),
    makeWorker({ provider: 'pipe-test', version: '1|2', lock: { runtime: 'x' }, limitations: ['Contains | a pipe'] }),
  ] });
  const register = limitationsRegister(inventory);
  assert.deepEqual(register.supported, ['lean']);
  assert.deepEqual(register.rows.find(row => row.provider === 'finite').blockers, ['independent-replay']);
  const markdown = renderLimitationsRegister(inventory);
  assert.match(markdown, /Supported set: lean\n/);
  assert.match(markdown, /\| pipe-test \| 1\\\|2 \| experimental \|/);
  assert.ok(!markdown.includes('\u2014'));
});
