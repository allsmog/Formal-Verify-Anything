// Offline tests for the read-only Anneal postflight check. No process is spawned.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { main, parseArgs, postflight } from '../scripts/anneal-postflight.mjs';
import { LOCK_NAME, RUN_KIND } from '../../workers/anneal-linux/run.mjs';

const h = (s) => createHash('sha256').update(s).digest('hex');
const RUN_ID = 'r-postflight-0001';
const INPUTS = h('inputs');
const LOGS = { 'verify.stdout': 'verified\n', 'verify.stderr': '', 'inspect.stdout': '{"ok":true}', 'inspect.stderr': 'warn\n' };
const OUT = { 'receipt.json': '{"r":1}', 'capture/capture.json': '{"c":1}' };

function makeRecord(overrides = {}) {
  const artifacts = Object.keys(OUT).sort().map((p) => ({ path: p, sha256: h(OUT[p]), bytes: Buffer.byteLength(OUT[p]) }));
  const stage = (name) => ({
    stage: name, exitCode: 0, signal: null, stopped: null, spawnError: null, wallMs: 5,
    stdoutSha256: h(LOGS[`${name}.stdout`]), stderrSha256: h(LOGS[`${name}.stderr`]),
    stdoutBytes: Buffer.byteLength(LOGS[`${name}.stdout`]), stderrBytes: Buffer.byteLength(LOGS[`${name}.stderr`]), stderrTail: '',
  });
  const journal = [
    { seq: 0, runId: RUN_ID, state: 'planned' },
    { seq: 1, runId: RUN_ID, state: 'authorized', actor: 'supervisor', inputsSha256: INPUTS },
    ...['running', 'collected', 'checked', 'recorded'].map((state, i) => ({ seq: i + 2, runId: RUN_ID, state, actor: 'supervisor', inputsSha256: null })),
  ];
  return {
    kind: RUN_KIND, status: 'recorded', runId: RUN_ID, workerId: 'w-1', variant: false,
    configSha256: h('config'), inputsSha256: INPUTS, inputsUnchanged: true,
    host: { platform: 'linux', arch: 'x64', glibc: '2.35' },
    journal, stages: [stage('verify'), stage('inspect')],
    receipt: { sha256: h(OUT['receipt.json']), decision: 'hold', blockers: [] },
    artifacts, artifactProblems: [],
    artifactsSha256: h(Buffer.from(JSON.stringify(artifacts.map((f) => [f.path, f.sha256, f.bytes])))),
    diagnosis: { finding: 'native-run-completed', receiptStatus: 'selected_unit_verified', notes: [], wording: 'inspection completed', promotable: false },
    outcome: { outcome: 'incomplete', reasons: ['no trusted supervisor manifest with host identity'], promotable: false },
    qualification: 'none', promotable: false,
    ...overrides,
  };
}

async function makeRun(t, { record = makeRecord(), recordText } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fva-postflight-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runDir = path.join(root, RUN_ID);
  await mkdir(path.join(runDir, 'out', 'capture'), { recursive: true });
  await mkdir(path.join(runDir, 'logs'));
  for (const [p, body] of Object.entries(OUT)) await writeFile(path.join(runDir, 'out', ...p.split('/')), body);
  for (const [p, body] of Object.entries(LOGS)) await writeFile(path.join(runDir, 'logs', p), body);
  await writeFile(path.join(runDir, 'record.json'), recordText ?? `${JSON.stringify(record, null, 2)}\n`);
  return { root, runDir };
}

const codes = (r) => r.findings.map((f) => f.code);

test('consistent run directory is reported consistent without any success or trust claim', async (t) => {
  const { runDir } = await makeRun(t);
  const r = await postflight({ runDir, expectedRunId: RUN_ID });
  assert.equal(r.decision, 'consistent', JSON.stringify(r.findings));
  assert.equal(r.checked.logs, 4);
  assert.equal(r.checked.artifacts, 2);
  assert.equal(r.nativeSuccessClaimed, false);
  assert.equal(r.proofClaimed, false);
  assert.equal(r.commandsRun, false);
  assert.equal(r.admissible, false);
  assert.equal(r.promotable, false);
  assert.equal(r.qualification, 'none');
  assert.equal(r.retainedAudit.performed, false);
  assert.ok(r.limitations.some((l) => l.includes('not signed')));
  assert.ok(r.limitations.some((l) => l.includes('retained audit not performed')));
});

test('altered artifact, log and receipt bytes are rejected', async (t) => {
  const { runDir } = await makeRun(t);
  await writeFile(path.join(runDir, 'out', 'capture', 'capture.json'), '{"c":2}');
  await writeFile(path.join(runDir, 'logs', 'verify.stdout'), 'tampered\n');
  await writeFile(path.join(runDir, 'out', 'receipt.json'), '{"r":2}');
  const r = await postflight({ runDir });
  assert.equal(r.decision, 'reject');
  for (const c of ['artifact-mismatch', 'log-mismatch', 'receipt-mismatch']) assert.ok(codes(r).includes(c), c);
});

test('unlisted, missing and linked content is rejected', async (t) => {
  const { runDir } = await makeRun(t);
  await writeFile(path.join(runDir, 'out', 'extra.txt'), 'x');
  await writeFile(path.join(runDir, 'notes.txt'), 'x');
  await rm(path.join(runDir, 'logs', 'inspect.stderr'));
  await symlink('/etc/hosts', path.join(runDir, 'out', 'link'));
  const r = await postflight({ runDir });
  assert.equal(r.decision, 'reject');
  for (const c of ['unlisted-content', 'log-missing', 'symlink-refused']) assert.ok(codes(r).includes(c), c);
});

test('mismatched record fields are rejected', async (t) => {
  const record = makeRecord({ runId: 'r-someone-else', promotable: true, host: { platform: 'darwin', arch: 'arm64', glibc: null } });
  const { runDir } = await makeRun(t, { record });
  const r = await postflight({ runDir });
  for (const c of ['record-run-id-mismatch', 'record-trust-elevated', 'host-not-admitted']) assert.ok(codes(r).includes(c), c);
});

test('nested summaries cannot carry trust or unknown fields', async (t) => {
  const base = makeRecord();
  const cases = [
    [{ diagnosis: { ...base.diagnosis, promotable: true } }, 'record-trust-elevated'],
    [{ diagnosis: { ...base.diagnosis, verified: true } }, 'diagnosis-malformed'],
    [{ diagnosis: { notes: [] } }, 'diagnosis-malformed'],
    [{ diagnosis: { ...base.diagnosis, finding: 'proved' } }, 'diagnosis-malformed'],
    [{ diagnosis: { ...base.diagnosis, wording: 'verified by FVA' } }, 'record-trust-elevated'],
    [{ diagnosis: { ...base.diagnosis, receiptStatus: 'proof_failed' } }, 'diagnosis-inconsistent'],
    [{ variant: true, outcome: null }, 'diagnosis-malformed'],
    [{ variant: true }, 'outcome-malformed'],
    [{ outcome: null }, 'outcome-malformed'],
    [{ outcome: { ...base.outcome, outcome: 'candidate-awaiting-base-b' } }, 'record-trust-elevated'],
    [{ outcome: { ...base.outcome, promotable: true } }, 'record-trust-elevated'],
    [{ outcome: { ...base.outcome, qualification: 'qualified' } }, 'outcome-malformed'],
    [{ receipt: { ...base.receipt, admissible: true } }, 'receipt-record-malformed'],
    [{ receipt: { sha256: base.receipt.sha256, blockers: [] } }, 'receipt-record-malformed'],
    [{ stages: base.stages.map((s) => ({ ...s, passed: true })) }, 'stages-malformed'],
  ];
  for (const [change, code] of cases) {
    const { runDir } = await makeRun(t, { record: makeRecord(change) });
    const r = await postflight({ runDir });
    assert.equal(r.decision, 'reject', JSON.stringify(change));
    assert.ok(codes(r).includes(code), `${code}: ${codes(r).join()}`);
  }
  const held = { ...base.diagnosis, finding: 'native-not-verified', receiptStatus: 'error', wording: 'external claim not established' };
  const { runDir } = await makeRun(t, { record: makeRecord({ diagnosis: held }) });
  const r = await postflight({ runDir });
  assert.equal(r.decision, 'hold');
  assert.deepEqual(codes(r), ['native-run-not-completed']);
});

test('artifact list digest and journal inconsistencies are rejected', async (t) => {
  const rec = makeRecord();
  rec.artifactsSha256 = h('other');
  rec.journal[1].inputsSha256 = h('other-inputs');
  rec.journal[5].state = 'checked';
  const { runDir } = await makeRun(t, { record: rec });
  const r = await postflight({ runDir });
  assert.ok(codes(r).includes('artifacts-digest-mismatch'));
  assert.ok(codes(r).includes('journal-transition'));
});

test('recorded status without inputs unchanged is rejected', async (t) => {
  const { runDir } = await makeRun(t, { record: makeRecord({ inputsUnchanged: false }) });
  assert.ok(codes(await postflight({ runDir })).includes('recorded-status-inconsistent'));
});

test('ambiguous records are rejected: duplicate keys, duplicate paths, unknown fields', async (t) => {
  const dup = `{"kind":"${RUN_KIND}","kind":"${RUN_KIND}"}`;
  const a = await makeRun(t, { recordText: dup });
  assert.deepEqual(codes(await postflight({ runDir: a.runDir })), ['record-ambiguous']);

  const rec = makeRecord({ extra: 1 });
  rec.artifacts = [rec.artifacts[0], rec.artifacts[0]];
  const b = await makeRun(t, { record: rec });
  const r = await postflight({ runDir: b.runDir });
  assert.ok(codes(r).includes('record-unexpected-field'));
  assert.ok(codes(r).includes('ambiguous-artifact'));
});

test('stale records, stale locks and late modifications are rejected', async (t) => {
  const { root, runDir } = await makeRun(t);
  const old = new Date(Date.now() - 3600_000);
  await utimes(path.join(runDir, 'record.json'), old, old);
  await writeFile(path.join(root, LOCK_NAME), `${RUN_ID}\n`);
  const r = await postflight({ runDir, maxAgeMs: 60_000 });
  for (const c of ['stale-record', 'stale-lock', 'modified-after-record']) assert.ok(codes(r).includes(c), c);
});

test('missing record, bad run id and unsafe filenames are rejected', async (t) => {
  const { root, runDir } = await makeRun(t);
  assert.ok(codes(await postflight({ runDir, expectedRunId: 'r-other-000001' })).includes('run-id-mismatch'));
  assert.ok(codes(await postflight({ runDir: path.join(root, 'BAD ID') })).includes('run-id-invalid'));
  assert.ok(codes(await postflight({ runDir: 'relative/r-postflight-0001' })).includes('run-dir-invalid'));
  await writeFile(path.join(runDir, 'out', 'bad\nname'), 'x');
  assert.ok(codes(await postflight({ runDir })).includes('unsafe-filename'));
  await rm(path.join(runDir, 'record.json'));
  assert.ok(codes(await postflight({ runDir })).includes('record-missing'));
});

test('strict retained audit runs with an inventory and never elevates trust', async (t) => {
  const { root, runDir } = await makeRun(t);
  const inventory = path.join(root, 'inventory.json');
  await writeFile(inventory, JSON.stringify({ kind: 'fva.anneal.inventory/1', files: [] }));
  const r = await postflight({ runDir, inventory });
  assert.equal(r.retainedAudit.performed, true);
  assert.equal(r.retainedAudit.admissible, false);
  assert.notEqual(r.decision, 'consistent');
  assert.ok(!r.limitations.some((l) => l.includes('retained audit not performed')));
});

test('cli parses arguments strictly and maps decisions to exit codes', async (t) => {
  assert.ok(parseArgs([]).error);
  assert.ok(parseArgs(['--run-dir']).error);
  assert.ok(parseArgs(['--run-dir', '/a', '--run-dir', '/b']).error);
  assert.ok(parseArgs(['--run-dir', '/a', '--max-age-seconds', '-1']).error);
  assert.ok(parseArgs(['--exec', 'x']).error);
  assert.equal(parseArgs(['--run-dir', '/a', '--max-age-seconds', '5']).opts.maxAgeMs, 5000);
  const { runDir } = await makeRun(t);
  let out = '';
  const code = await main(['--run-dir', runDir], { stdout: { write: (s) => { out += s; } }, stderr: { write() {} } });
  assert.equal(code, 0);
  assert.equal(JSON.parse(out).decision, 'consistent');
  await writeFile(path.join(runDir, 'logs', 'verify.stderr'), 'x');
  assert.equal(await main(['--run-dir', runDir], { stdout: { write() {} }, stderr: { write() {} } }), 2);
});

test('stage failure stays on hold even when all retained hashes agree', async (t) => {
  const record = makeRecord();
  record.stages[0].exitCode = 1;
  Object.assign(record.diagnosis, { finding: 'native-not-verified', receiptStatus: 'error', wording: 'external claim not established' });
  const { runDir } = await makeRun(t, { record });
  const result = await postflight({ runDir });
  assert.equal(result.decision, 'hold');
  assert.ok(codes(result).includes('stage-did-not-pass'));
  assert.equal(result.promotable, false);
});

test('a recorded stage cannot have a signal, a missing exit or a timeout', async (t) => {
  for (const fields of [{ signal: 'SIGTERM' }, { exitCode: null }, { stopped: 'timed_out' }, { exitCode: '0' }]) {
    const record = makeRecord();
    Object.assign(record.stages[1], fields);
    const { runDir } = await makeRun(t, { record });
    assert.equal((await postflight({ runDir })).decision, 'reject');
  }
});

test('a separately pinned record digest detects a self-consistent substitution', async (t) => {
  const { runDir } = await makeRun(t);
  const first = await postflight({ runDir });
  const expectedDigest = first.checked.recordSha256;
  assert.equal((await postflight({ runDir, expectedDigest })).decision, 'consistent');
  await writeFile(path.join(runDir, 'record.json'), JSON.stringify(makeRecord({ workerId: 'another-worker' })));
  const changed = await postflight({ runDir, expectedDigest });
  assert.equal(changed.decision, 'reject');
  assert.ok(codes(changed).includes('record-pin-mismatch'));
});
