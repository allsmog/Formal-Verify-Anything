import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gateFindingV2, validateFindingV2 } from '../src/claims.mjs';
import { createHmac } from 'node:crypto';
import { chmod, readFile, stat, utimes } from 'node:fs/promises';
import { GuardError } from '../src/guard.mjs';
import { ledgerLockPath, withLedgerLock } from '../src/ledger.mjs';
import { spawn } from 'node:child_process';
import { FINAL_VALIDATION_POLICY } from '../src/compiler.mjs';
import { makeEvidence } from '../src/evidence.mjs';
import { openLedger } from '../src/ledger.mjs';
import { citeSource, searchPriorArt } from '../src/sources.mjs';
import { recordFinding, recordReview } from '../src/tools.mjs';
import { witness } from '../src/witness.mjs';

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
// Run the CLI with its own environment, so FVA_ROOT points at the test's ledger.
const runCli = (args, { env }) => new Promise(resolve => {
  const child = spawn(process.execPath, [cli, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', d => { stdout += d; });
  child.stderr.on('data', d => { stderr += d; });
  child.on('close', exitCode => resolve({ exitCode, stdout, stderr }));
});
const sha256 = text => createHash('sha256').update(text).digest('hex');
const MODEL = 'import Init\nnamespace FormalVerify.Models.Approvals\ndef canApprove (author approver : String) : Bool := author != approver\nend FormalVerify.Models.Approvals\n';

// A small "vendor project": a source file, a config default, docs, advisories, and
// a harness that prints what the real check decided. Every piece of evidence below
// is produced by the real tools from these files.
async function world(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fva-gate-'));
  const fvaRoot = path.join(dir, 'fva'), src = path.join(dir, 'src');
  try {
    await mkdir(path.join(fvaRoot, 'FormalVerify/Models'), { recursive: true });
    await writeFile(path.join(fvaRoot, 'FormalVerify/Models/Approvals.lean'), MODEL);
    await mkdir(path.join(src, 'advisories'), { recursive: true });
    await writeFile(path.join(src, 'approvals.ts'), [
      '// A user may not approve an invoice they created.',
      'export function canApprove(author: string, approver: string) {',
      '  return author !== approver;',
      '}',
    ].join('\n') + '\n');
    await writeFile(path.join(src, 'config.ts'), 'export class Approvals {\n  enabled: boolean = true;\n}\n');
    await writeFile(path.join(src, 'roles.md'), '# Roles\nA clerk cannot approve invoices or manage other users.\n');
    await writeFile(path.join(src, 'advisories/GHSA-old.md'), '# An older issue\nUnrelated to approvals.\n');
    await writeFile(path.join(src, 'harness.mjs'), 'console.log("self approval -> HTTP 200");\n');
    const roots = [src];
    const ledger = await openLedger(fvaRoot, { create: true });
    const add = async record => (await ledger.append(record)).record.evidenceId;
    const proof = (role = 'counterexample', models = [{ module: 'FormalVerify.Models.Approvals', sha256: sha256(MODEL) }], extra = {}) =>
      add(makeEvidence({ predicateType: 'fva.proof', producer: { tool: 'fva_verify', toolVersion: 2 }, confidence: 'inferred',
        payload: { status: 'VERIFIED', validationPolicy: FINAL_VALIDATION_POLICY, role, id: 'author_approves_own_invoice', statement: 'theorem t : canApprove a a = true', models, axioms: [],
          modelConstants: ['FormalVerify.Models.Approvals.canApprove'], overrides: [], vacuous: false, ...extra } }));
    const cite = (file, lineStart, lineEnd, quote, sourceKind, about) =>
      citeSource({ path: file, lineStart, lineEnd, quote, sourceKind, about }, { roots, fvaRoot }).then(add);
    const run = (extra = {}) => witness({ argv: [process.execPath, path.join(src, 'harness.mjs')], cwd: src, expect: 'HTTP 200',
      decision: 'gain', gain: 'privilege-escalation', target: path.join(src, 'approvals.ts'), timeoutMs: 10000, ...extra }).then(add);
    const search = () => searchPriorArt({ corpus: ['advisories'], terms: ['approval', 'invoice'] }, { roots }).then(add);

    // A complete, honest vulnerability finding.
    const finding = {
      schemaVersion: 2, id: 'F-1', title: 'A clerk can approve an invoice', gain: 'privilege-escalation', claimSource: 'vendor',
      attacker: { role: 'clerk', isOperator: false, baseline: 'cannot approve invoices', gainBeyondBaseline: 'approves invoices' },
      evidence: {
        'counterexample-holds': [await proof()],
        'model-matches-code': [await cite('approvals.ts', 2, 3, 'return author !== approver', 'code', { model: 'Approvals', definition: 'canApprove' })],
        'wrong-decision-reproduced': [],
        'claim-is-the-vendors': [await cite('approvals.ts', 1, 1, 'may not approve an invoice they created', 'code-comment')],
        'attacker-below-baseline': [await cite('roles.md', 2, 2, 'A clerk cannot approve invoices', 'vendor-docs')],
        'gain-demonstrated': [await run()],
        'no-prior-report': [await search()],
      },
      configuration: { preconditions: [{ setting: 'approvals enabled', value: 'true', controlledBy: 'default',
        evidence: [await cite('config.ts', 2, 2, 'enabled: boolean = true', 'config-default')] }] },
      priorArt: { matches: [] },
    };
    return await fn({ dir, fvaRoot, src, ledger, finding, proof, cite, run, search, add });
  } finally { await rm(dir, { recursive: true, force: true }); }
}

const clone = value => structuredClone(value);
const gate = (finding, ledger) => gateFindingV2(finding, ledger);

test('a finding backed by real evidence for every claim is a fileable vulnerability', () => world(async ({ finding, ledger }) => {
  const result = await gate(finding, ledger);
  assert.equal(result.tier, 'VULNERABILITY', JSON.stringify(result.reasons));
  assert.equal(result.fileableAs, 'vulnerability');
  assert.deepEqual(result.problems, []);
  for (const [claim, c] of Object.entries(result.claims)) if (claim !== 'wrong-decision-reproduced') assert.equal(c.status, 'verified', claim);
  assert.match(result.wording, /^Observed:/);
}));

test('a finding with no gain is hardening, never a vulnerability, even with a reproduction', () => world(async ({ finding, ledger, run }) => {
  const f = clone(finding);
  f.gain = 'none';
  f.evidence['wrong-decision-reproduced'] = [await run({ decision: 'accept', gain: undefined })];
  const result = await gate(f, ledger);
  assert.equal(result.tier, 'HARDENING');
  assert.equal(result.claims['gain-demonstrated'].status, 'refuted');
  assert.equal(result.fileableAs, 'hardening');
}));

test('a gain the run did not show, or a different gain, does not count', () => world(async ({ finding, ledger, run }) => {
  const missed = clone(finding);
  missed.evidence['gain-demonstrated'] = [await run({ expect: 'HTTP 403' })];
  let result = await gate(missed, ledger);
  assert.equal(result.claims['gain-demonstrated'].status, 'open');
  assert.equal(result.tier, 'HARDENING');
  const other = clone(finding);
  other.evidence['gain-demonstrated'] = [await run({ gain: 'named-info-leak' })];
  result = await gate(other, ledger);
  assert.match(result.claims['gain-demonstrated'].evidence[0].why, /does not show the claimed result/);
}));

test('a prover-written property, an operator attacker, or an operator setting makes it hardening', () => world(async ({ finding, ledger }) => {
  for (const [change, claim] of [
    [f => { f.claimSource = 'prover'; }, 'claim-is-the-vendors'],
    [f => { f.attacker.isOperator = true; }, 'attacker-below-baseline'],
    [f => { f.configuration.preconditions[0].controlledBy = 'operator'; }, 'config-supported'],
  ]) {
    const f = clone(finding); change(f);
    const result = await gate(f, ledger);
    assert.equal(result.tier, 'HARDENING', claim);
    assert.equal(result.claims[claim].status, 'refuted', claim);
  }
}));

test('a paid-plan feature or ordinary admin action is noted and still passes', () => world(async ({ finding, ledger, cite }) => {
  const f = clone(finding);
  f.configuration.preconditions.push({ setting: 'advanced permissions plan', value: 'on', controlledBy: 'license',
    evidence: [await cite('config.ts', 2, 2, 'enabled: boolean = true', 'config-default')] });
  const result = await gate(f, ledger);
  assert.equal(result.tier, 'VULNERABILITY');
  assert.equal(result.notes.length, 1);
}));

test('without a counterexample, or without a link from each model to source, nothing is established', () => world(async ({ finding, ledger, proof, cite }) => {
  let f = clone(finding);
  f.evidence['counterexample-holds'] = [await proof('property')];
  assert.equal((await gate(f, ledger)).tier, 'NOT-ESTABLISHED');
  f = clone(finding);
  f.evidence['model-matches-code'] = [];
  let result = await gate(f, ledger);
  assert.equal(result.tier, 'NOT-ESTABLISHED');
  assert.match(result.claims['model-matches-code'].reason, /Approvals/);
  // A link made for a different version of the model does not cover the proof's model.
  f = clone(finding);
  f.evidence['counterexample-holds'] = [await proof('counterexample', [{ module: 'FormalVerify.Models.Approvals', sha256: '0'.repeat(64) }])];
  result = await gate(f, ledger);
  assert.equal(result.claims['model-matches-code'].status, 'open');
}));

test('evidence of the wrong kind or confidence never satisfies a claim', () => world(async ({ finding, ledger, cite }) => {
  const f = clone(finding);
  const readOnly = await cite('harness.mjs', 1, 1, 'self approval -> HTTP 200', 'code');
  f.evidence['gain-demonstrated'] = [readOnly];
  const result = await gate(f, ledger);
  assert.equal(result.claims['gain-demonstrated'].status, 'open');
  assert.match(result.claims['gain-demonstrated'].evidence[0].why, /needs fva.reproduction/);
}));

test('a forged or unknown evidence ID is a problem that blocks filing', () => world(async ({ finding, ledger }) => {
  const f = clone(finding);
  f.evidence['claim-is-the-vendors'] = ['ev_' + 'a'.repeat(24)];
  const result = await gate(f, ledger);
  assert.equal(result.fileableAs, null);
  assert.match(result.problems.join(' '), /not in the ledger/);
}));

test('a review that contradicts a claim marks the finding DISPUTED; a supporting review adds nothing', () => world(async ({ finding, ledger, fvaRoot, cite }) => {
  const support = await recordReview({ findingId: 'F-1', claim: 'claim-is-the-vendors', stance: 'supports', reason: 'the comment states the rule', reviewer: 'r2' }, { root: fvaRoot });
  assert.equal(support.status, 'RECORDED');
  assert.equal((await gate(finding, ledger)).tier, 'VULNERABILITY');
  await assert.rejects(recordReview({ findingId: 'F-1', claim: 'gain-demonstrated', stance: 'contradicts', reason: 'the run only prints a string', reviewer: 'r2' }, { root: fvaRoot }), /must cite/);
  const evidence = await cite('harness.mjs', 1, 1, 'self approval -> HTTP 200', 'code');
  await recordReview({ findingId: 'F-1', claim: 'gain-demonstrated', stance: 'contradicts', reason: 'the harness prints a fixed string; it never calls the API', reviewer: 'r2', citations: [evidence], disputes: finding.evidence['gain-demonstrated'] }, { root: fvaRoot });
  const result = await gate(finding, ledger);
  assert.equal(result.tier, 'NOT-ESTABLISHED');
  assert.equal(result.claims['gain-demonstrated'].status, 'disputed');
  assert.match(result.reasons.join(' '), /DISPUTED/);
}));

test('prior art: a real match blocks filing; a declared match that the search never returned is a problem', () => world(async ({ finding, ledger, search }) => {
  let f = clone(finding);
  const searched = f.evidence['no-prior-report'][0];
  f.priorArt.matches = [{ evidence: searched, file: path.join('advisories', 'GHSA-old.md'), line: 2, note: 'approvals' }];
  let result = await gate(f, ledger);
  assert.equal(result.claims['no-prior-report'].status, 'refuted');
  assert.equal(result.tier, 'VULNERABILITY');
  assert.equal(result.fileableAs, null);
  f = clone(finding);
  f.priorArt.matches = [{ evidence: searched, file: 'advisories/none.md', line: 9, note: 'made up' }];
  result = await gate(f, ledger);
  assert.match(result.problems.join(' '), /not hits of a cited search/);
  f = clone(finding);
  f.evidence['no-prior-report'] = [];
  assert.equal((await gate(f, ledger)).fileableAs, null);
}));

test('recordFinding stores the gated result and copies the cited evidence next to it', () => world(async ({ finding, fvaRoot, dir }) => {
  const exportDir = path.join(dir, 'export');
  const result = await recordFinding({ finding, exportDir }, { root: fvaRoot });
  assert.equal(result.fileableAs, 'vulnerability');
  const { readFile, readdir } = await import('node:fs/promises');
  const stored = JSON.parse(await readFile(path.join(exportDir, 'findings', 'F-1.json'), 'utf8'));
  assert.equal(stored.tier, 'VULNERABILITY');
  assert.ok((await readdir(path.join(exportDir, '.fva-ledger', 'records'))).length >= 7);
}));

test('the CLI witnesses a run into the ledger and gates a finding, with replay', () => world(async ({ finding, fvaRoot, src, dir }) => {
  const env = { ...process.env, FVA_ROOT: fvaRoot };
  const harness = path.join(src, 'harness.mjs');
  const ran = await runCli(['witness', '--decision', 'value', '--expect', 'HTTP 200',
    '--target', path.join(src, 'approvals.ts'), '--cwd', src, '--', process.execPath, harness], { env });
  assert.equal(ran.exitCode, 0, ran.stderr);
  const out = JSON.parse(ran.stdout);
  assert.equal(out.status, 'RECORDED');
  const missed = await runCli(['witness', '--decision', 'value', '--expect', 'HTTP 403',
    '--target', path.join(src, 'approvals.ts'), '--', process.execPath, harness], { env });
  assert.equal(missed.exitCode, 1);
  assert.equal((await runCli(['ledger', 'verify'], { env })).exitCode, 0);

  const file = path.join(dir, 'finding.json');
  await writeFile(file, JSON.stringify(finding));
  const gated = await runCli(['gate', file, '--replay'], { env });
  assert.equal(gated.exitCode, 0, gated.stdout.slice(0, 2000));
  assert.ok(JSON.parse(gated.stdout).replays.every(r => r.matched));
  await writeFile(harness, 'console.log("HTTP 403");\n');
  const replayed = await runCli(['gate', file, '--replay'], { env });
  assert.equal(replayed.exitCode, 1);
  assert.match(JSON.parse(replayed.stdout).readiness.join(' '), /no longer match/);
}));

test('each claim takes only its own kind of evidence, and one good record among bad ones is enough', () => world(async ({ finding, ledger, cite, run }) => {
  let f = clone(finding);
  f.evidence['claim-is-the-vendors'] = [await cite('approvals.ts', 2, 2, 'export function canApprove', 'code')];
  let result = await gate(f, ledger);
  assert.equal(result.claims['claim-is-the-vendors'].status, 'open', 'plain code is not a vendor statement');
  f = clone(finding);
  f.evidence['wrong-decision-reproduced'] = [await run({ decision: 'accept', gain: undefined, expect: 'HTTP 403' })];
  result = await gate(f, ledger);
  assert.equal(result.claims['wrong-decision-reproduced'].status, 'open', 'an unmatched run reproduces nothing');
  f = clone(finding);
  f.evidence['claim-is-the-vendors'] = [await cite('approvals.ts', 2, 2, 'export function canApprove', 'code'), ...finding.evidence['claim-is-the-vendors']];
  result = await gate(f, ledger);
  assert.equal(result.claims['claim-is-the-vendors'].status, 'verified');
  assert.deepEqual(result.claims['claim-is-the-vendors'].evidence.map(e => e.qualifies), [false, true]);
}));

test('an unknown evidence ID never verifies its claim', () => world(async ({ finding, ledger }) => {
  const f = clone(finding);
  f.evidence['claim-is-the-vendors'] = ['ev_' + 'b'.repeat(24)];
  const result = await gate(f, ledger);
  assert.equal(result.claims['claim-is-the-vendors'].status, 'open');
  assert.equal(result.claims['claim-is-the-vendors'].evidence[0].qualifies, false);
}));

test('only a contradicting review of this evidence and a real claim disputes it', () => world(async ({ finding, ledger, fvaRoot, cite, run }) => {
  const evidence = await cite('roles.md', 2, 2, 'A clerk cannot approve invoices', 'vendor-docs');
  const other = await run({ target: path.join(fvaRoot, 'FormalVerify/Models/Approvals.lean') });
  await recordReview({ findingId: 'F-2', claim: 'gain-demonstrated', stance: 'contradicts', reason: 'about another finding entirely', reviewer: 'r', citations: [evidence], disputes: [other] }, { root: fvaRoot });
  await run({ claimRef: 'F-1#gain-demonstrated' });
  const result = await gate(finding, ledger);
  assert.equal(result.tier, 'VULNERABILITY', JSON.stringify(result.reasons));
  assert.equal(result.claims['gain-demonstrated'].status, 'verified');
}));

test('preconditions: an uncited one is open, an attacker-set one needs no citation, notes name the plan', () => world(async ({ finding, ledger, cite }) => {
  let f = clone(finding);
  f.configuration.preconditions.push({ setting: 'approvals queue', value: 'default', controlledBy: 'default', evidence: [] });
  let result = await gate(f, ledger);
  assert.equal(result.claims['config-supported'].status, 'open');
  assert.match(result.claims['config-supported'].reason, /approvals queue/);
  f = clone(finding);
  f.configuration.preconditions.push({ setting: 'request body', value: '{}', controlledBy: 'attacker', evidence: [] });
  assert.equal((await gate(f, ledger)).claims['config-supported'].status, 'verified');
  f = clone(finding);
  f.configuration.preconditions.push({ setting: 'advanced permissions plan', value: 'on', controlledBy: 'license',
    evidence: [await cite('config.ts', 2, 2, 'enabled: boolean = true', 'config-default')] });
  result = await gate(f, ledger);
  assert.deepEqual(result.notes.map(n => /advanced permissions plan/.test(n)), [true]);
}));

test('a genuine prior-art match is not a problem; the reasons name exactly the failing claims', () => world(async ({ finding, ledger }) => {
  let f = clone(finding);
  f.priorArt.matches = [{ evidence: f.evidence['no-prior-report'][0], file: path.join('advisories', 'GHSA-old.md'), line: 2, note: 'approvals' }];
  let result = await gate(f, ledger);
  assert.deepEqual(result.problems, []);
  f = clone(finding);
  f.claimSource = 'prover';
  result = await gate(f, ledger);
  assert.equal(result.reasons.length, 1);
  assert.match(result.reasons[0], /^claim-is-the-vendors:/);
  f = clone(finding);
  f.evidence['model-matches-code'] = [];
  result = await gate(f, ledger);
  assert.deepEqual(result.reasons.map(r => r.split(':')[0]), ['model-matches-code']);
}));

test('a matched wrong-decision run alone allows "confirmed"; a model alone does not', () => world(async ({ finding, ledger, run }) => {
  let f = clone(finding);
  f.gain = 'none';
  f.evidence['gain-demonstrated'] = [];
  f.evidence['wrong-decision-reproduced'] = [await run({ decision: 'accept', gain: undefined })];
  assert.match((await gate(f, ledger)).wording, /^Observed:/);
  f.evidence['wrong-decision-reproduced'] = [];
  assert.match((await gate(f, ledger)).wording, /^Nothing was observed/);
}));

test('a malformed finding is refused before gating', () => world(async ({ finding, ledger }) => {
  for (const [change, pattern] of [
    [f => { f.title = '   '; }, /title/], [f => { f.schemaVersion = 1; }, /schemaVersion/],
    [f => { f.attacker.isOperator = 'no'; }, /isOperator/], [f => { f.evidence['gain-demonstrated'] = ['ev_short']; }, /evidence IDs/],
    [f => { f.evidence['gain-demonstrated'] = 'ev_' + 'a'.repeat(24); }, /evidence IDs/],
    [f => { f.evidence['config-supported'] = []; }, /not a claim/], [f => { f.evidence['made-up'] = []; }, /not a claim/],
    [f => { f.gain = 'everything'; }, /gain/], [f => { f.configuration.preconditions[0].controlledBy = 'nobody'; }, /controlledBy/],
  ]) {
    const f = clone(finding); change(f);
    await assert.rejects(gate(f, ledger), pattern);
  }
  await assert.rejects(gate(null, ledger), /schemaVersion/);
  await assert.rejects(gate('F-1', ledger), /schemaVersion/);
}));

test('a prior-art match must name a real hit by file and line, across several hits and searches', () => world(async ({ finding, ledger, src }) => {
  await writeFile(path.join(src, 'advisories/GHSA-two.md'), '# Approval handling\napproval was skipped\nanother approval line\n');
  const { searchPriorArt: search } = await import('../src/sources.mjs');
  const wide = (await ledger.append(await searchPriorArt({ corpus: ['advisories'], terms: ['approval'] }, { roots: [src] }))).record.evidenceId;
  const f = clone(finding);
  f.evidence['no-prior-report'] = [...finding.evidence['no-prior-report'], wide];
  f.priorArt.matches = [{ evidence: wide, file: path.join('advisories', 'GHSA-two.md'), line: 3, note: 'second hit' }];
  let result = await gate(f, ledger);
  assert.deepEqual(result.problems, [], 'the third line of GHSA-two is a hit of the cited search');
  f.priorArt.matches = [{ evidence: wide, file: path.join('advisories', 'GHSA-two.md'), line: 4, note: 'right file, a line with no hit' }];
  result = await gate(f, ledger);
  assert.match(result.problems.join(' '), /not hits of a cited search/);
  void search;
}));

test('a damaged record in the ledger makes the gate report it, not crash', () => world(async ({ finding, ledger, fvaRoot }) => {
  const { chmod, readFile: read } = await import('node:fs/promises');
  const id = finding.evidence['claim-is-the-vendors'][0];
  const file = path.join(fvaRoot, '.fva/ledger/records', `${id}.json`);
  await chmod(file, 0o644);
  await writeFile(file, (await read(file, 'utf8')).replace('may not approve', 'may always approve'));
  const result = await gate(finding, ledger);
  assert.equal(result.ledger.ok, false);
  assert.equal(result.claims['claim-is-the-vendors'].status, 'open');
  assert.equal(result.fileableAs, null);
}));

// FVA-006 through the CLI: replay against a changed target is stale and blocks filing,
// even though the harness still prints the same output.
test('CLI replay of a run whose target changed is stale, not a match', () => world(async ({ finding, fvaRoot, src, dir }) => {
  const env = { ...process.env, FVA_ROOT: fvaRoot };
  const file = path.join(dir, 'finding.json');
  await writeFile(file, JSON.stringify(finding));
  const fresh = await runCli(['gate', file, '--replay'], { env });
  assert.equal(fresh.exitCode, 0, fresh.stdout.slice(0, 2000));
  await writeFile(path.join(src, 'approvals.ts'), 'export function canApprove() { return true; }\n');
  const changed = await runCli(['gate', file, '--replay'], { env });
  assert.equal(changed.exitCode, 1);
  const out = JSON.parse(changed.stdout);
  assert.equal(out.fileableAs, null);
  assert.ok(out.replays.length > 0);
  assert.ok(out.replays.every(r => r.stale && r.outputMatched && !r.matched && !r.eligible), JSON.stringify(out.replays));
}));

// FVA-014: killing assertions for the surviving mutants of the gate harness.

// claims.mjs, the schemaVersion guard: every non-object, array or wrong version must
// fail with the typed guard error, never with a TypeError that happens to mention a field.
test('validateFindingV2 refuses non-findings with a typed guard error', () => world(async ({ finding }) => {
  const asGuard = pattern => error => error instanceof GuardError && error.code === 'guard_rejected' && pattern.test(error.message);
  const fn = () => {};
  fn.schemaVersion = 2;
  for (const input of [null, undefined, 0, 2, '', 'F-1', true, false, Symbol('x'), 2n, fn, [], [finding],
    Object.assign([], clone(finding)), {}, { schemaVersion: 1 }, { schemaVersion: '2' }, { ...clone(finding), schemaVersion: 1 }])
    assert.throws(() => validateFindingV2(input), asGuard(/^finding\.schemaVersion must be 2$/), String(typeof input));
  // An incomplete object of the right version fails on its first missing field, still typed.
  assert.throws(() => validateFindingV2({ schemaVersion: 2 }), asGuard(/^finding\.id must be a non-empty string$/));
  assert.equal(validateFindingV2(clone(finding)).id, 'F-1');
}));

// claims.mjs, the isOperator check: the message names both accepted values exactly.
test('a non-boolean isOperator is refused with the exact message', () => world(async ({ finding }) => {
  for (const value of ['no', 0, 1, null, undefined, 'true']) {
    const f = clone(finding);
    f.attacker.isOperator = value;
    assert.throws(() => validateFindingV2(f), { name: 'GuardError', message: 'finding.attacker.isOperator must be true or false' });
  }
}));

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function ledgerRoot(fn) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fva-lock-'));
  try {
    const ledger = await openLedger(root, { create: true });
    const record = n => makeEvidence({ predicateType: 'fva.proof', producer: { tool: 'fva_verify', toolVersion: 2 }, confidence: 'inferred',
      payload: { status: 'VERIFIED', validationPolicy: FINAL_VALIDATION_POLICY, role: 'property', id: `lock_${n}`, statement: `theorem lock_${n} : True`, models: [], axioms: [] } });
    return await fn({ root, ledger, record, lock: ledgerLockPath(root) });
  } finally { await rm(root, { recursive: true, force: true }); }
}
const present = file => stat(file).then(() => true, () => false);

test('ledger lock: a live lock makes a writer wait; it is never taken over', () => ledgerRoot(async ({ ledger, record, lock }) => {
  await mkdir(lock, { recursive: true });
  let done = false;
  const pending = ledger.append(record(1)).then(value => { done = true; return value; });
  await sleep(300);
  assert.equal(done, false, 'the writer waits for the live lock');
  assert.deepEqual(await ledger.entries(), []);
  assert.equal(await present(lock), true, 'the live lock was not removed');
  await rm(lock, { recursive: true });
  assert.equal((await pending).entry.seq, 1);
  assert.equal(await present(lock), false);
}));

test('ledger lock: a waiter gives up with a guard error and leaves the live lock alone', () => ledgerRoot(async ({ root, lock }) => {
  await mkdir(lock, { recursive: true });
  let called = false;
  await assert.rejects(withLedgerLock(root, async () => { called = true; }, { timeoutMs: 200 }),
    error => error instanceof GuardError && /locked by another writer/.test(error.message));
  assert.equal(called, false);
  assert.equal(await present(lock), true);
}));

test('ledger lock: a stale, nonempty lock is taken over and cleaned up', () => ledgerRoot(async ({ ledger, record, lock }) => {
  await mkdir(lock, { recursive: true });
  await writeFile(path.join(lock, 'owner'), 'a writer that crashed\n');
  const past = new Date(Date.now() - 120000);
  await utimes(lock, past, past);
  const { entry } = await ledger.append(record(1));
  assert.equal(entry.seq, 1);
  assert.equal(await present(lock), false);
  assert.equal((await ledger.verify()).ok, true);
}));

test('ledger lock: a stale lock removed by another owner before takeover is not an error', () => ledgerRoot(async ({ root, lock }) => {
  await mkdir(lock, { recursive: true });
  let checks = 0;
  const statLock = async file => {
    checks++;
    const info = await stat(file);
    await rm(file, { recursive: true }); // another owner cleans it up first
    return { mtimeMs: info.mtimeMs - 120000 };
  };
  assert.equal(await withLedgerLock(root, async () => 'ran', { staleMs: 1000, statLock }), 'ran');
  assert.equal(checks, 1);
  assert.equal(await present(lock), false);
}));

test('ledger lock: a thrown callback releases the lock, and release tolerates a removed lock', () => ledgerRoot(async ({ root, ledger, record, lock }) => {
  await assert.rejects(withLedgerLock(root, async () => { throw new Error('callback failed'); }), /callback failed/);
  assert.equal(await present(lock), false);
  assert.equal(await withLedgerLock(root, async () => { await rm(lock, { recursive: true }); return 7; }), 7);
  assert.equal(await present(lock), false);
  assert.equal((await ledger.append(record(1))).entry.seq, 1, 'the ledger stays usable');
}));

test('ledger lock: concurrent owners serialize into one intact chain', () => ledgerRoot(async ({ root, ledger, record }) => {
  const other = await openLedger(root);
  const appended = await Promise.all(Array.from({ length: 6 }, (_, n) => (n % 2 ? other : ledger).append(record(n))));
  assert.deepEqual(appended.map(a => a.entry.seq).sort((a, b) => a - b), [1, 2, 3, 4, 5, 6]);
  const verified = await ledger.verify();
  assert.equal(verified.ok, true, verified.problems.join('; '));
  assert.equal(verified.length, 6);
}));

test('ledger get: tampered content fails even when its metadata and the chain are intact', () => ledgerRoot(async ({ root, ledger, record }) => {
  const { record: sealed } = await ledger.append(record(1));
  assert.equal((await ledger.get(sealed.evidenceId)).ok, true);
  const file = path.join(root, '.fva/ledger/records', `${sealed.evidenceId}.json`);
  const original = await readFile(file, 'utf8');
  await chmod(file, 0o644);
  // Same evidenceId and contentDigest fields, different payload.
  await writeFile(file, original.replace('"lock_1"', '"lock_9"'));
  let got = await ledger.get(sealed.evidenceId);
  assert.equal(got.ok, false);
  assert.match(got.reason, /content digest mismatch/);
  await writeFile(file, original);
  assert.equal((await ledger.get(sealed.evidenceId)).ok, true);

  // A chain entry re-sealed with a valid MAC over a different digest: the intact
  // record no longer matches what the chain sealed.
  const key = Buffer.from((await readFile(path.join(root, '.fva/ledger.key'), 'utf8')).trim(), 'hex');
  const chainFile = path.join(root, '.fva/ledger/chain.jsonl');
  const [entry] = (await readFile(chainFile, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line));
  entry.contentDigest = 'f'.repeat(64);
  entry.mac = createHmac('sha256', key).update(`${entry.seq}\n${entry.evidenceId}\n${entry.contentDigest}\n${entry.previous}`).digest('hex');
  await writeFile(chainFile, JSON.stringify(entry) + '\n');
  got = await ledger.get(sealed.evidenceId);
  assert.equal(got.ok, false);
  assert.match(got.reason, /differs from the sealed digest/);
  assert.equal((await ledger.verify()).ok, false);
}));

test('ledger export: an existing destination is overwritten with the sealed bytes', () => ledgerRoot(async ({ root, ledger, record }) => {
  const { record: wanted } = await ledger.append(record(1));
  const { record: unwanted } = await ledger.append(record(2));
  const exportDir = path.join(root, 'export');
  const records = path.join(exportDir, '.fva-ledger', 'records');
  await mkdir(records, { recursive: true });
  const target = path.join(records, `${wanted.evidenceId}.json`);
  await writeFile(target, '{"stale":true}\n');
  await writeFile(path.join(exportDir, '.fva-ledger', 'chain.jsonl'), 'stale\n');
  const out = await ledger.exportTo(exportDir, [wanted.evidenceId]);
  assert.equal(out, path.join(exportDir, '.fva-ledger'));
  assert.equal(await readFile(target, 'utf8'), await readFile(path.join(root, '.fva/ledger/records', `${wanted.evidenceId}.json`), 'utf8'));
  assert.equal(await present(path.join(records, `${unwanted.evidenceId}.json`)), false, 'only cited records are copied');
  const chain = (await readFile(path.join(exportDir, '.fva-ledger', 'chain.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(chain.map(e => e.seq), [1, 2]);
  await assert.rejects(ledger.exportTo('relative/dir', [wanted.evidenceId]), /absolute path/);
}));
