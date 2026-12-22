import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { appendFile, chmod, cp, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { GuardError } from './guard.mjs';
import { checkEvidenceIntegrity } from './evidence.mjs';

// The evidence ledger. Append-only: a record is written once and never changed.
// Each chain entry carries an HMAC over the record's digest and the previous
// entry's MAC, keyed by a secret in <root>/.fva/ledger.key. A hash alone would not
// stop an agent with shell access from writing a "valid" record itself; the MAC
// means a forger must read the key, which an audit of the agent's actions shows.
// The key protects provenance, not confidentiality: anyone who can read the FVA
// root can verify, and anyone who reads the key can forge.
// head.json holds an authenticated count of the entries, so dropping the last lines
// of the chain is noticed. Restoring an older copy of the whole ledger, head
// included, cannot be noticed from these files alone.

const GENESIS = 'genesis';
const LOCK_STALE_MS = 30000;
const LOCK_TIMEOUT_MS = 15000;

const ledgerDir = root => path.join(root, '.fva', 'ledger');
const keyFile = root => path.join(root, '.fva', 'ledger.key');
const chainFile = root => path.join(ledgerDir(root), 'chain.jsonl');
const headFile = root => path.join(ledgerDir(root), 'head.json');
const recordFile = (root, id) => path.join(ledgerDir(root), 'records', `${id}.json`);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function loadKey(root, { create }) {
  try { return Buffer.from((await readFile(keyFile(root), 'utf8')).trim(), 'hex'); }
  catch (error) {
    if (error.code !== 'ENOENT') throw new GuardError(`the ledger key at ${keyFile(root)} is unreadable: ${error.message}`);
    const found = await Promise.all([chainFile(root), headFile(root)].map(file => stat(file).catch(() => null)));
    if (found.some(Boolean)) throw new GuardError(`the ledger key is missing at ${keyFile(root)}, so the entries of this ledger cannot be checked`);
    if (!create) throw Object.assign(new GuardError(`No evidence is recorded in ${root} yet`), { code: 'empty_ledger' });
  }
  await mkdir(path.dirname(keyFile(root)), { recursive: true });
  await withLedgerLock(root, async () => {
    try { await writeFile(keyFile(root), randomBytes(32).toString('hex') + '\n', { flag: 'wx', mode: 0o600 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; return; }
    // A new key starts a new ledger. From here on a missing head is a problem, never a fresh start.
    const key = Buffer.from((await readFile(keyFile(root), 'utf8')).trim(), 'hex');
    if (!(await readChain(root)).length) await writeHead(root, key, []);
  });
  await chmod(keyFile(root), 0o600);
  return Buffer.from((await readFile(keyFile(root), 'utf8')).trim(), 'hex');
}

const macOf = (key, entry) => createHmac('sha256', key)
  .update(`${entry.seq}\n${entry.evidenceId}\n${entry.contentDigest}\n${entry.previous}`).digest('hex');

const sameMac = (a, b) => typeof a === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

async function readChain(root) {
  let text;
  try { text = await readFile(chainFile(root), 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  return text.split('\n').filter(Boolean).map((line, index) => {
    try { return JSON.parse(line); }
    catch { throw new GuardError(`ledger chain line ${index + 1} is not JSON`); }
  });
}

const headMac = (key, head) => createHmac('sha256', key).update(`head\n${head.length}\n${head.last}`).digest('hex');

async function writeHead(root, key, chain) {
  const head = { version: 1, length: chain.length, last: chain.at(-1)?.mac ?? GENESIS };
  const staging = `${headFile(root)}.${process.pid}.tmp`;
  await writeFile(staging, JSON.stringify({ ...head, mac: headMac(key, head) }) + '\n', { mode: 0o644 });
  await rename(staging, headFile(root));
}

/**
 * Compare the chain with its sealed length. A chain longer than the head is fine: a
 * crash between the two writes leaves that, and every entry has its own MAC.
 */
async function headProblem(root, key, chain) {
  let head;
  try { head = JSON.parse(await readFile(headFile(root), 'utf8')); }
  catch (error) {
    return error.code === 'ENOENT'
      ? 'the ledger has no head file, so removed entries would not be noticed. If this ledger was made by an older version, check its entries and run: fva ledger adopt'
      : 'the ledger head file is unreadable';
  }
  if (!Number.isSafeInteger(head?.length) || head.length < 0 || !sameMac(head.mac, headMac(key, head))) return 'the ledger head has an invalid MAC';
  if (chain.length < head.length) return `the chain holds ${chain.length} entries but ${head.length} were sealed; entries were removed`;
  if ((head.length ? chain[head.length - 1].mac : GENESIS) !== head.last) return `entry ${head.length} is not the one the head sealed`;
  return null;
}

export const ledgerLockPath = root => path.join(ledgerDir(root), '.lock');

/**
 * Run fn while holding the ledger's directory lock. A lock older than staleMs is
 * taken over, even when its directory is not empty. The lock is released when fn
 * returns or throws, and releasing tolerates a lock another owner already
 * removed. The options exist so tests can use short timings and observe the
 * stale check; production callers use the defaults.
 */
export async function withLedgerLock(root, fn, { staleMs = LOCK_STALE_MS, timeoutMs = LOCK_TIMEOUT_MS, statLock = stat } = {}) {
  const lock = ledgerLockPath(root);
  await mkdir(ledgerDir(root), { recursive: true });
  const started = Date.now();
  for (;;) {
    try { await mkdir(lock); break; }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const age = await statLock(lock).then(s => Date.now() - s.mtimeMs, () => 0);
      if (age > staleMs) { await rm(lock, { recursive: true, force: true }); continue; }
      if (Date.now() - started > timeoutMs) throw new GuardError('the evidence ledger is locked by another writer');
      await sleep(25);
    }
  }
  try { return await fn(); } finally { await rm(lock, { recursive: true, force: true }); }
}
const withLock = (root, fn) => withLedgerLock(root, fn);

/** Open the ledger of an FVA root. `create` makes the key on first use; readers never create one. */
export async function openLedger(root, { create = false } = {}) {
  const key = await loadKey(root, { create });

  async function append(record) {
    const problem = checkEvidenceIntegrity(record);
    if (problem) throw new GuardError(`refusing a damaged evidence record: ${problem}`);
    return withLock(root, async () => {
      const chain = await readChain(root);
      const damaged = await headProblem(root, key, chain) ?? (await verifyEntries(chain)).problems[0];
      if (damaged) throw new GuardError(`refusing to extend the evidence ledger: ${damaged}`);
      const existing = chain.find(entry => entry.evidenceId === record.evidenceId);
      if (existing) {
        if (existing.contentDigest !== record.contentDigest) throw new GuardError(`evidence ${record.evidenceId} already exists with different content`);
        return { record, entry: existing };
      }
      const previous = chain.length ? chain.at(-1).mac : GENESIS;
      const entry = { seq: chain.length + 1, evidenceId: record.evidenceId, contentDigest: record.contentDigest, previous };
      entry.mac = macOf(key, entry);
      await mkdir(path.dirname(recordFile(root, record.evidenceId)), { recursive: true });
      await writeFile(recordFile(root, record.evidenceId), JSON.stringify(record, null, 2) + '\n', { flag: 'w', mode: 0o444 });
      await appendFile(chainFile(root), JSON.stringify(entry) + '\n');
      await writeHead(root, key, [...chain, entry]);
      return { record, entry };
    });
  }

  /** Walk the whole chain: the sealed length, every link, every MAC, every record digest. */
  async function verify() {
    const chain = await readChain(root);
    const damaged = await headProblem(root, key, chain);
    const { problems, head } = await verifyEntries(chain);
    if (damaged) problems.unshift(damaged);
    return { ok: problems.length === 0, length: chain.length, head, problems };
  }

  /** Seal the length of a ledger made before head files existed. A person decides this, after checking its entries. */
  async function adopt() {
    return withLock(root, async () => {
      if (await stat(headFile(root)).then(() => true, () => false)) throw new GuardError('the ledger already has a head file');
      const chain = await readChain(root);
      const { problems, head } = await verifyEntries(chain);
      if (problems.length) throw new GuardError(`the ledger has problems: ${problems.join('; ')}`);
      await writeHead(root, key, chain);
      return { ok: true, length: chain.length, head };
    });
  }

  async function verifyEntries(chain) {
    const problems = [];
    let previous = GENESIS;
    const seen = new Set();
    for (const [index, entry] of chain.entries()) {
      const where = `entry ${index + 1} (${entry.evidenceId})`;
      if (entry.seq !== index + 1) problems.push(`${where}: sequence ${entry.seq} out of order`);
      if (entry.previous !== previous) problems.push(`${where}: link to the previous entry is broken`);
      if (!sameMac(entry.mac, macOf(key, entry))) problems.push(`${where}: MAC does not match; the entry was not written by this ledger`);
      if (seen.has(entry.evidenceId)) problems.push(`${where}: duplicate evidence ID`);
      seen.add(entry.evidenceId);
      const record = await readFile(recordFile(root, entry.evidenceId), 'utf8').then(JSON.parse, () => null);
      if (!record) problems.push(`${where}: record file is missing`);
      else {
        const damage = checkEvidenceIntegrity(record);
        if (damage) problems.push(`${where}: ${damage}`);
        else if (record.contentDigest !== entry.contentDigest) problems.push(`${where}: record differs from the sealed digest`);
      }
      previous = entry.mac;
    }
    return { problems, head: previous };
  }

  /** Read one record and prove it is the one the chain sealed. */
  async function get(evidenceId) {
    const chain = await readChain(root);
    const index = chain.findIndex(entry => entry.evidenceId === evidenceId);
    if (index < 0) return { ok: false, reason: `evidence ${evidenceId} is not in the ledger` };
    const entry = chain[index];
    if (!sameMac(entry.mac, macOf(key, entry))) return { ok: false, reason: `evidence ${evidenceId} has an invalid MAC` };
    if (entry.previous !== (index ? chain[index - 1].mac : GENESIS)) return { ok: false, reason: `evidence ${evidenceId} is not linked to its predecessor` };
    const record = await readFile(recordFile(root, evidenceId), 'utf8').then(JSON.parse, () => null);
    if (!record) return { ok: false, reason: `evidence ${evidenceId} record file is missing` };
    const damage = checkEvidenceIntegrity(record);
    if (damage) return { ok: false, reason: `evidence ${evidenceId}: ${damage}` };
    if (record.contentDigest !== entry.contentDigest) return { ok: false, reason: `evidence ${evidenceId} differs from the sealed digest` };
    return { ok: true, record, entry };
  }

  /** Copy records and their chain entries next to a project's receipts, for people to read. */
  async function exportTo(exportDir, ids) {
    if (typeof exportDir !== 'string' || !path.isAbsolute(exportDir)) throw new GuardError('exportDir must be an absolute path');
    const chain = await readChain(root);
    const out = path.join(exportDir, '.fva-ledger');
    await mkdir(path.join(out, 'records'), { recursive: true });
    const wanted = new Set(ids);
    for (const entry of chain.filter(e => wanted.has(e.evidenceId)))
      await cp(recordFile(root, entry.evidenceId), path.join(out, 'records', `${entry.evidenceId}.json`), { force: true });
    await writeFile(path.join(out, 'chain.jsonl'), chain.map(e => JSON.stringify(e)).join('\n') + (chain.length ? '\n' : ''));
    return out;
  }

  /** The chain entries in order. Callers read records through get(), which checks each one. */
  async function entries() { return readChain(root); }

  return { append, verify, adopt, get, entries, exportTo, root };
}
