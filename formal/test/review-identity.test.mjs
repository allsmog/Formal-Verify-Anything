// What an approval covers, what a revocation reports and what a bundle may
// claim about its own model. Each case once produced a pass or a success line.
import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadTrust, recordApproval } from '../src/review/approvals.mjs';
import { ObjectSet, readBundle, writeBundle } from '../src/review/bundle.mjs';
import { canonicalize, digestObject } from '../src/review/canonical.mjs';
import { runReviewCli } from '../src/review/cli.mjs';
import { buildContract } from '../src/review/requests.mjs';
import { resolveTarget } from '../src/review/scope.mjs';
import { approve, check, compare, explain, exportBundle, gate, privacyPreflight, runClaim } from '../src/review/service.mjs';
import { reviewSummary } from '../src/reports/pr.mjs';

const EXAMPLES = fileURLToPath(new URL('../../examples/queue/', import.meta.url));
const rejects = (promise, code) => assert.rejects(promise, error => error.code === code, `expected ${code}`);

async function setup(t, { approved = true } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fva-review-identity-'));
  const trustDir = await mkdtemp(path.join(os.tmpdir(), 'fva-review-trust-'));
  t.after(async () => { await rm(root, { recursive: true, force: true }); await rm(trustDir, { recursive: true, force: true }); });
  for (const name of ['base', 'edited', 'restored']) await cp(path.join(EXAMPLES, name), path.join(root, name), { recursive: true });
  const options = { cwd: root, trustDir };
  const made = await check({ target: 'base', contract: 'base', out: 'bundle', ...options });
  const confirm = made.base.contractSha256;
  const approval = approved ? (await approve({ bundle: 'bundle', reviewer: 'maintainer', confirm, ...options })).approval : null;
  const cli = async args => {
    const out = [];
    const code = await runReviewCli(args, { cwd: root, env: { FVA_TRUST_DIR: trustDir }, stdout: s => out.push(s), stderr: s => out.push(s) });
    return { code, out: out.join('') };
  };
  return { root, trustDir, options, confirm, approval, cli, requestSha256: made.base.requestSha256 };
}

async function editProject(dir, change) {
  const file = path.join(dir, 'fva-review.json');
  await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, 'utf8')), ...change }));
}

test('a head that repoints its model file holds instead of borrowing the base approval', async (t) => {
  const { root, options, cli, requestSha256, trustDir } = await setup(t);
  assert.equal((await gate({ base: 'bundle', head: 'restored', ...options })).aggregate.decision, 'pass');
  assert.equal((await gate({ base: 'bundle', head: 'edited', ...options })).aggregate.decision, 'fail');
  await cp(path.join(root, 'base', 'queue.model.json'), path.join(root, 'edited', 'toy.json'));
  await editProject(path.join(root, 'edited'), { model: 'toy.json' });
  const held = await gate({ base: 'bundle', head: 'edited', ...options });
  assert.equal(held.exitCode, 2);
  assert.ok(held.rows[0].view.reasons.includes('SUBJECT_MISMATCH'));
  assert.deepEqual(held.check.subjectMismatch, [{ field: 'model path', base: 'queue.model.json', head: 'toy.json' }]);
  assert.match((await cli(['gate', '--base', 'bundle', '--head', 'edited'])).out, /model path changed from queue\.model\.json to toy\.json/);
  assert.ok((await compare({ base: 'bundle', against: 'edited', ...options })).reasons.includes('SUBJECT_MISMATCH'));
  assert.equal((await explain({ bundle: 'bundle', against: 'edited', ...options })).contractReview, 'pending');
  const summary = await reviewSummary({ base: path.join(root, 'bundle'), head: path.join(root, 'edited'), trustDir,
    baseId: 'a'.repeat(40), headId: 'b'.repeat(40), expectedRequest: requestSha256 });
  assert.equal(summary.decision, 'hold');
  assert.match(summary.markdown, /Subject changed \(model path\)/);
});

test('a head cannot adopt another approved repository, entry or property', async (t) => {
  const { root, options } = await setup(t);
  await cp(path.join(root, 'base'), path.join(root, 'other'), { recursive: true });
  await editProject(path.join(root, 'other'), { repository: 'other.repo', entry: 'billing' });
  await check({ target: 'other', contract: 'other', out: 'other.bundle', ...options });
  const unapproved = await gate({ base: 'other.bundle', head: 'other', ...options });
  assert.deepEqual(unapproved.aggregate.reasons, ['REVIEW_PENDING']);
  const adopted = await gate({ base: 'other.bundle', head: 'restored', ...options });
  assert.equal(adopted.exitCode, 2);
  assert.deepEqual(adopted.check.subjectMismatch.map(item => item.field), ['repository', 'entry']);
  for (const [field, change] of [['repository', { repository: 'x' }], ['entry', { entry: 'x' }], ['property', { propertyId: 'x' }]]) {
    await cp(path.join(EXAMPLES, 'restored'), path.join(root, 'restored'), { recursive: true });
    await editProject(path.join(root, 'restored'), change);
    const held = await gate({ base: 'bundle', head: 'restored', ...options });
    assert.equal(held.exitCode, 2, field);
    assert.deepEqual(held.check.subjectMismatch.map(item => item.field), [field]);
  }
});

test('head question and proposal text cannot reach the required row', async (t) => {
  const { root, options } = await setup(t);
  await editProject(path.join(root, 'edited'), { question: 'Is everything fine?', proposedInvariant: null });
  const result = await gate({ base: 'bundle', head: 'edited', ...options });
  assert.equal(result.aggregate.decision, 'fail');
  assert.notEqual(result.check.contract.question, 'Is everything fine?');
});

test('a base without a repository and entry cannot be approved or passed', async (t) => {
  const { root, options, confirm } = await setup(t);
  const bare = await check({ target: 'restored', contract: 'base/queue.invariant.json', ...options });
  assert.deepEqual(bare.base.view.reasons, ['SUBJECT_UNIDENTIFIED']);
  // An approval left over from one bare file must not reach that file or any other.
  await mkdir(path.join(root, 'one')); await mkdir(path.join(root, 'two'));
  await cp(path.join(root, 'base', 'queue.model.json'), path.join(root, 'one', 'm.json'));
  await cp(path.join(root, 'base', 'queue.model.json'), path.join(root, 'two', 'other.json'));
  await check({ target: 'one/m.json', contract: 'base/queue.invariant.json', out: 'one.bundle', ...options });
  await check({ target: 'two/other.json', contract: 'base/queue.invariant.json', out: 'two.bundle', ...options });
  const bundle = await readBundle(path.join(root, 'one.bundle'));
  await recordApproval(options.trustDir, { repository: 'local', entry: 'queue.model', propertyId: bundle.contract.propertyId,
    contractSha256: bundle.contractSha256, policySha256: bundle.request.policySha256, scope: 'model', reviewer: 'maintainer',
    selfReview: false, issuedAt: '2026-01-01T00:00:00Z', expiresAt: null });
  for (const [base, head] of [['one.bundle', 'one/m.json'], ['two.bundle', 'two/other.json']]) {
    const held = await gate({ base, head, ...options });
    assert.equal(held.exitCode, 2, head);
    assert.deepEqual(held.aggregate.reasons, ['SUBJECT_UNIDENTIFIED']);
  }
  await rejects(approve({ bundle: 'one.bundle', reviewer: 'maintainer', confirm, ...options }), 'SUBJECT_UNIDENTIFIED');
});

test('revoke succeeds only for the exact revocation ID of an approval', async (t) => {
  const { approval, cli } = await setup(t);
  const passes = async () => (await cli(['gate', '--base', 'bundle', '--head', 'restored'])).code;
  for (const id of [approval.approvalId, approval.revocationId.toUpperCase(), 'no-such-id']) {
    const refused = await cli(['revoke', '--revocation-id', id]);
    assert.equal(refused.code, 64, id);
    assert.match(refused.out, /UNKNOWN_REVOCATION/);
    assert.doesNotMatch(refused.out, /REVOKED {4}/);
    assert.equal(await passes(), 0);
  }
  const done = await cli(['revoke', '--revocation-id', approval.revocationId]);
  assert.equal(done.code, 0);
  assert.match(done.out, /^REVOKED/);
  assert.equal(await passes(), 2);
  assert.equal((await cli(['revoke', '--revocation-id', approval.revocationId])).code, 0, 'repeating it is safe');
});

test('a wrong-case revocation marker cannot hide the real revocation', async (t) => {
  const { trustDir, approval, cli } = await setup(t);
  await mkdir(path.join(trustDir, 'revoked'));
  await writeFile(path.join(trustDir, 'revoked', approval.revocationId.toUpperCase()), '');
  assert.equal((await cli(['revoke', '--revocation-id', approval.revocationId])).code, 0);
  assert.ok((await loadTrust(trustDir)).revoked.has(approval.revocationId));
  assert.equal((await cli(['gate', '--base', 'bundle', '--head', 'restored'])).code, 2);
});

test('approval and revocation IDs cannot leave the trust store', async (t) => {
  const { root } = await setup(t, { approved: false });
  const trustDir = path.join(root, 'trust');
  await mkdir(path.join(trustDir, 'approvals'), { recursive: true });
  const fields = { repository: 'r', entry: 'e', propertyId: 'p', contractSha256: 'a'.repeat(64), policySha256: 'b'.repeat(64),
    scope: 'model', reviewer: 'maintainer', selfReview: false, issuedAt: '2026-01-01T00:00:00Z', expiresAt: null };
  for (const field of ['approvalId', 'revocationId'])
    await rejects(recordApproval(trustDir, { ...fields, [field]: 'x/../../../escaped' }), 'INVALID_ARGUMENT');
  assert.ok(!(await readdir(root)).includes('escaped.json'));
  assert.deepEqual(await readdir(path.join(trustDir, 'approvals')), []);
});

const rootsOf = (claim, proposedContract = null) => ({ receipt: claim.receiptSha256, request: claim.requestSha256, contract: claim.contractSha256,
  subject: claim.subjectSha256, proposedContract });

test('a bundle whose model object differs from its model file is refused', async (t) => {
  const { root } = await setup(t, { approved: false });
  const good = await resolveTarget('base', { cwd: root });
  const broken = await resolveTarget('edited', { cwd: root });
  const contract = buildContract(good.proposedInvariant);
  const claim = runClaim({ ...broken, model: good.model, modelSha256: good.modelSha256 }, contract, good.proposedInvariant);
  assert.equal(claim.receipt.result, 'established');
  await writeBundle(path.join(root, 'forged'), { objects: claim.set, roots: rootsOf(claim) });
  await rejects(readBundle(path.join(root, 'forged')), 'GRAPH_MISMATCH');
  const noModel = { ...good, closure: { ...good.closure, entries: good.closure.entries.map(entry => ({ ...entry, role: 'source' })) } };
  const unnamed = runClaim(noModel, contract, good.proposedInvariant);
  await writeBundle(path.join(root, 'unnamed'), { objects: unnamed.set, roots: rootsOf(unnamed) });
  await rejects(readBundle(path.join(root, 'unnamed')), 'GRAPH_MISMATCH');
});

test('a bundle that declares a structural object missing is invalid input, not an internal failure', async (t) => {
  const { root, cli } = await setup(t, { approved: false });
  const read = await readBundle(path.join(root, 'bundle'));
  const { receipt, subject, contract, manifest } = read;
  const omit = async (name, sha256, role) => {
    const dir = path.join(root, name);
    await cp(path.join(root, 'bundle'), dir, { recursive: true });
    await rm(path.join(dir, 'objects', 'sha256', sha256));
    await writeFile(path.join(dir, 'manifest.json'), canonicalize({ ...manifest, objects: manifest.objects.filter(item => item.sha256 !== sha256),
      missing: [{ sha256, role, reason: 'withheld' }] }));
    return cli(['inspect', name]);
  };
  const { roots } = manifest;
  for (const [role, sha256] of Object.entries({ receipt: roots.receipt, request: roots.request, contract: roots.contract, subject: roots.subject,
    closure: subject.closureSha256, invariant: contract.nativeSpecSha256, usage: receipt.usageSha256, checks: receipt.checksSha256,
    provenance: receipt.provenanceSha256 })) {
    const result = await omit(`no-${role}`, sha256, role);
    assert.equal(result.code, 64, role);
    assert.match(result.out, /MISSING_OBJECT/, role);
  }
  const partial = await omit('no-model', subject.modelSha256, 'model');
  assert.equal(partial.code, 0, 'a missing model is still inspectable');
  assert.match(partial.out, /missing model/);
});

test('excluded paths are reported by compare, check and gate', async (t) => {
  const { root, cli } = await setup(t);
  await writeFile(path.join(root, 'restored', '.env'), 'A=1\n');
  await check({ target: 'restored', contract: 'restored', out: 'with-env', cwd: root });
  await writeFile(path.join(root, 'restored', '.env'), 'A=2\n');
  for (const args of [['compare', 'with-env', '--against', 'restored'], ['check', 'restored', '--contract', 'with-env'], ['gate', '--base', 'with-env', '--head', 'restored']]) {
    const result = await cli(args);
    assert.equal(result.code, 0, args[0]);
    assert.match(result.out, /excluded {3}1 path\(s\) not hashed, edits there are not detected: \.env \(credential-like\)/, args[0]);
  }
});

test('check says that exit 0 is not the decision', async (t) => {
  const { cli } = await setup(t);
  const held = await cli(['check', 'restored', '--contract', 'bundle', '--scope', 'program']);
  assert.equal(held.code, 0);
  assert.match(held.out, /decision {3}HOLD/);
  assert.match(held.out, /exit {7}0 reports the check result only, not the decision; use gate to block a merge/);
  assert.doesNotMatch((await cli(['check', 'restored', '--contract', 'bundle'])).out, /not the decision/);
});

test('a single-file target refuses a trust store in its own directory', async (t) => {
  const { root } = await setup(t, { approved: false });
  await rejects(check({ target: 'edited/queue.model.json', contract: 'base/queue.invariant.json', cwd: root,
    trustDir: path.join(root, 'edited', 'trust') }), 'TRUST_IN_CHECKOUT');
});

test('a linked parent directory is accepted for output but never leads back into the source', async (t) => {
  const { root, options } = await setup(t, { approved: false });
  await mkdir(path.join(root, 'real'));
  await symlink(path.join(root, 'real'), path.join(root, 'link'), 'dir');
  await check({ target: 'base', contract: 'base', out: 'link/made', ...options });
  assert.equal((await readBundle(path.join(root, 'real', 'made'))).supported, true);
  await symlink(path.join(root, 'bundle', 'objects'), path.join(root, 'inner'), 'dir');
  await rejects(exportBundle({ bundle: 'bundle', out: 'inner/copy', cwd: root }), 'DESTINATION_INVALID');
  assert.deepEqual(await readdir(path.join(root, 'bundle', 'objects')), ['sha256']);
});

test('approve refuses a contract that misdescribes its invariant', async (t) => {
  const { root, options } = await setup(t, { approved: false });
  const read = await readBundle(path.join(root, 'bundle'));
  const set = new ObjectSet();
  for (const object of read.objects.values()) for (const role of object.roles) set.addBytes(object.bytes, role);
  const contractSha256 = set.addJson({ ...read.contract, post: '0 <= active <= 1' }, 'contract');
  const request = set.addJson({ ...read.request, contractSha256 }, 'request');
  const receipt = set.addJson({ ...read.receipt, requestSha256: request }, 'receipt');
  await writeBundle(path.join(root, 'lying'), { objects: set, roots: { ...read.manifest.roots, contract: contractSha256, request, receipt } });
  await rejects(approve({ bundle: 'lying', reviewer: 'maintainer', confirm: contractSha256, ...options }), 'PROFILE_MISMATCH');
});

test('the export preflight reports home paths and newer token shapes', () => {
  const found = text => privacyPreflight(new Map([[digestObject(text), { bytes: Buffer.from(text) }]])).length > 0;
  for (const text of ['/Us' + 'ers/someone/x', JSON.stringify({ p: 'C:\\Us' + 'ers\\someone\\x' }), 'github_' + 'pat_' + 'A'.repeat(30), 'AS' + 'IA' + 'A'.repeat(16)])
    assert.ok(found(text), text);
  assert.ok(!found('0 <= active <= 5'));
});

test('a file named like an object method is an ordinary source file', async (t) => {
  const { root } = await setup(t, { approved: false });
  await writeFile(path.join(root, 'base', 'constructor'), 'x');
  const target = await resolveTarget('base', { cwd: root });
  assert.equal(target.closure.entries.find(entry => entry.path === 'constructor').role, 'source');
});
