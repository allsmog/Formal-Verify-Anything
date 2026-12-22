import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gateFinding, validateFinding } from '../src/findings.mjs';
import { recordFinding } from '../src/tools.mjs';
import { runProcess } from '../src/compiler.mjs';

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));

// A finding that passes every check. Each test changes one field.
const fileable = () => ({
  id: 'F-1',
  title: 'The limit check admits one call too many',
  claim: { text: 'never more than limit runs', source: { kind: 'code-comment', reference: 'queue.ts:10', quote: 'never more than limit' } },
  threatModel: {
    attacker: 'any API user', attackerIsOperator: false, entryPoint: 'POST /run', inputType: 'JSON body',
    baseline: 'can start runs up to the limit', gain: 'can start one run past the limit', exceedsBaseline: true,
    vendorThreatModel: 'docs: limits apply to every API user',
  },
  configuration: { defaultConfiguration: true, preconditions: [] },
  reachability: { path: 'POST /run -> enqueue -> start', inputDomainMatchesEntryPoint: true, evidence: 'reproduced' },
  counterexampleReceipts: ['cx/receipt.json'],
  reproduction: { level: 'reproduced', benign: true, command: 'node harness.mjs', expected: '2 runs', observed: '3 runs', environment: 'v1.2.3' },
  priorArt: { searched: ['vendor advisories', 'commits after abc123'], matches: [] },
});

async function withReceipt(fn, receipt = { status: 'VERIFIED', role: 'counterexample', id: 'cx' }) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fva-findings-'));
  try {
    await mkdir(path.join(dir, 'cx'));
    await writeFile(path.join(dir, 'cx', 'receipt.json'), JSON.stringify(receipt));
    return await fn(dir);
  } finally { await rm(dir, { recursive: true, force: true }); }
}

test('a complete version-1 record is still held, because nothing checked its evidence', () => withReceipt(async dir => {
  const result = await gateFinding(fileable(), { baseDir: dir });
  assert.equal(result.status, 'HELD');
  assert.equal(result.classification, 'UNSEALED_EVIDENCE');
  assert.equal(result.evidence, 'reproduced');
  assert.doesNotMatch(result.wording, /You may call/);
}));

test('each failed check holds the finding with its own classification', () => withReceipt(async dir => {
  const cases = [
    [f => { f.threatModel.exceedsBaseline = false; }, 'OUT_OF_THREAT_MODEL'],
    [f => { f.threatModel.attackerIsOperator = true; }, 'OUT_OF_THREAT_MODEL'],
    [f => { f.configuration.preconditions = [{ setting: 'ALLOW_X', value: 'json', controlledBy: 'operator' }]; }, 'CONFIG_DEPENDENT'],
    [f => { f.configuration.defaultConfiguration = false; }, 'CONFIG_DEPENDENT'],
    [f => { f.reachability.inputDomainMatchesEntryPoint = false; }, 'UNREACHABLE_INPUT'],
    [f => { f.reachability.evidence = 'model-only'; }, 'UNREACHABLE_INPUT'],
    [f => { f.claim.source = { kind: 'prover' }; }, 'HARDENING'],
    [f => { f.reproduction.level = 'source-read'; }, 'NEEDS_REPRODUCTION'],
    [f => { f.reproduction.observed = '2 runs'; }, 'NEEDS_REPRODUCTION'],
    [f => { f.reproduction.command = ''; }, 'NEEDS_REPRODUCTION'],
    [f => { f.priorArt.searched = []; }, 'NEEDS_PRIOR_ART_CHECK'],
    [f => { f.priorArt.matches = ['GHSA-xxxx']; }, 'POSSIBLE_DUPLICATE'],
    [f => { f.counterexampleReceipts = ['missing/receipt.json']; }, 'NO_COUNTEREXAMPLE'],
  ];
  for (const [change, expected] of cases) {
    const finding = fileable(); change(finding);
    const result = await gateFinding(finding, { baseDir: dir });
    assert.equal(result.status, 'HELD', expected);
    assert.equal(result.classification, expected, JSON.stringify(result.reasons));
  }
}));

test('a paid-plan feature or an ordinary admin action is noted, not held', () => withReceipt(async dir => {
  const finding = fileable();
  finding.configuration = { defaultConfiguration: false, preconditions: [
    { setting: 'plan feature X', value: 'on', controlledBy: 'license' },
    { setting: 'the owner changes a role', value: 'done', controlledBy: 'normal-use' }] };
  const result = await gateFinding(finding, { baseDir: dir });
  assert.equal(result.classification, 'UNSEALED_EVIDENCE');
  assert.equal(result.notes.length, 2);
  finding.configuration.preconditions.push({ setting: 'UNSAFE_MODE', value: 'true', controlledBy: 'operator' });
  assert.equal((await gateFinding(finding, { baseDir: dir })).classification, 'CONFIG_DEPENDENT');
}));

test('the most fundamental reason wins and every reason is listed', () => withReceipt(async dir => {
  const finding = fileable();
  finding.reproduction.level = 'model-only';
  finding.threatModel.exceedsBaseline = false;
  finding.claim.source = { kind: 'prover' };
  const result = await gateFinding(finding, { baseDir: dir });
  assert.equal(result.classification, 'OUT_OF_THREAT_MODEL');
  assert.deepEqual(result.reasons.map(r => r.classification), ['OUT_OF_THREAT_MODEL', 'HARDENING', 'NEEDS_REPRODUCTION', 'UNSEALED_EVIDENCE']);
  assert.equal(result.evidence, 'model-only');
  assert.match(result.wording, /Do not call this confirmed/);
}));

test('a property receipt or a rejected receipt is not a counterexample', async () => {
  for (const receipt of [{ status: 'VERIFIED', role: 'property' }, { status: 'REJECTED', role: 'counterexample' }, { status: 'VERIFIED' }]) {
    await withReceipt(async dir => {
      const result = await gateFinding(fileable(), { baseDir: dir });
      assert.equal(result.classification, 'NO_COUNTEREXAMPLE');
    }, receipt);
  }
});

test('missing answers and harmful reproductions are refused before gating', () => {
  for (const change of [
    f => { delete f.threatModel; }, f => { delete f.threatModel.baseline; }, f => { f.threatModel.exceedsBaseline = 'yes'; },
    f => { f.claim.source.kind = 'blog'; }, f => { f.claim.source.quote = ''; },
    f => { f.configuration.preconditions = [{ setting: 'X', value: '1', controlledBy: 'nobody' }]; },
    f => { f.reproduction.benign = false; }, f => { f.reproduction.level = 'confirmed'; },
    f => { f.reachability.evidence = 'proved'; }, f => { f.id = '../escape'; }, f => { f.priorArt = {}; },
  ]) {
    const finding = fileable(); change(finding);
    assert.throws(() => validateFinding(finding), /finding\./);
  }
});

test('recordFinding writes the gated record next to the receipts', () => withReceipt(async dir => {
  const finding = fileable(); finding.reproduction.level = 'source-read';
  const result = await recordFinding({ finding, exportDir: dir });
  assert.equal(result.classification, 'NEEDS_REPRODUCTION');
  const stored = JSON.parse(await readFile(path.join(dir, 'findings', 'F-1.json'), 'utf8'));
  assert.equal(stored.classification, 'NEEDS_REPRODUCTION');
  await assert.rejects(recordFinding({ finding, exportDir: 'relative' }), /absolute/);
}));

test('the gate command exits 1 for every version-1 record and 2 for a malformed one', () => withReceipt(async dir => {
  const file = path.join(dir, 'finding.json');
  await writeFile(file, JSON.stringify(fileable()));
  const complete = await runProcess(process.execPath, [cli, 'gate', file]);
  assert.equal(complete.exitCode, 1);
  assert.equal(JSON.parse(complete.stdout).classification, 'UNSEALED_EVIDENCE');
  const held = fileable(); held.threatModel.exceedsBaseline = false;
  await writeFile(file, JSON.stringify(held));
  const result = await runProcess(process.execPath, [cli, 'gate', file]);
  assert.equal(result.exitCode, 1);
  assert.equal(JSON.parse(result.stdout).classification, 'OUT_OF_THREAT_MODEL');
  await mkdir(path.join(dir, 'findings'));
  const stored = path.join(dir, 'findings', 'F-1.json');
  await writeFile(stored, JSON.stringify(fileable()));
  assert.equal(JSON.parse((await runProcess(process.execPath, [cli, 'gate', stored])).stdout).classification, 'UNSEALED_EVIDENCE',
    'a record in findings/ resolves receipts against its parent');
  await writeFile(file, JSON.stringify({ id: 'x' }));
  assert.equal((await runProcess(process.execPath, [cli, 'gate', file])).exitCode, 2);
}));
