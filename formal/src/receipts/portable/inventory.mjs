// Signed release inventory with locked worker manifests (FVA-064), provider
// upgrade, rollback and retirement (FVA-065) and the supported set with its
// limitations register (FVA-068).
//
// The inventory is a canonical JSON document. A protected builder signs it
// with the `release-inventory` purpose; the statement's inputs are the digests
// of every worker entry and its outputs are the release artifacts. Consumers
// resolve a worker only from a verified inventory, only at the exact locked
// version, and only when the worker is in the supported set: both conformance
// and independent replay passed with evidence digests and every lock field is
// pinned. Status is derived, never asserted: a hand-edited "supported" is
// refused. Lifecycle operations change exactly one worker entry, so rolling
// back one provider leaves every other worker digest, and every result bound
// to it, unchanged.
import { isDeepStrictEqual } from 'node:util';
import { makeStatement, signStatement, verifyAttestation } from './identity.mjs';
import {
  PortableError, byteOrder, canonicalBytesOf, exactKeys, fail, isIsoTime, isName, isPlainObject, isSha256, isText,
  parseCanonical, safeText, sha256Hex,
} from './common.mjs';

export const INVENTORY_SCHEMA = 'fva.portable.release-inventory/1';
export const INVENTORY_FORMAT = 'fva.portable.release-inventory';
export const QUALIFICATION_STATUSES = Object.freeze(['passed', 'failed', 'not-run']);
export const WORKER_STATUSES = Object.freeze(['supported', 'experimental', 'retired']);
export const MAX_PREVIOUS = 16;
const ARTIFACT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const NOT_RUN = Object.freeze({ status: 'not-run', evidenceSha256: null });

function validateQualification(value, label) {
  exactKeys(value, ['conformance', 'independentReplay'], [], label);
  for (const key of ['conformance', 'independentReplay']) {
    exactKeys(value[key], ['status', 'evidenceSha256'], [], `${label}.${key}`);
    if (!QUALIFICATION_STATUSES.includes(value[key].status)) fail('malformed', `${label}.${key}.status is unknown`);
    if (value[key].evidenceSha256 !== null && !isSha256(value[key].evidenceSha256)) fail('malformed', `${label}.${key}.evidenceSha256 is invalid`);
  }
}

/** Blockers that keep a worker out of the supported set, derived from its own fields. */
export function workerBlockers(worker) {
  const blockers = [];
  for (const [field, value] of Object.entries(worker.lock)) if (value === null) blockers.push(`unpinned:${field}`);
  const q = worker.qualification;
  if (q.conformance.status !== 'passed' || q.conformance.evidenceSha256 === null) blockers.push('conformance');
  if (q.independentReplay.status !== 'passed' || q.independentReplay.evidenceSha256 === null) blockers.push('independent-replay');
  return blockers.sort(byteOrder);
}

const deriveStatus = worker => (worker.retirement !== null ? 'retired' : workerBlockers(worker).length ? 'experimental' : 'supported');

/** Fill in derived status and blockers for a worker draft. */
export function makeWorker({ provider, version, lock, qualification = { conformance: NOT_RUN, independentReplay: NOT_RUN }, limitations = [], retirement = null, previous = [] }) {
  const worker = { provider, version, lock: { ...lock }, qualification: structuredClone(qualification), limitations: [...limitations], retirement, previous: structuredClone(previous) };
  validateWorkerCore(worker, `worker ${safeText(provider, 40)}`);
  return { ...worker, status: deriveStatus(worker), blockers: workerBlockers(worker) };
}

function validateWorkerCore(worker, label, { nested = false } = {}) {
  if (!isName(worker.provider) || !isText(worker.version, 256)) fail('malformed', `${label} needs a provider name and version`);
  if (!isPlainObject(worker.lock) || !Object.keys(worker.lock).length) fail('malformed', `${label}.lock must be a nonempty object`);
  for (const [field, value] of Object.entries(worker.lock))
    if (!isName(field) || (value !== null && !isText(value, 256))) fail('malformed', `${label}.lock.${safeText(field, 40)} must be text or null`);
  validateQualification(worker.qualification, `${label}.qualification`);
  if (!Array.isArray(worker.limitations) || worker.limitations.some(item => !isText(item, 1000))) fail('malformed', `${label}.limitations must be text`);
  if (worker.retirement !== null) {
    exactKeys(worker.retirement, ['reason', 'at'], [], `${label}.retirement`);
    if (!isText(worker.retirement.reason, 1000) || !isIsoTime(worker.retirement.at)) fail('malformed', `${label}.retirement is invalid`);
  }
  if (!nested) {
    if (!Array.isArray(worker.previous) || worker.previous.length > MAX_PREVIOUS) fail('malformed', `${label}.previous is invalid`);
    for (const [index, snapshot] of worker.previous.entries()) validateWorker(snapshot, `${label}.previous[${index}]`, { nested: true });
  }
}

function validateWorker(worker, label, { nested = false } = {}) {
  const keys = ['provider', 'version', 'lock', 'qualification', 'limitations', 'retirement', 'status', 'blockers'];
  exactKeys(worker, nested ? keys : [...keys, 'previous'], [], label);
  validateWorkerCore(worker, label, { nested });
  if (worker.status !== deriveStatus(worker) || !isDeepStrictEqual(worker.blockers, workerBlockers(worker)))
    fail('status_mismatch', `${label} declares a status or blockers that its qualification does not support`);
}

/** Validate an inventory object (closed schema, derived fields, sorted unique names). */
export function validateInventory(inventory) {
  exactKeys(inventory, ['schema', 'release', 'runtime', 'workers', 'artifacts', 'missing'], [], 'inventory');
  if (inventory.schema !== INVENTORY_SCHEMA) fail('unsupported_version', 'Unsupported inventory schema');
  exactKeys(inventory.release, ['product', 'channel', 'package'], [], 'release');
  for (const key of ['product', 'channel', 'package']) if (!isText(inventory.release[key], 64)) fail('malformed', `release.${key} is invalid`);
  if (!isPlainObject(inventory.runtime)) fail('malformed', 'runtime must be an object');
  for (const [key, value] of Object.entries(inventory.runtime)) if (!isName(key) || !isText(value, 256)) fail('malformed', 'runtime entries must be text');
  const sortedUnique = (items, key, label) => {
    if (!Array.isArray(items) || items.length > 10_000) fail('malformed', `${label} must be an array`);
    if (items.some(item => !isPlainObject(item) || typeof item[key] !== 'string')) fail('malformed', `${label} entries must name a ${key}`);
    for (let i = 1; i < items.length; i++) if (byteOrder(items[i - 1][key], items[i][key]) >= 0) fail('malformed', `${label} must be sorted and unique`);
  };
  sortedUnique(inventory.workers, 'provider', 'workers');
  for (const worker of inventory.workers) validateWorker(worker, `worker ${safeText(worker?.provider, 40)}`);
  sortedUnique(inventory.artifacts, 'name', 'artifacts');
  for (const artifact of inventory.artifacts) {
    exactKeys(artifact, ['name', 'sha256', 'bytes'], [], 'artifact');
    if (!ARTIFACT_NAME.test(artifact.name) || !isSha256(artifact.sha256) || !Number.isSafeInteger(artifact.bytes) || artifact.bytes < 0)
      fail('malformed', 'Invalid artifact descriptor');
  }
  sortedUnique(inventory.missing, 'name', 'missing');
  for (const item of inventory.missing) {
    exactKeys(item, ['name', 'reason', 'critical'], [], 'missing');
    if (!isName(item.name) || !['private', 'redacted', 'withheld', 'unavailable'].includes(item.reason) || typeof item.critical !== 'boolean')
      fail('malformed', 'Invalid missing descriptor');
    if (inventory.artifacts.some(artifact => artifact.name === item.name)) fail('malformed', 'An input cannot be both present and missing');
  }
  return inventory;
}

const LEAN_LIMITATIONS = Object.freeze([
  'Lean replay trusts the installed toolchain and Mathlib packages bound by pin-file digests.',
  'Two fresh processes on one machine are independent runs of one engine, not independent checkers.',
]);
const FINITE_LIMITATIONS = Object.freeze(['Finite checking covers only the declared queue model and its stated bounds.']);
const ANNEAL_LIMITATIONS = Object.freeze(['Anneal results are informational until the pinned image is qualified on the stated target.']);

/**
 * Derive worker entries from the repository's release.json. Qualification
 * records are supplied by the caller from real conformance and replay runs;
 * absent records are "not-run", so no provider is supported by default.
 */
export function workersFromRelease(release, qualifications = {}) {
  if (!isPlainObject(release) || !isPlainObject(release.providers)) fail('malformed', 'release.json must contain providers');
  const q = name => qualifications[name] ?? { conformance: NOT_RUN, independentReplay: NOT_RUN };
  const workers = [];
  if (typeof release.lean === 'string')
    workers.push(makeWorker({ provider: 'lean', version: release.lean, lock: { toolchain: release.lean }, qualification: q('lean'), limitations: LEAN_LIMITATIONS }));
  const finite = release.providers.finite;
  if (isPlainObject(finite))
    workers.push(makeWorker({ provider: 'finite', version: String(finite.version), lock: { protocol: String(finite.version), scope: finite.scope ?? null },
      qualification: q('finite'), limitations: FINITE_LIMITATIONS }));
  const anneal = release.providers.anneal;
  if (isPlainObject(anneal)) {
    const planned = anneal.qualification !== 'qualified';
    workers.push(makeWorker({ provider: 'anneal', version: String(anneal.revision),
      lock: { revision: anneal.revision ?? null, leanToolchain: anneal.leanToolchain ?? null, target: anneal.target ?? null, imageDigest: anneal.imageDigest ?? null },
      qualification: q('anneal'),
      limitations: [...ANNEAL_LIMITATIONS, ...(planned ? [`Release metadata marks qualification as ${safeText(anneal.qualification ?? 'unset', 40)}.`] : [])] }));
  }
  return workers.sort((a, b) => byteOrder(a.provider, b.provider));
}

/**
 * Build an inventory. Artifacts are in-memory bytes supplied by the caller;
 * nothing is read from or copied on disk.
 * @param {{release: object, workers: object[], artifacts?: {name: string, bytes: Uint8Array}[], missing?: object[]}} input
 */
export function buildReleaseInventory({ release, workers, artifacts = [], missing = [] }) {
  const inventory = {
    schema: INVENTORY_SCHEMA,
    release: { product: release.product, channel: release.channel, package: release.package },
    runtime: Object.fromEntries([['node', release.node], ['lean', release.lean]].filter(([, v]) => typeof v === 'string')),
    workers: [...workers].sort((a, b) => byteOrder(a.provider, b.provider)),
    artifacts: artifacts.map(({ name, bytes }) => {
      if (!(bytes instanceof Uint8Array)) fail('malformed', 'Artifact bytes must be a Buffer or Uint8Array');
      return { name, sha256: sha256Hex(bytes), bytes: bytes.length };
    }).sort((a, b) => byteOrder(a.name, b.name)),
    missing: missing.map(({ name, reason, critical }) => ({ name, reason, critical })).sort((a, b) => byteOrder(a.name, b.name)),
  };
  return validateInventory(inventory);
}

/** The canonical file bytes of an inventory (canonical JSON plus one newline). */
export const inventoryBytes = inventory => Buffer.concat([canonicalBytesOf(validateInventory(inventory)), Buffer.from('\n')]);

/** Digest of one worker entry. Results bound to a worker cite this digest. */
export const workerDigest = worker => sha256Hex(canonicalBytesOf(worker));

/** The statement expectation for an inventory, computed only from the inventory itself. */
export function inventoryExpectation(inventory, inventorySha256) {
  return {
    purpose: 'release-inventory', format: INVENTORY_FORMAT, manifestSha256: inventorySha256,
    inputs: inventory.workers.map(worker => ({ name: `worker:${worker.provider}`, sha256: workerDigest(worker) })),
    outputs: inventory.artifacts.map(artifact => ({ name: `artifact:${artifact.name}`, sha256: artifact.sha256 })),
  };
}

/** Builder side: produce inventory bytes and a signed envelope. */
export function signReleaseInventory(inventory, { privateKey, keyId, identity, revision, issuedAt }) {
  const bytes = inventoryBytes(inventory);
  const inventorySha256 = sha256Hex(bytes);
  const expected = inventoryExpectation(inventory, inventorySha256);
  const signed = signStatement(makeStatement({ ...expected, subject: { format: expected.format, manifestSha256: inventorySha256 }, keyId, identity, revision, issuedAt }), privateKey);
  return { inventoryBytes: bytes, inventorySha256, ...signed };
}

/**
 * Verify an inventory and its attestation. Optionally verify artifact bytes.
 * @param {object} options
 * @param {Buffer} options.inventoryBytes
 * @param {Buffer|object} options.envelope
 * @param {object} options.policy
 * @param {Map<string, Uint8Array>} [options.artifacts] every listed artifact, by name. Without it the
 *   result carries `artifactsChecked: false`: the signature covers their digests, not their bytes.
 */
export function verifyReleaseInventory({ inventoryBytes: bytes, envelope, policy, artifacts, now, revision }) {
  let inventory;
  try {
    if (!(bytes instanceof Uint8Array) || bytes.length > 4 * 1024 * 1024) fail('malformed', 'Inventory bytes required');
    if (bytes[bytes.length - 1] !== 0x0a) fail('noncanonical', 'Inventory file must end with one newline');
    inventory = validateInventory(parseCanonical(bytes.subarray(0, -1), 'inventory'));
  } catch (error) {
    if (error instanceof PortableError) return { status: 'REFUSED', reason: `inventory_${error.code}`, message: error.message };
    throw error;
  }
  const inventorySha256 = sha256Hex(bytes);
  const approval = verifyAttestation({ envelope, policy, now, expect: { ...inventoryExpectation(inventory, inventorySha256), revision } });
  if (approval.status !== 'APPROVED') return { status: 'REFUSED', reason: `attestation_${approval.reason}`, inventorySha256 };
  if (artifacts !== undefined) {
    if (!(artifacts instanceof Map)) return { status: 'REFUSED', reason: 'artifacts_must_be_map', inventorySha256 };
    for (const name of artifacts.keys())
      if (!inventory.artifacts.some(artifact => artifact.name === name)) return { status: 'REFUSED', reason: 'artifact_unlisted', artifact: safeText(name, 128), inventorySha256 };
    for (const artifact of inventory.artifacts) {
      const supplied = artifacts.get(artifact.name);
      if (!supplied) return { status: 'REFUSED', reason: 'artifact_missing', artifact: artifact.name, inventorySha256 };
      if (supplied.length !== artifact.bytes || sha256Hex(supplied) !== artifact.sha256) return { status: 'REFUSED', reason: 'artifact_mismatch', artifact: artifact.name, inventorySha256 };
    }
  }
  return { status: 'APPROVED', reason: null, artifactsChecked: artifacts !== undefined, inventorySha256, inventory, builder: { keyId: approval.keyId, identity: approval.identity, revision: approval.revision },
    replayable: !inventory.missing.some(item => item.critical) };
}

/**
 * Resolve the locked worker for a cold install. Only a verified inventory,
 * only the exact listed version, only supported workers unless the caller
 * explicitly opts into an experimental one (which can never satisfy a
 * mandatory check).
 */
export function resolveWorker(verified, { provider, version, allowExperimental = false }) {
  if (verified?.status !== 'APPROVED' || !verified.inventory) return { status: 'REFUSED', reason: 'unverified_inventory' };
  const worker = verified.inventory.workers.find(entry => entry.provider === provider);
  if (!worker) return { status: 'REFUSED', reason: 'unknown_provider' };
  if (worker.status === 'retired') return { status: 'REFUSED', reason: 'retired', retirement: worker.retirement };
  if (version !== worker.version) return { status: 'REFUSED', reason: 'version_not_approved', approvedVersion: worker.version };
  if (worker.status !== 'supported' && !allowExperimental) return { status: 'REFUSED', reason: 'not_supported', blockers: [...worker.blockers] };
  return { status: 'RESOLVED', reason: null, provider, version: worker.version, lock: { ...worker.lock }, workerSha256: workerDigest(worker),
    supportLevel: worker.status, mandatoryCheckEligible: worker.status === 'supported' };
}

const snapshot = ({ previous, ...rest }) => structuredClone(rest);

function replaceWorker(inventory, provider, update) {
  validateInventory(inventory);
  const index = inventory.workers.findIndex(worker => worker.provider === provider);
  if (index < 0) fail('unknown_provider', `No worker for provider ${safeText(provider, 40)}`);
  const workers = inventory.workers.map(worker => structuredClone(worker));
  workers[index] = update(workers[index]);
  return validateInventory({ ...structuredClone(inventory), workers });
}

/**
 * Upgrade one provider to a new locked version. The previous entry is kept
 * for rollback. The new version starts from its own qualification records, so
 * an unqualified upgrade is experimental until conformance and replay pass.
 */
export function upgradeWorker(inventory, provider, { version, lock, qualification, limitations }) {
  return replaceWorker(inventory, provider, current => {
    if (current.status === 'retired') fail('retired', 'A retired provider cannot be upgraded; register a new provider entry instead');
    if (current.version === version) fail('same_version', 'Upgrade must change the version');
    const previous = [...current.previous, snapshot(current)];
    if (previous.length > MAX_PREVIOUS) previous.shift();
    return makeWorker({ provider, version, lock, qualification, limitations: limitations ?? current.limitations, previous });
  });
}

/** Restore the most recent previous entry of one provider. Other workers are untouched. */
export function rollbackWorker(inventory, provider) {
  return replaceWorker(inventory, provider, current => {
    if (current.status === 'retired') fail('retired', 'A retired provider cannot be rolled back; register a new provider entry instead');
    if (!current.previous.length) fail('no_previous_version', 'Nothing to roll back to');
    const restored = current.previous[current.previous.length - 1];
    return makeWorker({ ...restored, previous: current.previous.slice(0, -1) });
  });
}

/**
 * Retire one provider. Its entry stays in the inventory, so evidence that
 * cites it remains inspectable, but resolution refuses it and it can never
 * re-enter the supported set without a new entry.
 */
export function retireWorker(inventory, provider, { reason, at = new Date().toISOString() }) {
  return replaceWorker(inventory, provider, current => makeWorker({ ...current, retirement: { reason, at } }));
}

/** Providers whose worker entry differs between two inventories. */
export function changedProviders(before, after) {
  const names = [...new Set([...before.workers, ...after.workers].map(worker => worker.provider))].sort(byteOrder);
  const digestIn = (inventory, name) => {
    const worker = inventory.workers.find(entry => entry.provider === name);
    return worker ? workerDigest(worker) : null;
  };
  return names.filter(name => digestIn(before, name) !== digestIn(after, name));
}

/** Supported set and limitations register for a stable scope (FVA-068). */
export function limitationsRegister(inventory) {
  validateInventory(inventory);
  const rows = inventory.workers.map(worker => ({
    provider: worker.provider, version: worker.version, status: worker.status, blockers: [...worker.blockers],
    limitations: [...worker.limitations], retirement: worker.retirement,
  }));
  return {
    release: { ...inventory.release },
    supported: rows.filter(row => row.status === 'supported').map(row => row.provider),
    rows,
    missingInputs: inventory.missing.map(item => ({ ...item })),
  };
}

const HTML = { '&': '&amp;', '<': '&lt;', '>': '&gt;' };
/** Plain text for one Markdown table cell: no HTML, links, images or code spans. */
const cell = value => safeText(value, 400).replace(/[\\|`[\]]/g, '\\$&').replace(/[&<>]/g, char => HTML[char]);

/** Render the limitations register as a Markdown table. All values are escaped text. */
export function renderLimitationsRegister(inventory) {
  const register = limitationsRegister(inventory);
  const lines = [
    `# Limitations register for ${cell(register.release.product)} (${cell(register.release.channel)})`,
    '',
    `Supported set: ${register.supported.length ? register.supported.map(cell).join(', ') : 'none'}`,
    '',
    '| Provider | Version | Status | Blockers | Limitations |',
    '|---|---|---|---|---|',
    ...register.rows.map(row => `| ${cell(row.provider)} | ${cell(row.version)} | ${cell(row.status)} | ${row.blockers.map(cell).join(', ') || 'none'} | ${row.limitations.map(cell).join(' ') || 'none recorded'} |`),
  ];
  if (register.missingInputs.length) {
    lines.push('', '| Missing input | Reason | Critical |', '|---|---|---|',
      ...register.missingInputs.map(item => `| ${cell(item.name)} | ${cell(item.reason)} | ${item.critical ? 'yes' : 'no'} |`));
  }
  return `${lines.join('\n')}\n`;
}
