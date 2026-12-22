import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assessReceiptBytes, inspectAnneal } from '../src/providers/anneal/read.mjs';
import { auditRetained, INVENTORY_KIND } from '../src/providers/anneal/inspect.mjs';
import { SCALAR_ARGV, checkEditVariant, planScalarPilot } from '../src/providers/anneal/plan.mjs';
import { ANNEAL_PINS, SCALAR_FIXTURE } from '../src/providers/anneal/schema.mjs';
import { LOCK_KIND, checkProvisioningLock, compareWorkerReport } from '../../workers/anneal/pins.mjs';
import { classifyBaseRun } from '../../workers/anneal/scalar/outcome.mjs';
import { evaluateEditControl } from '../../workers/anneal/controls/edit-control.mjs';
import { compareCleanRuns } from '../../workers/anneal/replay.mjs';
import { CORRESPONDENCE_KIND, assessCorrespondence } from '../../workers/anneal/reference/correspondence.mjs';
import {
  REQUIRED_CONTROLS, buildChildEnvironment, checkExecutionProfile, createFrameReader, createJournal, validateArgv,
} from '../../workers/supervisor/controls.mjs';

const fixturePath = fileURLToPath(new URL('./fixtures/anneal/receipt.json', import.meta.url));
const h = (s) => createHash('sha256').update(s).digest('hex');
// Synthetic text in the shape Lean prints when the edited return fails the scalar audit.
const diag = (line, column, data) => JSON.stringify({ fileName: '/in/Proof.lean', severity: 'error', pos: { line, column }, data });
const scalarAuditFailure = () => ({
  status: 'proof_failed', phase: 'audit', schema_version: 3, taint_reasons: [],
  detail: ['Lean exited with status 1: stdout:',
    diag(20, 56, 'Type mismatch execProg (entryProgForBody Captured.program 0) outcome = Spec.expectedReturn'),
    diag(18, 8, 'Not a definitional equality: TerminalOut.returned (BitVec.ofNat 128 1) Spec.expectedReturn'),
  ].join('\n'),
});
const baseInputs = () => Object.entries(SCALAR_FIXTURE.inputs).map(([name, sha256]) => ({ name, sha256, root: '/input' }));
const variantInputs = () => baseInputs().map((x) => (x.name === 'lib.rs' ? { ...x, sha256: SCALAR_FIXTURE.variantLibRs } : x));
const reasonCodes = (plan) => plan.reasons.map((r) => r.code);

test('scalar plan resolves pinned inputs, budgets and inert argv without executing', () => {
  const plan = planScalarPilot({ inputs: baseInputs() });
  assert.equal(plan.status, 'planned');
  assert.equal(plan.pin.revision, ANNEAL_PINS.research.revision);
  assert.equal(plan.budget.wallSeconds, 1800);
  assert.equal(plan.budget.network, 'disabled');
  assert.equal(plan.execution.performed, false);
  assert.equal(plan.linuxVerification, 'unqualified');
  for (const flag of ['--unknown-fields', 'deny', '--require-exact-artifacts', '--require-untainted', '--require-containment']) {
    assert.ok(plan.argv.inspect.includes(flag), flag);
  }
  assert.deepEqual(plan.stages.map((s) => s.id), ['base-a', 'one-byte-edit', 'behavior-control', 'proof-control', 'base-b', 'correspondence']);
  assert.equal(planScalarPilot({ inputs: variantInputs(), variant: true }).status, 'planned');
});

test('scalar plan refuses different roots, missing files, wrong profile, target and revision', () => {
  const wrongDigest = baseInputs().map((x) => (x.name === 'Spec.lean' ? { ...x, sha256: h('edited spec') } : x));
  assert.ok(reasonCodes(planScalarPilot({ inputs: wrongDigest })).includes('input-digest-mismatch'));
  assert.ok(reasonCodes(planScalarPilot({ inputs: baseInputs().filter((x) => x.name !== 'Proof.lean') })).includes('missing-file'));
  assert.ok(reasonCodes(planScalarPilot({ inputs: baseInputs().map((x) => ({ ...x, root: '/home/user' })) })).includes('different-root'));
  assert.ok(reasonCodes(planScalarPilot({ inputs: [...baseInputs(), { name: 'build.rs', sha256: h('b'), root: '/input' }] })).includes('unexpected-input'));
  assert.ok(reasonCodes(planScalarPilot({ inputs: baseInputs(), profile: { os: 'darwin', arch: 'aarch64' } })).includes('wrong-profile'));
  const target = planScalarPilot({ inputs: baseInputs(), profile: { ...planScalarPilot({ inputs: baseInputs() }).profile, target: 'aarch64-apple-darwin' } });
  assert.deepEqual(reasonCodes(target), ['unsupported-target']);
  assert.ok(reasonCodes(planScalarPilot({ inputs: baseInputs(), revision: ANNEAL_PINS.observedLater.revision })).includes('unqualified-revision'));
  assert.equal(planScalarPilot({ inputs: variantInputs() }).status, 'refused', 'variant inputs are not base inputs');
  assert.equal(checkEditVariant(baseInputs(), wrongDigest.map((x) => (x.name === 'lib.rs' ? { ...x, sha256: SCALAR_FIXTURE.variantLibRs } : x))).ok, false);
  assert.equal(checkEditVariant(baseInputs(), variantInputs()).ok, true);
});

function lock() {
  return {
    kind: LOCK_KIND,
    revision: ANNEAL_PINS.research.revision,
    leanToolchain: ANNEAL_PINS.research.leanToolchain,
    image: `sha256:${h('synthetic image')}`,
    platform: 'x86_64-linux-gnu',
    rustToolchainEpoch: 'synthetic-epoch-1',
    archiveSha256: h('synthetic archive'),
    semanticEpochs: { mir_ast: 1, mir_semantics: 1 },
    executables: { 'cargo-anneal': h('ca'), 'anneal-audit': h('aa'), lean: h('lean') },
    compilerBuildIds: { rustc: 'synthetic-build-1' },
    systemLibraries: [{ name: 'libc.so.6', sha256: h('libc') }],
    sandboxProbe: { status: 'passed', sha256: h('probe') },
  };
}

test('provisioning lock is exact and a worker report may not substitute anything', () => {
  assert.deepEqual(checkProvisioningLock(lock()), { ok: true, problems: [] });
  assert.equal(compareWorkerReport(lock(), structuredClone(lock())).ok, true);

  const swapped = structuredClone(lock());
  swapped.leanToolchain = 'leanprover/lean4:v4.24.0';
  const s = compareWorkerReport(lock(), swapped);
  assert.equal(s.ok, false);
  assert.deepEqual(s.substitutions.map((x) => x.field), ['leanToolchain']);

  const extra = structuredClone(lock());
  extra.executables.cargo = h('cargo');
  assert.deepEqual(compareWorkerReport(lock(), extra).extra, ['executables.cargo']);
  const missing = structuredClone(lock());
  delete missing.semanticEpochs.mir_ast;
  assert.deepEqual(compareWorkerReport(lock(), missing).missing, ['semanticEpochs.mir_ast']);

  const floating = { ...lock(), image: 'anneal:latest', rustToolchainEpoch: 'nightly', revision: 'main' };
  const codes = checkProvisioningLock(floating).problems.map((p) => p.code);
  for (const c of ['image-not-digest-pinned', 'unresolved-pin', 'unpinned-revision']) assert.ok(codes.includes(c), c);
  assert.equal(compareWorkerReport(floating, floating).refused, 'lock-not-approved');
  const placeholder = { ...lock(), archiveSha256: '0'.repeat(64) };
  assert.equal(checkProvisioningLock(placeholder).ok, false);
  const later = { ...lock(), revision: ANNEAL_PINS.observedLater.revision };
  assert.ok(checkProvisioningLock(later).problems.some((p) => p.code === 'requires-separate-qualification'));
});

const goodProfile = () => ({
  controls: Object.fromEntries(REQUIRED_CONTROLS.map((c) => [c, true])),
  budget: { wallSeconds: 1800, memoryBytes: 16 * 1024 ** 3, cores: 4, scratchBytes: 20 * 1024 ** 3, processes: 256 },
  executables: [{ path: '/opt/anneal/bin/cargo-anneal', sha256: h('ca') }],
});

test('supervisor: empty allowlisted environment, required controls and direct argv', () => {
  const { env, refused } = buildChildEnvironment({
    allow: ['PATH', 'LANG', 'GITHUB_TOKEN', 'HOME', 'SSH_AUTH_SOCK'],
    inherit: { PATH: '/usr/bin', LANG: 'C.UTF-8', GITHUB_TOKEN: 'synthetic', HOME: '/Users/someone', SSH_AUTH_SOCK: '/tmp/s', OTHER: 'x' },
    fixed: { TZ: 'UTC', ANTHROPIC_API_KEY: 'synthetic' },
  });
  assert.deepEqual(env, { TZ: 'UTC', PATH: '/usr/bin', LANG: 'C.UTF-8' });
  assert.deepEqual(refused.map((r) => r.name).sort(), ['ANTHROPIC_API_KEY', 'GITHUB_TOKEN', 'HOME', 'SSH_AUTH_SOCK']);

  assert.equal(checkExecutionProfile(goodProfile()).ok, true);
  const noNet = goodProfile();
  delete noNet.controls.networkDisabled;
  const r = checkExecutionProfile(noNet);
  assert.equal(r.ok, false);
  assert.equal(r.promotable, false);
  assert.deepEqual(r.missing, ['networkDisabled']);
  const big = goodProfile();
  big.budget.memoryBytes *= 2;
  assert.deepEqual(checkExecutionProfile(big).violations, [{ code: 'over-ceiling', key: 'memoryBytes' }]);

  assert.equal(validateArgv([...SCALAR_ARGV.verify], ['cargo-anneal']).ok, true);
  assert.equal(validateArgv([...SCALAR_ARGV.audit], ['anneal-audit']).ok, false, 'unresolved Lean path placeholder');
  assert.equal(validateArgv('cargo-anneal verify', ['cargo-anneal']).ok, false);
  assert.equal(validateArgv(['sh', '-c', 'x'], ['cargo-anneal']).ok, false);
});

test('supervisor journal: only the supervisor commits and cancellation invalidates late success', () => {
  const j = createJournal('run-1');
  for (const s of ['authorized', 'running', 'collected', 'checked']) assert.equal(j.advance(s).ok, true, s);
  assert.equal(j.advance('recorded', { actor: 'worker' }).ok, false);
  assert.equal(j.advance('recorded', { actor: 'supervisor', inputsSha256: h('in') }).ok, true);
  assert.equal(j.terminal, true);
  assert.equal(j.cancel(), 'gone');

  const c = createJournal('run-2');
  c.advance('authorized');
  c.advance('running');
  assert.equal(c.cancel(), 'stopping');
  assert.equal(c.advance('collected').ok, false, 'late success after cancel');
  assert.equal(c.cancel(), 'gone', 'repeated cancel is harmless');
  assert.equal(c.state, 'cancelled');
  assert.equal(createJournal('run-3').advance('running').ok, false, 'cannot skip authorization');
  const f = createJournal('run-4');
  assert.equal(f.fail('timed_out', { actor: 'worker' }).ok, false);
  assert.equal(f.fail('timed_out', { actor: 'supervisor' }).ok, true);
  assert.deepEqual(f.entries.map((e) => e.seq), [0, 1]);
});

test('supervisor frames: sequence, identity, duplicates, size and terminal rules', () => {
  const frame = (seq, event, extra = '') => `{"protocol":"fva.worker/1","id":"run-17","seq":${seq},"event":"${event}","payload":{}${extra}}`;
  const ok = createFrameReader({ id: 'run-17' });
  assert.equal(ok.accept(frame(0, 'describe')).ok, true);
  assert.equal(ok.accept(Buffer.from(frame(1, 'progress'))).ok, true);
  assert.equal(ok.accept(frame(2, 'result')).ok, true);
  assert.equal(ok.accept(frame(3, 'progress')).code, 'extra-terminal-frame');

  const gap = createFrameReader({ id: 'run-17' });
  assert.equal(gap.accept(frame(1, 'describe')).code, 'sequence-gap');
  assert.equal(gap.accept(frame(0, 'describe')).code, 'stream-poisoned');

  const cases = [
    [frame(0, 'describe', ',"seq":0'), 'duplicate-field'],
    [frame(0, 'describe', ',"extra":1'), 'unknown-field'],
    [frame(0, 'describe').replace('run-17', 'run-18'), 'wrong-id'],
    [frame(0, 'shell'), 'unknown-event'],
    [frame(0, 'describe').replace('fva.worker/1', 'fva.worker/2'), 'wrong-protocol'],
    [Buffer.from([0x7b, 0xff, 0x7d]), 'malformed-frame'],
    ['x'.repeat(64), 'frame-too-large'],
  ];
  for (const [input, code] of cases) {
    assert.equal(createFrameReader({ id: 'run-17', maxFrameBytes: 63 + (code === 'frame-too-large' ? 0 : 1000) }).accept(input).code, code, code);
  }
});

test('base run classification: upstream fixture is not qualified, incomplete runs stay incomplete', async (t) => {
  const empty = await mkdtemp(path.join(os.tmpdir(), 'fva-anneal-run-'));
  t.after(() => rm(empty, { recursive: true, force: true }));
  const retainedAudit = await auditRetained({ receiptPath: fixturePath, artifactsRoot: empty, inventory: { kind: INVENTORY_KIND, files: [] } });
  const complete = {
    journalState: 'recorded',
    provisioning: { ok: true },
    supervisorManifest: { signed: true, hostIdentitySha256: h('synthetic host') },
    nativeInspect: { exitCode: 0, policyViolations: [] },
    retainedAudit,
  };
  const r = classifyBaseRun(complete);
  assert.equal(r.outcome, 'not-qualified');
  for (const code of ['placeholder-digest', 'unreviewed-feature', 'mir-profile-unsupported', 'root-not-zero', 'missing-bytes']) {
    assert.ok(r.reasons.includes(code), code);
  }
  assert.equal(r.promotable, false);
  assert.equal(classifyBaseRun({ ...complete, journalState: 'running' }).outcome, 'incomplete');
  assert.equal(classifyBaseRun({ ...complete, supervisorManifest: { signed: false } }).outcome, 'incomplete');

  const residual = {
    kind: 'fva.anneal.retained-audit/1',
    blockers: ['host-identity-absent', 'producer-pin-unknown', 'not-replayed', 'retained-bytes-unverified', 'correspondence-unaudited'],
    receipt: { decoded: { claim: { status: 'selected_unit_verified', roots: ['zero'], expected: 'Expected.claim' } } },
  };
  const candidate = classifyBaseRun({ ...complete, retainedAudit: residual });
  assert.equal(candidate.outcome, 'candidate-awaiting-base-b');
  assert.equal(candidate.promotable, false);
  assert.equal(candidate.wording, 'inspection completed');

  for (const policyViolations of [null, undefined, 0, 'none', ['kernel policy']]) {
    const r2 = classifyBaseRun({ ...complete, retainedAudit: residual, nativeInspect: { exitCode: 0, policyViolations } });
    assert.equal(r2.outcome, 'incomplete', JSON.stringify(policyViolations));
  }

  const blocked = classifyBaseRun({ upstreamBlocker: { stage: 'capture', message: 'synthetic blocker', evidenceSha256: h('log') } });
  assert.equal(blocked.outcome, 'upstream-blocker');
  assert.equal(classifyBaseRun({ upstreamBlocker: { stage: 'capture' } }).outcome, 'incomplete');
});

test('edit control: stale first, and a fresh result can never certify zero on the changed return', () => {
  const behavior = {
    base: { compiled: true, captured: true, observed: '0' },
    variant: { compiled: true, captured: true, observed: '1' },
  };
  const oldEvidence = { subject: SCALAR_FIXTURE.inputs };
  const proofFailed = scalarAuditFailure();
  const good = evaluateEditControl({ base: baseInputs(), variant: variantInputs(), oldEvidence, freshResult: proofFailed, behavior });
  assert.equal(good.control, 'expected-rejection-observed');
  assert.equal(good.stale, true);
  assert.deepEqual(good.changedInputs, ['lib.rs']);
  assert.deepEqual(good.steps.slice(0, 2), ['variant-shape', 'stale-check']);
  assert.equal(good.promotable, false);

  const passed = evaluateEditControl({ base: baseInputs(), variant: variantInputs(), oldEvidence, freshResult: { status: 'selected_unit_verified' }, behavior });
  assert.equal(passed.control, 'failed');
  assert.equal(passed.certifiesZeroOnVariant, true);

  const exitOnly = evaluateEditControl({ base: baseInputs(), variant: variantInputs(), oldEvidence, freshResult: { status: 'error', exitCode: 1 }, behavior });
  assert.equal(exitOnly.proofControl, 'inconclusive');
  assert.equal(exitOnly.control, 'incomplete');

  // A failure that only mentions the return is not the failure this control is about.
  for (const detail of ['return value obligation for Expected.claim failed', 'command returned nonzero status', 'unknown identifier Expected.claim']) {
    const loose = evaluateEditControl({
      base: baseInputs(), variant: variantInputs(), oldEvidence, behavior, freshResult: { status: 'proof_failed', phase: 'proof', detail },
    });
    assert.equal(loose.proofControl, 'inconclusive', detail);
    assert.equal(loose.control, 'incomplete', detail);
  }

  const notStale = evaluateEditControl({
    base: baseInputs(), variant: variantInputs(), oldEvidence: { subject: Object.fromEntries(variantInputs().map((x) => [x.name, x.sha256])) },
    freshResult: proofFailed, behavior,
  });
  assert.equal(notStale.control, 'failed');

  const noCompile = evaluateEditControl({
    base: baseInputs(), variant: variantInputs(), oldEvidence, freshResult: proofFailed,
    behavior: { ...behavior, variant: { compiled: false, captured: false } },
  });
  assert.equal(noCompile.behaviorControl, 'incomplete');
  assert.equal(noCompile.control, 'incomplete');
});

function run(id, worker, overrides = {}) {
  return {
    runId: id, workerId: worker, setupId: `setup-${worker}`, artifactsRoot: `/retained/${id}`, virtualRoot: '/work',
    inputsSha256: h('approved inputs'), inheritedGeneratedData: false, credentialsPresent: [], modelCalls: 0,
    artifactsSha256: h(`artifacts ${id}`), journalState: 'recorded', timing: { totalMs: id === 'a' ? 100 : 180 },
    identity: {
      normalizedRequestSha256: h('req'), sourceSet: [{ path: 'src/lib.rs', sha256: h('src') }], selectedBodies: ['zero'],
      semanticEpochs: { mir: 1 }, generatedClaimSha256: h('claim'), buildSha256: h('build'), auditSha256: h('audit'),
      outcome: 'selected_unit_verified', scope: { kind: 'selected_unit', roots: ['zero'] },
    },
    ...overrides,
  };
}

test('second clean run comparison requires independence and identical identity, timing aside', () => {
  const agree = compareCleanRuns(run('a', 'w1'), run('b', 'w2'));
  assert.equal(agree.status, 'agreeing-runs');
  assert.equal(agree.promotable, false);
  assert.equal(agree.timing.compared, false);
  assert.equal(compareCleanRuns(run('a', 'w1'), run('b', 'w1')).status, 'not-independent');
  assert.equal(compareCleanRuns(run('a', 'w1'), run('b', 'w2', { credentialsPresent: ['OPENAI_API_KEY'] })).status, 'not-independent');
  assert.equal(compareCleanRuns(run('a', 'w1'), run('b', 'w2', { inheritedGeneratedData: true })).status, 'not-independent');
  // Two runs that both leave an identity out cannot show they are separate.
  for (const key of ['setupId', 'artifactsRoot', 'virtualRoot']) {
    const unstated = compareCleanRuns(run('a', 'w1', { [key]: undefined }), run('b', 'w2', { [key]: undefined }));
    assert.equal(unstated.status, 'not-independent', key);
    assert.equal(unstated.problems.length, 2, key);
  }
  const b = run('b', 'w2');
  b.identity.generatedClaimSha256 = h('other claim');
  const d = compareCleanRuns(run('a', 'w1'), b);
  assert.equal(d.status, 'divergent');
  assert.deepEqual(d.divergences, [{ field: 'generatedClaimSha256', kind: 'differs' }]);
});

test('correspondence applies only to the exact profile and model identity', async () => {
  const upstream = await inspectAnneal(fixturePath);
  const audit = (o = {}) => ({
    kind: CORRESPONDENCE_KIND, foundationPin: ANNEAL_PINS.research.revision, leanSha256: h('lean'), logSha256: h('log'),
    dependencies: { foundation: h('foundation') }, exitCode: 0, result: 'passed', profile: 'mir_profile_v1',
    modelManifestSha256: h('model'), ...o,
  });
  const u = assessCorrespondence(upstream, audit());
  assert.equal(u.status, 'unbridged');
  assert.equal(u.receiptProfile, 'mir_profile_v2');
  assert.equal(u.producerClaim.applicable, false);
  assert.equal(assessCorrespondence(upstream, audit({ profile: 'mir_profile_v2' })).status, 'unbridged', 'placeholder model identity');

  const r = JSON.parse(await readFile(fixturePath, 'utf8'));
  r.audit.mirProfileVersion = 1;
  r.model_manifest_sha256 = h('model');
  r.audit.bindings.modelManifestSha256 = h('model');
  const v1 = assessReceiptBytes(Buffer.from(JSON.stringify(r)));
  assert.equal(v1.admissible, false);
  assert.equal(assessCorrespondence(v1, audit()).status, 'applicable-to-profile');
  assert.equal(assessCorrespondence(v1, audit()).promotable, false);
  assert.equal(assessCorrespondence(v1, audit({ profile: 'mir_profile_v2' })).status, 'unbridged');
  assert.equal(assessCorrespondence(v1, audit({ modelManifestSha256: h('other') })).status, 'unbridged');
  assert.equal(assessCorrespondence(v1, undefined).status, 'missing');
  assert.equal(assessCorrespondence(v1, audit({ exitCode: 1, result: 'failed' })).status, 'failed');
  assert.equal(assessCorrespondence(v1, audit({ logSha256: undefined })).status, 'incomplete');
  assert.equal(assessCorrespondence(v1, audit({ foundationPin: ANNEAL_PINS.observedLater.revision })).status, 'incomplete');
});

test('native check script never redirects root output into a directory the untrusted user owns', async () => {
  const script = await readFile(new URL('../../workers/anneal/scalar/native-check.sh', import.meta.url), 'utf8');
  assert.doesNotMatch(script, />\s*"?(\/out\/|\$home)/);
});

test('anneal modules contain no executor, network, dynamic code or environment access', async () => {
  const roots = [
    fileURLToPath(new URL('../src/providers/anneal/', import.meta.url)),
    fileURLToPath(new URL('../../workers/anneal/', import.meta.url)),
    fileURLToPath(new URL('../../workers/supervisor/', import.meta.url)),
  ];
  const forbidden = [
    /child_process/, /\bspawn(Sync)?\s*\(/, /\bexecFile/, /\beval\s*\(/, /new\s+Function/, /\bimport\s*\(/,
    /\bfetch\s*\(/, /node:(net|http|https|http2|dgram|tls|vm|worker_threads|cluster)/, /process\.env/,
    /\b(writeFile|appendFile|mkdir|unlink|rename|rmdir|chmod|symlink)(Sync)?\s*\(/,
  ];
  let scanned = 0;
  for (const root of roots) {
    for (const rel of await readdir(root, { recursive: true })) {
      if (!rel.endsWith('.mjs')) continue;
      const text = await readFile(path.join(root, rel), 'utf8');
      scanned += 1;
      for (const re of forbidden) assert.ok(!re.test(text), `${rel} matches ${re}`);
    }
  }
  assert.ok(scanned >= 11, `scanned ${scanned} modules`);
});

test('native scalar audit needs both exact proof diagnostics and a matching prior subject', () => {
  const failure = scalarAuditFailure();
  const check = (extra, subject = SCALAR_FIXTURE.inputs) => evaluateEditControl({
    base: baseInputs(), variant: variantInputs(), oldEvidence: { subject }, freshResult: { ...failure, ...extra },
    behavior: { base: { observed: '0', compiled: true, captured: true }, variant: { observed: '1', compiled: true, captured: true } },
  });
  assert.equal(check({}).control, 'expected-rejection-observed');
  assert.equal(check({}, {}).control, 'incomplete');
  assert.equal(check({ taint_reasons: ['unchecked'] }).control, 'incomplete');
  for (const detail of ['error', failure.detail.replace('128 1', '128 2'), failure.detail.replace('Proof.lean', 'Other.lean')]) {
    assert.equal(check({ detail }).proofControl, 'inconclusive');
  }
});
