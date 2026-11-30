import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gateFindingV2 } from '../src/claims.mjs';
import { spawn } from 'node:child_process';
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
const MODEL = 'import Init\nnamespace FormalVerify.Models.KeyScopes\ndef stripOnDemotion (s : List String) : List String := s.filter (· ≠ "admin:only")\nend FormalVerify.Models.KeyScopes\n';

// A small "vendor project": a source file, a config default, docs, advisories, and
// a harness that prints what the real check decided. Every piece of evidence below
// is produced by the real tools from these files.
async function world(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fva-gate-'));
  const fvaRoot = path.join(dir, 'fva'), src = path.join(dir, 'src');
  try {
    await mkdir(path.join(fvaRoot, 'FormalVerify/Models'), { recursive: true });
    await writeFile(path.join(fvaRoot, 'FormalVerify/Models/KeyScopes.lean'), MODEL);
    await mkdir(path.join(src, 'advisories'), { recursive: true });
    await writeFile(path.join(src, 'keys.ts'), [
      '// On demotion, remove the scopes the new role may not hold.',
      'export function stripOnDemotion(scopes: string[]) {',
      '  return scopes.filter(s => s !== "admin:only");',
      '}',
    ].join('\n') + '\n');
    await writeFile(path.join(src, 'config.ts'), 'export class Packages {\n  enabled: boolean = true;\n}\n');
    await writeFile(path.join(src, 'roles.md'), '# Roles\nA member cannot install packages or manage other users.\n');
    await writeFile(path.join(src, 'advisories/GHSA-old.md'), '# An older issue\nUnrelated to scopes.\n');
    await writeFile(path.join(src, 'harness.mjs'), 'console.log("demoted key install -> HTTP 200");\n');
    const roots = [src];
    const ledger = await openLedger(fvaRoot, { create: true });
    const add = async record => (await ledger.append(record)).record.evidenceId;
    const proof = (role = 'counterexample', models = [{ module: 'FormalVerify.Models.KeyScopes', sha256: sha256(MODEL) }]) =>
      add(makeEvidence({ predicateType: 'fva.proof', producer: { tool: 'fva_verify', toolVersion: 2 }, confidence: 'inferred',
        payload: { status: 'VERIFIED', role, id: 'demoted_key_keeps_scope', statement: 'theorem t : True', models, axioms: [] } }));
    const cite = (file, lineStart, lineEnd, quote, sourceKind, about) =>
      citeSource({ path: file, lineStart, lineEnd, quote, sourceKind, about }, { roots, fvaRoot }).then(add);
    const run = (extra = {}) => witness({ argv: [process.execPath, path.join(src, 'harness.mjs')], cwd: src, expect: 'HTTP 200',
      decision: 'gain', gain: 'host-code-execution', target: path.join(src, 'keys.ts'), timeoutMs: 10000, ...extra }).then(add);
    const search = () => searchPriorArt({ corpus: ['advisories'], terms: ['demotion', 'scope'] }, { roots }).then(add);

    // A complete, honest vulnerability finding.
    const finding = {
      schemaVersion: 2, id: 'F-1', title: 'A demoted admin key keeps install scopes', gain: 'host-code-execution', claimSource: 'vendor',
      attacker: { role: 'member, formerly admin', isOperator: false, baseline: 'cannot install packages', gainBeyondBaseline: 'installs server code' },
      evidence: {
        'counterexample-holds': [await proof()],
        'model-matches-code': [await cite('keys.ts', 2, 3, 'scopes.filter(s => s !== "admin:only")', 'code', { model: 'KeyScopes', definition: 'stripOnDemotion' })],
        'wrong-decision-reproduced': [],
        'claim-is-the-vendors': [await cite('keys.ts', 1, 1, 'remove the scopes the new role may not hold', 'code-comment')],
        'attacker-below-baseline': [await cite('roles.md', 2, 2, 'A member cannot install packages', 'vendor-docs')],
        'gain-demonstrated': [await run()],
        'no-prior-report': [await search()],
      },
      configuration: { preconditions: [{ setting: 'packages enabled', value: 'true', controlledBy: 'default',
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
  assert.match(result.claims['model-matches-code'].reason, /KeyScopes/);
  // A link made for a different version of the model does not cover the proof's model.
  f = clone(finding);
  f.evidence['counterexample-holds'] = [await proof('counterexample', [{ module: 'FormalVerify.Models.KeyScopes', sha256: '0'.repeat(64) }])];
  result = await gate(f, ledger);
  assert.equal(result.claims['model-matches-code'].status, 'open');
}));

test('evidence of the wrong kind or confidence never satisfies a claim', () => world(async ({ finding, ledger, cite }) => {
  const f = clone(finding);
  const readOnly = await cite('harness.mjs', 1, 1, 'demoted key install -> HTTP 200', 'code');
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
  const evidence = await cite('harness.mjs', 1, 1, 'demoted key install -> HTTP 200', 'code');
  await recordReview({ findingId: 'F-1', claim: 'gain-demonstrated', stance: 'contradicts', reason: 'the harness prints a fixed string; it never calls the API', reviewer: 'r2', citations: [evidence] }, { root: fvaRoot });
  const result = await gate(finding, ledger);
  assert.equal(result.tier, 'NOT-ESTABLISHED');
  assert.equal(result.claims['gain-demonstrated'].status, 'disputed');
  assert.match(result.reasons.join(' '), /DISPUTED/);
}));

test('prior art: a real match blocks filing; a declared match that the search never returned is a problem', () => world(async ({ finding, ledger, search }) => {
  let f = clone(finding);
  const searched = f.evidence['no-prior-report'][0];
  f.priorArt.matches = [{ evidence: searched, file: path.join('advisories', 'GHSA-old.md'), line: 2, note: 'scopes' }];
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
    '--target', path.join(src, 'keys.ts'), '--cwd', src, '--', process.execPath, harness], { env });
  assert.equal(ran.exitCode, 0, ran.stderr);
  const out = JSON.parse(ran.stdout);
  assert.equal(out.status, 'RECORDED');
  const missed = await runCli(['witness', '--decision', 'value', '--expect', 'HTTP 403',
    '--target', path.join(src, 'keys.ts'), '--', process.execPath, harness], { env });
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
  f.evidence['claim-is-the-vendors'] = [await cite('keys.ts', 2, 2, 'export function stripOnDemotion', 'code')];
  let result = await gate(f, ledger);
  assert.equal(result.claims['claim-is-the-vendors'].status, 'open', 'plain code is not a vendor statement');
  f = clone(finding);
  f.evidence['wrong-decision-reproduced'] = [await run({ decision: 'accept', gain: undefined, expect: 'HTTP 403' })];
  result = await gate(f, ledger);
  assert.equal(result.claims['wrong-decision-reproduced'].status, 'open', 'an unmatched run reproduces nothing');
  f = clone(finding);
  f.evidence['claim-is-the-vendors'] = [await cite('keys.ts', 2, 2, 'export function stripOnDemotion', 'code'), ...finding.evidence['claim-is-the-vendors']];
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

test('only a contradicting review of this finding and a real claim disputes it', () => world(async ({ finding, ledger, fvaRoot, cite, run }) => {
  const evidence = await cite('roles.md', 2, 2, 'A member cannot install packages', 'vendor-docs');
  await recordReview({ findingId: 'F-2', claim: 'gain-demonstrated', stance: 'contradicts', reason: 'about another finding entirely', reviewer: 'r', citations: [evidence] }, { root: fvaRoot });
  await run({ claimRef: 'F-1#gain-demonstrated' });
  const result = await gate(finding, ledger);
  assert.equal(result.tier, 'VULNERABILITY', JSON.stringify(result.reasons));
  assert.equal(result.claims['gain-demonstrated'].status, 'verified');
}));

test('preconditions: an uncited one is open, an attacker-set one needs no citation, notes name the plan', () => world(async ({ finding, ledger, cite }) => {
  let f = clone(finding);
  f.configuration.preconditions.push({ setting: 'packages registry', value: 'npm', controlledBy: 'default', evidence: [] });
  let result = await gate(f, ledger);
  assert.equal(result.claims['config-supported'].status, 'open');
  assert.match(result.claims['config-supported'].reason, /packages registry/);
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
  f.priorArt.matches = [{ evidence: f.evidence['no-prior-report'][0], file: path.join('advisories', 'GHSA-old.md'), line: 2, note: 'scopes' }];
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
  await writeFile(path.join(src, 'advisories/GHSA-two.md'), '# Scope handling\nscope was dropped\nanother scope line\n');
  const { searchPriorArt: search } = await import('../src/sources.mjs');
  const wide = (await ledger.append(await searchPriorArt({ corpus: ['advisories'], terms: ['scope'] }, { roots: [src] }))).record.evidenceId;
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
  await writeFile(file, (await read(file, 'utf8')).replace('remove the scopes', 'remove all scopes'));
  const result = await gate(finding, ledger);
  assert.equal(result.ledger.ok, false);
  assert.equal(result.claims['claim-is-the-vendors'].status, 'open');
  assert.equal(result.fileableAs, null);
}));
