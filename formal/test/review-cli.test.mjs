import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const SHIM = fileURLToPath(new URL('../../bin/fva.mjs', import.meta.url));
const EXAMPLES = fileURLToPath(new URL('../../examples/queue/', import.meta.url));

async function setup(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fva-review-cli-'));
  const trust = await mkdtemp(path.join(os.tmpdir(), 'fva-review-trust-'));
  t.after(async () => { await rm(root, { recursive: true, force: true }); await rm(trust, { recursive: true, force: true }); });
  for (const name of ['base', 'edited', 'weakened', 'restored']) await cp(path.join(EXAMPLES, name), path.join(root, name), { recursive: true });
  const run = (args, { env = {}, script = CLI } = {}) => {
    const result = spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: 'utf8', timeout: 30000,
      env: { ...process.env, FVA_TRUST_DIR: trust, ...env } });
    return { code: result.status, out: result.stdout, err: result.stderr };
  };
  const json = (args, options) => {
    const result = run([...args, '--json'], options);
    const lines = result.out.trim().split('\n');
    assert.equal(lines.length, 1, `single JSON object for ${args.join(' ')}`);
    return { ...result, body: JSON.parse(lines[0]) };
  };
  return { root, trust, run, json };
}

test('demo queue shows the question first, both outcomes and writes nothing', async (t) => {
  const { root, run } = await setup(t);
  const before = await readdir(root);
  const result = run(['demo', 'queue']);
  assert.equal(result.code, 0, result.err);
  const lines = result.out.split('\n');
  assert.equal(lines[0], 'Can job six start while the first five are still running?');
  assert.equal(lines[1], 'No in this model. Visited all 6 reachable counts and 10 enabled transitions.');
  assert.equal(lines[2], 'Assumes a single atomic check and increment. No production scheduler checked.');
  assert.match(result.out, /STALE {3}guard changed from < to <=/);
  assert.match(result.out, /COUNTEREXAMPLE {3}model {3}first violation after action 6/);
  assert.match(result.out, /active {5}0 -> 1 -> 2 -> 3 -> 4 -> 5 -> 6\naction {10}\+ {4}\+ {4}\+ {4}\+ {4}\+ {4}\+/);
  assert.match(result.out, /why {8}the last admission now succeeds at active = 5/);
  assert.match(result.out, /old contract violated/);
  assert.match(result.out, /proposed contract needs review\s+ESTABLISHED but weaker at active = 6/);
  assert.match(result.out, /identical input digests: yes .* distinct run ID: yes/);
  assert.deepEqual(await readdir(root), before);
  const shim = run(['demo', 'queue', '--json'], { script: SHIM });
  assert.equal(shim.code, 0);
  assert.equal(JSON.parse(shim.out).steps.edited.result, 'refuted');
});

test('built-in compare and check follow the exit contract', async (t) => {
  const { run } = await setup(t);
  const stale = run(['compare', 'queue.base', '--against', 'queue.edited']);
  assert.equal(stale.code, 2);
  assert.match(stale.out, /STALE {3}guard changed from < to <=/);
  assert.match(stale.out, /SAME {4}base invariant \(pending\) {2}0 <= active <= 5/);
  assert.match(stale.out, /NEXT {4}check the edited model against the original invariant/);
  assert.equal(run(['compare', 'queue.base', '--against', 'queue.restored']).code, 0);
  const refuted = run(['check', 'queue.edited', '--contract', 'queue.base']);
  assert.equal(refuted.code, 1);
  assert.ok(refuted.out.indexOf('Can job six start') < refuted.out.indexOf('COUNTEREXAMPLE'), 'question before outcome');
  assert.match(refuted.out, /repair {5}restore strict admission, then rerun/);
  assert.match(refuted.out, /open {7}where does the real scheduler reserve a slot atomically\?/);
  assert.match(refuted.out, /FIXTURE_ONLY/);
  assert.equal(run(['check', 'queue.restored', '--contract', 'queue.base']).code, 0);
  assert.equal(run(['check', 'builtin:queue.zero', '--contract', 'builtin:queue.zero']).code, 0);
});

test('directory workflow: check, inspect, compare, approve and gate', async (t) => {
  const { root, trust, run, json } = await setup(t);
  const created = run(['check', 'base', '--contract', 'base', '--out', 'base.bundle']);
  assert.equal(created.code, 0, created.err);
  const inspected = json(['inspect', 'base.bundle']);
  assert.equal(inspected.code, 0);
  assert.equal(inspected.body.version, 'fva.review.cli/1');
  assert.equal(inspected.body.reported.result, 'established');
  assert.equal(inspected.body.admitted, false);
  assert.match(run(['inspect', 'base.bundle']).out, /not rechecked here, not admitted/);

  const stale = run(['compare', 'base.bundle', '--against', 'edited']);
  assert.equal(stale.code, 2);
  assert.match(stale.out, /STALE {3}guard changed from < to <=/);
  const weak = run(['compare', 'base.bundle', '--against', 'weakened']);
  assert.equal(weak.code, 2);
  assert.match(weak.out, /CHANGED proposed invariant {2}0 <= active <= 6 {2}weaker at active = 6/);
  assert.equal(run(['compare', 'base.bundle', '--against', 'restored']).code, 0);

  const contractSha = inspected.body.contract.contractSha256;
  const wrong = run(['approve', 'base.bundle', '--reviewer', 'maintainer', '--confirm', 'a'.repeat(64)]);
  assert.equal(wrong.code, 64);
  assert.match(wrong.err, /CONFIRMATION_MISMATCH/);
  const inside = run(['approve', 'base.bundle', '--reviewer', 'maintainer', '--confirm', contractSha, '--trust-dir', path.join(root, 'base.bundle', 'trust')]);
  assert.equal(inside.code, 64, 'trust store inside the bundle is refused');
  const candidateTrust = run(['gate', '--base', 'base.bundle', '--head', 'restored', '--trust-dir', path.join(root, 'restored', '.trust')]);
  assert.equal(candidateTrust.code, 64, 'trust store inside the candidate checkout is refused');
  assert.match(candidateTrust.err, /TRUST_IN_CHECKOUT/);
  const approved = json(['approve', 'base.bundle', '--reviewer', 'maintainer', '--confirm', contractSha, '--self-review']);
  assert.equal(approved.code, 0, approved.out);

  const fail = json(['gate', '--base', 'base.bundle', '--head', 'edited']);
  assert.equal(fail.code, 1);
  assert.equal(fail.body.aggregate.decision, 'fail');
  const pass = json(['gate', '--base', 'base.bundle', '--head', 'restored']);
  assert.equal(pass.code, 0, JSON.stringify(pass.body.rows[0].view.reasons));
  assert.equal(pass.body.aggregate.decision, 'pass');
  assert.ok(pass.body.rows[0].view.reasons.includes('SELF_REVIEW'));
  const weakened = json(['gate', '--base', 'base.bundle', '--head', 'weakened']);
  assert.equal(weakened.code, 1, 'a new optional claim cannot hide the failed base claim');
  assert.equal(weakened.body.rows[1].view.result, 'established');
  assert.equal(weakened.body.rows[1].view.review, 'pending');
  const text = run(['gate', '--base', 'base.bundle', '--head', 'weakened']);
  assert.match(text.out, /MERGE DECISION {4}FAIL/);
  const scheduler = json(['gate', '--base', 'base.bundle', '--head', 'restored', '--scope', 'program']);
  assert.equal(scheduler.code, 2, 'model evidence cannot pass a program-scope gate');
  assert.ok(scheduler.body.rows[0].view.reasons.includes('SCOPE_MISMATCH'));

  const revocation = approved.body.approval.revocationId;
  assert.equal(run(['revoke', '--revocation-id', revocation]).code, 0);
  const revoked = json(['gate', '--base', 'base.bundle', '--head', 'restored']);
  assert.equal(revoked.code, 2);
  assert.ok(revoked.body.rows[0].view.reasons.includes('APPROVAL_REVOKED'));
  assert.ok(trust.length > 0);
});

test('check with a proposal reports both rows and its bundle replays and exports', async (t) => {
  const { run, json } = await setup(t);
  assert.equal(run(['check', 'base', '--contract', 'base', '--out', 'base.bundle']).code, 0);
  const result = run(['check', 'weakened', '--contract', 'base.bundle', '--out', 'weak.bundle']);
  assert.equal(result.code, 1);
  assert.match(result.out, /old contract {19}violated/);
  assert.match(result.out, /proposed contract needs review 0 <= active <= 6 {2}weaker at active = 6 {2}draft result established/);
  assert.match(result.out, /history {4}stored result established is stale; guard changed from < to <=/);
  const shown = json(['inspect', 'weak.bundle']);
  assert.equal(shown.body.proposal.status, 'weaker');
  const plan = run(['replay', 'weak.bundle', '--profile', 'finite-local']);
  assert.equal(plan.code, 2);
  assert.match(plan.out, /NOT RUN/);
  const fresh = json(['replay', 'weak.bundle', '--profile', 'finite-local', '--execute']);
  assert.equal(fresh.code, 1);
  assert.equal(fresh.body.replay, 'same-engine');
  assert.equal(run(['export', 'weak.bundle', '--out', 'weak.export']).code, 0);
  assert.equal(run(['export', 'weak.bundle', '--out', 'weak.export']).code, 64);
  const explained = run(['explain', 'weak.bundle', '--against', 'restored']);
  assert.equal(explained.code, 0);
  assert.match(explained.out, /reason {5}UNVERIFIED_IMPORT/);
});

test('tampered or hostile bundles are refused with typed errors and sanitized output', async (t) => {
  const { root, run, json } = await setup(t);
  assert.equal(run(['check', 'edited', '--contract', 'base', '--out', 'b']).code, 1);
  const manifestFile = path.join(root, 'b', 'manifest.json');
  const original = await readFile(manifestFile, 'utf8');
  await writeFile(manifestFile, original.replace('"derivation":"check"', '"derivation":"check","note":"\\u001b[31mtrust me"'));
  const bad = json(['inspect', 'b']);
  assert.equal(bad.code, 64);
  assert.equal(bad.body.error.code, 'UNKNOWN_FIELD');
  const text = run(['inspect', 'b']);
  assert.equal(text.code, 64);
  assert.ok(!text.err.includes('\u001b'), 'no escape sequences reach the terminal');
  await writeFile(manifestFile, original);
  assert.equal(run(['inspect', 'b']).code, 0);
  assert.equal(run(['inspect', 'missing-bundle']).code, 64);
  assert.equal(run(['replay', 'b', '--profile', 'docker', '--execute']).code, 64);
});

test('doctor is scoped to the task and never needs Lean for inspection', async (t) => {
  const { json, run } = await setup(t);
  const inspectReady = json(['doctor', '--task', 'inspect'], { env: { PATH: '' } });
  assert.equal(inspectReady.code, 0);
  assert.equal(inspectReady.body.status, 'READY');
  assert.equal(json(['doctor', '--task', 'check'], { env: { PATH: '' } }).code, 0);
  const lean = json(['doctor', '--task', 'lean'], { env: { PATH: '' } });
  assert.equal(lean.code, 2);
  assert.deepEqual(lean.body.missing, ['lean on PATH', 'lake on PATH']);
  assert.match(run(['doctor', '--task', 'lean'], { env: { PATH: '' } }).out, /lake is needed only for Lean proof verification/);
  assert.equal(run(['doctor', '--task', 'everything']).code, 64);
});

test('invalid invocations exit 64 and help is available', async (t) => {
  const { run, json } = await setup(t);
  for (const args of [['demo', 'other'], ['compare', 'queue.base'], ['check', 'queue.edited'], ['inspect'],
    ['check', 'queue.edited', '--contract', 'queue.base', '--contract', 'queue.base'], ['check', 'queue.edited', '--contract', 'queue.base', '--unknown', 'x'],
    ['export', 'x'], ['gate', '--base', 'queue.base'], ['check', 'queue.edited', '--contract', 'queue.base', '--scope', 'galaxy']]) {
    assert.equal(run(args).code, 64, args.join(' '));
  }
  const body = json(['compare', 'queue.base']).body;
  assert.equal(body.error.code, 'INVALID_ARGUMENT');
  assert.equal(run(['inspect', '--help']).code, 0);
  assert.match(run(['help', 'review']).out, /Review commands/);
});

test('compare preserves both base metadata and historical receipt identity', async t => {
  const { json, run } = await setup(t);
  const created = json(['check', 'queue.edited', '--contract', 'queue.base', '--out', 'historical']);
  assert.equal(created.code, 1);
  const args = ['compare', 'historical', '--against', 'queue.restored'];
  const result = json(args);
  assert.equal(result.code, 2);
  assert.equal(result.body.base.label, 'historical');
  assert.equal(result.body.base.kind, 'bundle');
  assert.equal(result.body.base.historicalResult, 'refuted');
  assert.equal(result.body.base.receiptSha256, created.body.base.receiptSha256);
  assert.equal(result.body.base.contractSha256, created.body.base.contractSha256);
  assert.equal(result.body.base.review, 'pending');
  assert.match(run(args).out, /historical \(bundle, historically refuted\)/);
  assert.doesNotMatch(run(['compare', 'queue.base', '--against', 'queue.edited']).out, /undefined/);
});
