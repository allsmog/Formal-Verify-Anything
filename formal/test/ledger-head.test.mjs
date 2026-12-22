// The ledger must notice removed entries, and the gate must refuse evidence that shows nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gateFindingV2 } from '../src/claims.mjs';
import { FINAL_VALIDATION_POLICY } from '../src/compiler.mjs';
import { makeEvidence } from '../src/evidence.mjs';
import { openLedger } from '../src/ledger.mjs';
import { citeSource, searchPriorArt } from '../src/sources.mjs';
import { witness } from '../src/witness.mjs';

const temp = async t => { const dir = await mkdtemp(path.join(os.tmpdir(), 'fva-head-')); t.after(() => rm(dir, { recursive: true, force: true })); return dir; };
const record = n => makeEvidence({ predicateType: 'fva.source-citation', producer: { tool: 'test', toolVersion: 1 }, confidence: 'derived', payload: { n } });
const files = root => ({ chain: path.join(root, '.fva/ledger/chain.jsonl'), head: path.join(root, '.fva/ledger/head.json') });

test('removing the newest entries, or the head itself, breaks the ledger and stops new entries', async t => {
  const root = await temp(t);
  const ledger = await openLedger(root, { create: true });
  for (const n of [1, 2, 3]) await ledger.append(record(n));
  assert.equal((await ledger.verify()).ok, true);
  const { chain, head } = files(root);
  const [full, sealed] = [await readFile(chain, 'utf8'), await readFile(head, 'utf8')];
  const lines = full.trimEnd().split('\n');

  await writeFile(chain, `${lines.slice(0, 2).join('\n')}\n`);
  assert.match((await ledger.verify()).problems.join(), /holds 2 entries but 3 were sealed/);
  await assert.rejects(ledger.append(record(4)), /entries were removed/);
  await rm(head);
  assert.match((await ledger.verify()).problems.join(), /no head file/);
  await assert.rejects(ledger.append(record(4)), /no head file/);
  await rm(chain);
  assert.equal((await ledger.verify()).ok, false, 'an emptied ledger is not a new one');
  await writeFile(chain, full);
  await writeFile(head, JSON.stringify({ ...JSON.parse(sealed), length: 2 }));
  assert.match((await ledger.verify()).problems.join(), /invalid MAC/);
  await writeFile(head, 'null');
  assert.match((await ledger.verify()).problems.join(), /invalid MAC/);
  await writeFile(head, sealed);
  assert.equal((await ledger.verify()).ok, true);
});

test('a crash between the entry and its head is repaired, and an old ledger needs an explicit step', async t => {
  const root = await temp(t);
  const ledger = await openLedger(root, { create: true });
  await ledger.append(record(1));
  const { head } = files(root);
  const earlier = await readFile(head, 'utf8');
  await ledger.append(record(2));
  await writeFile(head, earlier);
  assert.equal((await ledger.verify()).ok, true);
  await ledger.append(record(3));
  assert.equal(JSON.parse(await readFile(head, 'utf8')).length, 3);
  await assert.rejects(ledger.adopt(), /already has a head/);
  await rm(head);
  const adopted = await ledger.adopt();
  assert.equal(adopted.ok, true);
  assert.equal(adopted.length, 3);
  assert.equal((await ledger.verify()).ok, true);
});

// A finding whose every citation is a real quote and whose evidence is worthless.
async function junk(t) {
  const dir = await temp(t);
  const src = path.join(dir, 'src'), root = path.join(dir, 'fva');
  const model = 'import Init\ndef toy : Nat := 1\n';
  await mkdir(path.join(root, 'FormalVerify/Models'), { recursive: true });
  await mkdir(src);
  await writeFile(path.join(root, 'FormalVerify/Models/Toy.lean'), model);
  await writeFile(path.join(src, 'toy.txt'), 'The quick brown fox jumps over the lazy dog.\n');
  await writeFile(path.join(src, 'other.txt'), 'Another file.\n');
  await writeFile(path.join(src, 'run.mjs'), 'console.log("root shell");\n');
  const ledger = await openLedger(root, { create: true });
  const add = async item => (await ledger.append(await item)).record.evidenceId;
  const quote = { path: 'toy.txt', lineStart: 1, lineEnd: 1, quote: 'quick brown fox jumps' };
  const cite = await add(citeSource({ ...quote, sourceKind: 'vendor-docs' }, { roots: [src] }));
  const run = (argv, extra = {}) => add(witness({ argv, cwd: src, expect: 'root shell', decision: 'gain', gain: 'host-code-execution', target: path.join(src, 'toy.txt'), timeoutMs: 10000, ...extra }));
  const search = terms => add(searchPriorArt({ corpus: ['toy.txt'], terms }, { roots: [src] }));
  const finding = { schemaVersion: 2, id: 'junk', title: 'Toy bypass', gain: 'host-code-execution', claimSource: 'vendor',
    attacker: { role: 'guest', isOperator: false, baseline: 'none', gainBeyondBaseline: 'all' },
    evidence: {
      'counterexample-holds': [await add(makeEvidence({ predicateType: 'fva.proof', producer: { tool: 'fva_verify', toolVersion: 3 }, confidence: 'inferred',
        payload: { status: 'VERIFIED', validationPolicy: FINAL_VALIDATION_POLICY, role: 'counterexample', id: 'x', statement: 'theorem x : toy = 1', axioms: [],
          modelConstants: ['toy'], overrides: [], vacuous: false, models: [{ module: 'FormalVerify.Models.Toy', sha256: createHash('sha256').update(model).digest('hex') }] } }))],
      'model-matches-code': [await add(citeSource({ ...quote, sourceKind: 'code', about: { model: 'Toy', definition: 'toy' } }, { roots: [src], fvaRoot: root }))],
      'claim-is-the-vendors': [cite], 'attacker-below-baseline': [cite],
      'gain-demonstrated': [await run([process.execPath, 'run.mjs'])], 'no-prior-report': [await search(['toy'])] } };
  const gate = change => gateFindingV2({ ...finding, evidence: { ...finding.evidence, ...change } }, ledger);
  return { src, root, ledger, run, search, gate };
}

test('a run that prints its own input, or runs against another file, never shows a gain', async t => {
  const w = await junk(t);
  assert.equal((await w.gate({})).fileableAs, 'vulnerability', 'control: the same finding with a real run passes');
  for (const [argv, extra, why] of [
    [['echo', 'root shell'], {}, /only prints its input/],
    [['/bin/cat', 'run.mjs'], {}, /only prints its input/],
    [[process.execPath, '-e', 'console.log("root shell")'], {}, /already contains the expected output/],
    [['sh', '-c', 'echo root shell'], {}, /already contains the expected output/],
    [[process.execPath, 'run.mjs', 'root shell'], { expect: '^root shell$' }, /already contains the expected output/],
    [[process.execPath, 'run.mjs', 'root', 'shell'], {}, /already contains the expected output/],
    [[process.execPath, 'run.mjs'], { expect: '.*' }, /matches empty output/],
    [[process.execPath, 'run.mjs'], { target: path.join(w.src, 'other.txt') }, /not the source file/],
  ]) {
    const result = await w.gate({ 'gain-demonstrated': [await w.run(argv, extra)] });
    assert.equal(result.claims['gain-demonstrated'].status, 'open', argv.join(' '));
    assert.match(result.claims['gain-demonstrated'].evidence[0].why, why);
    assert.equal(result.fileableAs, null);
  }
});

test('a prior-art search for something else, or one that skipped files, does not count', async t => {
  const w = await junk(t);
  const unrelated = await w.gate({ 'no-prior-report': [await w.search(['zzzz'])] });
  assert.equal(unrelated.claims['no-prior-report'].status, 'open');
  assert.equal(unrelated.fileableAs, null);
  // One related word in one term is enough, and the attacker's description counts as part of the finding.
  for (const terms of [['toy', 'zzzz'], ['toy zzzz'], ['guest']])
    assert.equal((await w.gate({ 'no-prior-report': [await w.search(terms)] })).fileableAs, 'vulnerability', terms.join());
  await writeFile(path.join(w.src, 'toy.txt'), 'toy\n'.repeat(500));
  assert.equal((await w.gate({ 'no-prior-report': [await w.search(['toy'])] })).claims['no-prior-report'].status, 'open', 'a cut hit list');
  await writeFile(path.join(w.src, 'toy.txt'), Buffer.alloc(3 * 1024 * 1024, 'a'));
  assert.equal((await w.gate({ 'no-prior-report': [await w.search(['toy'])] })).claims['no-prior-report'].status, 'open', 'a file too large to read');
});

test('a proof record from before the kernel replay does not count', async t => {
  const w = await junk(t);
  const model = await readFile(path.join(w.root, 'FormalVerify/Models/Toy.lean'));
  const old = await w.ledger.append(makeEvidence({ predicateType: 'fva.proof', producer: { tool: 'fva_verify', toolVersion: 2 }, confidence: 'inferred',
    payload: { status: 'VERIFIED', role: 'counterexample', id: 'x', axioms: [], models: [{ module: 'FormalVerify.Models.Toy', sha256: createHash('sha256').update(model).digest('hex') }] } }));
  assert.equal((await w.gate({ 'counterexample-holds': [old.record.evidenceId] })).tier, 'NOT-ESTABLISHED');
});

test('nothing is established while the ledger is broken, so a dropped review cannot help', async t => {
  const w = await junk(t);
  const claimed = await w.ledger.append(makeEvidence({ predicateType: 'fva.review', producer: { tool: 'fva_record_review', toolVersion: 2 }, confidence: 'inferred',
    claimRef: 'junk#gain-demonstrated', stance: 'contradicts', payload: { reviewer: 'r', reason: 'prints a string', citations: [] } }));
  assert.ok(claimed.entry);
  assert.equal((await w.gate({})).tier, 'NOT-ESTABLISHED');
  const { chain } = files(w.root);
  await writeFile(chain, (await readFile(chain, 'utf8')).trimEnd().split('\n').slice(0, -1).join('\n') + '\n');
  const result = await w.gate({});
  assert.equal(result.tier, 'NOT-ESTABLISHED');
  assert.equal(result.ledger.ok, false);
});
