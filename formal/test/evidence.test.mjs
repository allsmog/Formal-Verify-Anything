import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { canonicalJson, checkEvidenceIntegrity, makeEvidence } from '../src/evidence.mjs';
import { openLedger } from '../src/ledger.mjs';
import { citeSource, searchPriorArt } from '../src/sources.mjs';
import { replay, witness } from '../src/witness.mjs';

const canUnshare = spawnSync('unshare', ['-rn', 'true']).status === 0 && spawnSync('python3', ['-c', '1']).status === 0;

async function scratch(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fva-evidence-'));
  try { return await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

const citation = (overrides = {}) => makeEvidence({ predicateType: 'fva.source-citation', producer: { tool: 't', toolVersion: 1 },
  confidence: 'derived', payload: { path: 'a.ts', lineStart: 1, lineEnd: 1, quote: 'example quote', matched: true, sourceKind: 'code' }, ...overrides });

test('a record seals its content: any edit changes the digest and the ID', () => {
  const record = citation();
  assert.equal(checkEvidenceIntegrity(record), null);
  assert.match(record.evidenceId, /^ev_[0-9a-f]{24}$/);
  const edited = { ...record, payload: { ...record.payload, quote: 'another quote' } };
  assert.equal(checkEvidenceIntegrity(edited), 'content digest mismatch');
  assert.equal(checkEvidenceIntegrity({ ...record, confidence: 'observed' }), 'confidence above authority ceiling');
});

test('a producer cannot claim more authority or confidence than its predicate allows', () => {
  assert.throws(() => citation({ confidence: 'observed' }), /cannot be observed/);
  assert.throws(() => makeEvidence({ predicateType: 'fva.review', producer: {}, confidence: 'derived', payload: {} }), /cannot be derived/);
  assert.throws(() => makeEvidence({ predicateType: 'fva.unknown', producer: {}, confidence: 'inferred', payload: {} }), /unknown evidence predicate/);
});

test('the ledger appends once, reads back, and detects edits, forgeries and gaps', () => scratch(async root => {
  const ledger = await openLedger(root, { create: true });
  const a = citation(), b = citation({ payload: { ...citation().payload, quote: 'second quote' } });
  await ledger.append(a);
  assert.equal((await ledger.append(a)).entry.seq, 1, 'appending the same record again is a no-op');
  await ledger.append(b);
  assert.equal((await ledger.get(a.evidenceId)).ok, true);
  assert.deepEqual((await ledger.verify()).problems, []);
  await assert.rejects(openLedger(path.join(root, 'elsewhere')), /No evidence is recorded/);

  // Editing a stored record is detected.
  const file = path.join(root, '.fva/ledger/records', `${a.evidenceId}.json`);
  await chmod(file, 0o644);
  const original = await readFile(file, 'utf8');
  await writeFile(file, original.replace('example quote', 'edited quote'));
  assert.match((await ledger.get(a.evidenceId)).reason, /content digest mismatch/);
  assert.equal((await ledger.verify()).ok, false);
  await writeFile(file, original);

  // A record written without the key (valid digest, recomputed by hand) is detected.
  const forged = citation({ payload: { ...citation().payload, quote: 'forged quote' } });
  const chainFile = path.join(root, '.fva/ledger/chain.jsonl');
  const chain = (await readFile(chainFile, 'utf8')).trim().split('\n').map(JSON.parse);
  await writeFile(path.join(root, '.fva/ledger/records', `${forged.evidenceId}.json`), JSON.stringify(forged));
  await writeFile(chainFile, [...chain, { seq: 3, evidenceId: forged.evidenceId, contentDigest: forged.contentDigest, previous: chain[1].mac, mac: 'f'.repeat(64) }]
    .map(e => JSON.stringify(e)).join('\n') + '\n');
  assert.match((await ledger.get(forged.evidenceId)).reason, /invalid MAC/);
  assert.match((await ledger.verify()).problems.join(' '), /MAC does not match/);

  // Removing an entry breaks the chain.
  await writeFile(chainFile, JSON.stringify(chain[1]) + '\n');
  assert.match((await ledger.verify()).problems.join(' '), /sequence|link/);
}));

test('a citation is recorded only when the quote is on the cited lines', () => scratch(async dir => {
  await writeFile(path.join(dir, 'config.ts'), 'export class C {\n  /** Whether it is on */\n  enabled: boolean = true;\n}\n');
  const record = await citeSource({ path: 'config.ts', lineStart: 2, lineEnd: 3, quote: 'enabled: boolean = true', sourceKind: 'config-default' }, { roots: [dir] });
  assert.equal(record.predicateType, 'fva.source-citation');
  assert.equal(record.confidence, 'derived');
  assert.equal(record.payload.matched, true);
  await assert.rejects(citeSource({ path: 'config.ts', lineStart: 1, lineEnd: 1, quote: 'enabled: boolean = false', sourceKind: 'code' }, { roots: [dir] }),
    /not in lines 1-1[\s\S]*export class C/);
  await assert.rejects(citeSource({ path: '/etc/hostname', lineStart: 1, lineEnd: 1, quote: 'anything at all', sourceKind: 'code' }, { roots: [dir] }), /outside the source roots/);
  await assert.rejects(citeSource({ path: 'config.ts', lineStart: 3, lineEnd: 2, quote: 'enabled: boolean', sourceKind: 'code' }, { roots: [dir] }), /before lineStart/);
  await assert.rejects(citeSource({ path: 'config.ts', lineStart: 1, lineEnd: 1, quote: 'short', sourceKind: 'code' }, { roots: [dir] }), /8 to 2000/);
}));

test('a model link needs the model to exist and to define the named definition', () => scratch(async dir => {
  const fvaRoot = path.join(dir, 'fva');
  await mkdir(path.join(fvaRoot, 'FormalVerify/Models'), { recursive: true });
  await writeFile(path.join(fvaRoot, 'FormalVerify/Models/Demo.lean'), 'import Init\nnamespace FormalVerify.Models.Demo\ndef check (n : Nat) : Bool := n < 3\nend FormalVerify.Models.Demo\n');
  await writeFile(path.join(dir, 'check.ts'), 'export const check = (n: number) => n < 3;\n');
  const args = { path: 'check.ts', lineStart: 1, lineEnd: 1, quote: 'check = (n: number) => n < 3', sourceKind: 'code' };
  const link = await citeSource({ ...args, about: { model: 'Demo', definition: 'check' } }, { roots: [dir], fvaRoot });
  assert.equal(link.predicateType, 'fva.model-fidelity');
  assert.match(link.payload.modelSha256, /^[0-9a-f]{64}$/);
  await assert.rejects(citeSource({ ...args, about: { model: 'Demo', definition: 'chec' } }, { roots: [dir], fvaRoot }), /does not define chec/);
  await assert.rejects(citeSource({ ...args, about: { model: 'Missing', definition: 'check' } }, { roots: [dir], fvaRoot }), /does not exist/);
}));

test('a prior-art search records its corpus, its hits and its coverage', () => scratch(async dir => {
  await mkdir(path.join(dir, 'advisories'));
  await writeFile(path.join(dir, 'advisories/GHSA-1.md'), '# Coupon reuse\nA coupon could be redeemed twice.\n');
  await writeFile(path.join(dir, 'advisories/GHSA-2.md'), '# Unrelated\nNothing here.\n');
  const record = await searchPriorArt({ corpus: ['advisories'], terms: ['redeemed twice', 'gift card'] }, { roots: [dir] });
  assert.equal(record.predicateType, 'fva.prior-art');
  assert.equal(record.coverage.complete, true);
  assert.equal(record.coverage.filesScanned, 2);
  assert.deepEqual(record.payload.hits.map(h => [h.file, h.line, h.term]), [[path.join('advisories', 'GHSA-1.md'), 2, 'redeemed twice']]);
  const again = await searchPriorArt({ corpus: ['advisories'], terms: ['redeemed twice', 'gift card'] }, { roots: [dir] });
  assert.equal(again.payload.corpusSha256, record.payload.corpusSha256);
  await assert.rejects(searchPriorArt({ corpus: ['advisories'], terms: ['ab'] }, { roots: [dir] }), /at least 3 characters/);
}));

test('the witness records a matched run, an unmatched run and a timeout honestly', () => scratch(async dir => {
  const target = path.join(dir, 'target.txt');
  await writeFile(target, 'v1\n');
  const base = { cwd: dir, decision: 'accept', target, timeoutMs: 10000 };
  const ok = await witness({ ...base, argv: [process.execPath, '-e', 'console.log("status=200")'], expect: 'status=200' });
  assert.equal(ok.payload.matched, true);
  assert.equal(ok.confidence, 'observed');
  assert.equal(ok.environment.isolation, 'none');
  assert.match(ok.limitations.join(' '), /without network isolation/);
  const miss = await witness({ ...base, argv: [process.execPath, '-e', 'console.log("status=403")'], expect: 'status=200' });
  assert.equal(miss.payload.matched, false);
  const slow = await witness({ ...base, timeoutMs: 1000, argv: [process.execPath, '-e', 'setTimeout(() => {}, 20000)'], expect: '.' });
  assert.equal(slow.payload.timedOut, true);
  assert.equal(slow.confidence, 'derived');
  assert.equal(slow.payload.matched, false);
  await assert.rejects(witness({ ...base, decision: 'gain', argv: ['true'], expect: '.' }), /needs --gain/);
  await assert.rejects(witness({ ...base, argv: [], expect: '.' }), /needs a command/);

  const replayed = await replay(ok);
  assert.equal(replayed.matched, true);
  assert.equal(replayed.targetChanged, false);
  await writeFile(target, 'v2\n');
  assert.equal((await replay(ok)).targetChanged, true);
}));

test('loopback-only runs reach 127.0.0.1 and nothing else', { skip: process.platform !== 'darwin' && !canUnshare && 'unshare or python3 is not available' }, () => scratch(async dir => {
  const target = path.join(dir, 'probe.mjs');
  await writeFile(target, `import net from 'node:net';
import dgram from 'node:dgram';
const srv = net.createServer(s => s.end('hi')).listen(0, '127.0.0.1', () => {
  const c = net.connect(srv.address().port, '127.0.0.1');
  c.on('data', d => { console.log('loopback=' + d); srv.close();
    const e = net.connect(443, '1.1.1.1'); e.setTimeout(3000);
    e.on('connect', () => { console.log('external=open'); e.destroy(); });
    e.on('error', err => { console.log('external=' + err.code);
      const u = dgram.createSocket('udp4'); u.send('x', 53, '1.1.1.1', bad => { console.log('udp=' + (bad?.code ?? 'sent')); u.close(); }); });
    e.on('timeout', () => { console.log('external=timeout'); e.destroy(); }); });
});\n`);
  const record = await witness({ argv: [process.execPath, target], cwd: dir, expect: 'loopback=hi\\nexternal=(ENETUNREACH\\nudp=ENETUNREACH|EPERM\\nudp=EPERM)',
    decision: 'value', target, network: 'loopback-only', timeoutMs: 15000 });
  assert.equal(record.environment.isolation, 'loopback-only');
  assert.equal(record.payload.matched, true, record.payload.stdoutHead + record.payload.stderrHead);
}));

test('canonical JSON ignores key order, so equal content always seals to the same ID', () => {
  assert.equal(canonicalJson({ b: 1, a: [{ d: 2, c: null }] }), canonicalJson({ a: [{ c: null, d: 2 }], b: 1 }));
  assert.equal(canonicalJson({ b: 1, a: 2 }), '{"a":2,"b":1}');
  const at = '2026-01-01T00:00:00.000Z';
  const one = citation({ payload: { quote: 'example quote', path: 'a.ts', lineStart: 1, lineEnd: 1, matched: true, sourceKind: 'code' }, producedAt: at });
  const two = citation({ payload: { sourceKind: 'code', matched: true, lineEnd: 1, lineStart: 1, path: 'a.ts', quote: 'example quote' }, producedAt: at });
  assert.equal(one.evidenceId, two.evidenceId);
  assert.equal(checkEvidenceIntegrity(null), 'not a record');
  assert.equal(checkEvidenceIntegrity('ev_x'), 'not a record');
});

test('every way a sealed record can go wrong makes get() refuse it', () => scratch(async root => {
  const ledger = await openLedger(root, { create: true });
  const a = citation(), b = citation({ payload: { ...citation().payload, quote: 'second quote' } });
  await ledger.append(a); await ledger.append(b);
  const dir = path.join(root, '.fva/ledger');
  const chainFile = path.join(dir, 'chain.jsonl');
  const chain = (await readFile(chainFile, 'utf8')).trim().split('\n').map(JSON.parse);
  const recordA = path.join(dir, 'records', `${a.evidenceId}.json`);

  // The record file is missing.
  const kept = await readFile(recordA, 'utf8');
  await rm(recordA, { force: true });
  let got = await ledger.get(a.evidenceId);
  assert.equal(got.ok, false); assert.match(got.reason, /missing/);
  await writeFile(recordA, kept);
  assert.equal((await ledger.get(a.evidenceId)).ok, true);

  // A different, self-consistent record put in its place does not match the sealed digest.
  await chmod(recordA, 0o644);
  await writeFile(recordA, JSON.stringify({ ...b, evidenceId: a.evidenceId }));
  got = await ledger.get(a.evidenceId);
  assert.equal(got.ok, false);
  await writeFile(recordA, kept);

  // Even with the key, an entry spliced in with the wrong predecessor is refused.
  const { createHmac } = await import('node:crypto');
  const key = Buffer.from((await readFile(path.join(root, '.fva/ledger.key'), 'utf8')).trim(), 'hex');
  const spliced = { ...chain[1], previous: 'genesis' };
  spliced.mac = createHmac('sha256', key).update(`${spliced.seq}\n${spliced.evidenceId}\n${spliced.contentDigest}\n${spliced.previous}`).digest('hex');
  await writeFile(chainFile, [chain[0], spliced].map(e => JSON.stringify(e)).join('\n') + '\n');
  got = await ledger.get(b.evidenceId);
  assert.equal(got.ok, false); assert.match(got.reason, /not linked/);

  // A wrong MAC is refused.
  await writeFile(chainFile, [chain[0], { ...chain[1], mac: '0'.repeat(64) }].map(e => JSON.stringify(e)).join('\n') + '\n');
  got = await ledger.get(b.evidenceId);
  assert.equal(got.ok, false); assert.match(got.reason, /invalid MAC/);
  await writeFile(chainFile, chain.map(e => JSON.stringify(e)).join('\n') + '\n');
  assert.equal((await ledger.get(b.evidenceId)).ok, true);
  await assert.rejects(ledger.exportTo('relative/dir', [a.evidenceId]), /absolute/);
}));

test('concurrent writers produce one intact chain, and a stale lock is cleared', () => scratch(async root => {
  const ledger = await openLedger(path.join(root, 'nested', 'fva'), { create: true });
  const records = Array.from({ length: 20 }, (_, i) => citation({ payload: { ...citation().payload, quote: `quote number ${i}` } }));
  await Promise.all(records.map(r => ledger.append(r)));
  const verified = await ledger.verify();
  assert.equal(verified.ok, true, verified.problems.join('; '));
  assert.equal(verified.length, 20);
  const { utimes } = await import('node:fs/promises');
  const lock = path.join(root, 'nested/fva/.fva/ledger/.lock');
  await mkdir(lock);
  const old = new Date(Date.now() - 120000);
  await utimes(lock, old, old);
  await ledger.append(citation({ payload: { ...citation().payload, quote: 'after a stale lock' } }));
  assert.equal((await ledger.verify()).length, 21);
}));

test('two writers creating the ledger key at once end up with one key', () => scratch(async root => {
  const [a, b] = await Promise.all([openLedger(root, { create: true }), openLedger(root, { create: true })]);
  const record = citation();
  await a.append(record);
  assert.equal((await b.get(record.evidenceId)).ok, true);
}));
