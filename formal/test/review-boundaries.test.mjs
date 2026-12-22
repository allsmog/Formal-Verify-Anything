import test from 'node:test';
import assert from 'node:assert/strict';
import { symlink, mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { assertTrustOutside, recordApproval, recordRevocation, loadTrust } from '../src/review/approvals.mjs';
import { runClaim } from '../src/review/service.mjs';
import { buildContract } from '../src/review/requests.mjs';
import { builtinTarget } from '../src/review/scope.mjs';

test('metadata cannot upgrade a queue check to a program guarantee', () => {
  const target = builtinTarget('queue.base');
  const spec = target.proposedInvariant;
  const contract = buildContract(spec);
  for (const change of [{scope:'program'}, {observations:['latency']}, {assumptions:[]}, {post:'true'}])
    assert.throws(() => runClaim(target, {...contract, ...change}, spec), { code:'CONTRACT_CHANGED' });
  assert.throws(() => runClaim({...target, modelSha256: '0'.repeat(64)}, contract, spec), {code:'SUBJECT_MISMATCH'});
});

test('linked stores and revocation markers never confer authority or overwrite a file', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'trust-test-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const trust = path.join(root,'trust');
  const alias = path.join(root,'alias');
  await mkdir(trust);
  await symlink(trust, alias,'dir');
  assert.throws(() => assertTrustOutside(path.join(alias,'new'), [trust]), {code:'TRUST_IN_CHECKOUT'});
  await assert.rejects(loadTrust(alias), {code:'INVALID_TRUST_STORE'});
  for (const revocationId of ['revoked-id', 'sample'])
    await recordApproval(trust, { repository: 'r', propertyId: 'p', entry: 'e', contractSha256: 'a'.repeat(64), policySha256: 'b'.repeat(64),
      scope: 'model', reviewer: 'maintainer', selfReview: false, issuedAt: '2026-01-01T00:00:00Z', expiresAt: null, revocationId });
  await recordRevocation(trust,'revoked-id');
  await recordRevocation(trust,'revoked-id');
  const sentinel = path.join(root,'keep');
  await writeFile(sentinel, 'unchanged');
  await symlink(sentinel, path.join(trust,'revoked','sample'));
  await assert.rejects(recordRevocation(trust,'sample'));
  assert.equal(await readFile(sentinel,'utf8'),'unchanged');
  await assert.rejects(loadTrust(trust), {code:'INVALID_TRUST_STORE'});
});
