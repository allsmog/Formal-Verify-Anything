// Conservative legacy archive reader and side-by-side migration (FVA-060).
//
// A legacy archive is the directory fva_verify writes under
// .fva/receipts/<id>-<hash12>/ or copies to an export directory:
//
//   receipt.json  problem.json  <id>.lean  models/<Name>.lean
//
// The reader opens only these allowlisted regular files, read-only, bounded,
// without following links. Any other entry is listed by name and never read.
// Migration writes a NEW directory with a canonical migration manifest plus
// content-addressed copies of exactly those bytes; the original archive is
// never modified, renamed or deleted.
//
// Rules:
//  * A historical status string never becomes a verification. `admitted` is
//    always false and `verification` is always "none". Credit requires a fresh
//    local check through the Lean bundle path.
//  * Provenance the legacy format did not record (builder, toolchain pins,
//    dependency closure) is "unknown" or "unavailable", never inferred.
//  * Contradictions between legacy fields are findings that make the affected
//    field unknown; nothing is silently selected.
import path from 'node:path';
import { GuardError, checkStatementDigests, validateProblem, validateStandalone } from '../../guard.mjs';
import { readProofDigests } from '../../tools.mjs';
import { scanForSecrets } from '../lean-bundle.mjs';
import {
  PortableError, byteOrder, canonicalBytesOf, exactKeys, fail, isPlainObject, isSha256, listDirectory, parseJsonBytes,
  publishDirectory, readFileBounded, safeText, sha256Hex,
} from './common.mjs';

export const MIGRATION_FORMAT = 'fva.portable.migration';
export const MIGRATION_VERSION = 1;
export const LEGACY_READER = Object.freeze({ name: 'fva.portable.legacy-reader', version: 1 });
export const LEGACY_LAYOUT = 'fva_verify-receipt-directory';
export const LEGACY_LIMITS = Object.freeze({ fileBytes: 16 * 1024 * 1024, totalBytes: 256 * 1024 * 1024, models: 64, manifestBytes: 4 * 1024 * 1024 });
export const MIGRATION_LIMITATIONS = Object.freeze([
  'A migrated archive is historical evidence only. Its recorded status is never admitted as a verification.',
  'Legacy receipts record no builder identity, toolchain pin digests or dependency closure; these remain unknown.',
  'A ledger evidence ID is shown as claimed and unverified because the ledger key is never exported.',
  'The guard check here is static. Credit requires exporting a Lean bundle and running a fresh local replay.',
]);

const PROOF_NAME = /^[A-Za-z_][A-Za-z0-9_']{0,127}\.lean$/;
const MODEL_NAME = /^[A-Za-z][A-Za-z0-9_]{0,127}\.lean$/;
const IDENT = /^[A-Za-z_][A-Za-z0-9_']{0,127}$/;
const ROLES = Object.freeze({ 'receipt.json': 'legacy-receipt', 'problem.json': 'legacy-problem' });

/**
 * Read a legacy archive directory. Returns the allowlisted bytes and a list of
 * unrecognized entries, or throws PortableError on an unsafe layout.
 */
export async function readLegacyArchive(dir) {
  const root = path.resolve(dir);
  const top = await listDirectory(root, 'legacy archive');
  const files = new Map();
  const unrecognized = [];
  let total = 0;
  const take = async (name, file, role) => {
    const bytes = await readFileBounded(file, LEGACY_LIMITS.fileBytes, name);
    total += bytes.length;
    if (total > LEGACY_LIMITS.totalBytes) fail('limit_exceeded', 'Legacy archive exceeds the total size limit');
    files.set(name, { role, bytes });
  };
  const proofNames = top.filter(entry => entry.kind === 'file' && PROOF_NAME.test(entry.name)).map(entry => entry.name);
  for (const entry of top) {
    if (entry.kind === 'file' && Object.hasOwn(ROLES, entry.name)) await take(entry.name, path.join(root, entry.name), ROLES[entry.name]);
    else if (entry.kind === 'file' && proofNames.length === 1 && entry.name === proofNames[0]) await take(entry.name, path.join(root, entry.name), 'legacy-proof-source');
    else if (entry.kind === 'dir' && entry.name === 'models') {
      const models = await listDirectory(path.join(root, 'models'), 'models');
      if (models.length > LEGACY_LIMITS.models) fail('limit_exceeded', 'Too many model files');
      for (const model of models) {
        if (model.kind === 'file' && MODEL_NAME.test(model.name)) await take(`models/${model.name}`, path.join(root, 'models', model.name), 'legacy-model');
        else unrecognized.push({ name: safeText(`models/${model.name}`, 160), kind: model.kind });
      }
    } else unrecognized.push({ name: safeText(entry.name, 160), kind: entry.kind });
  }
  if (proofNames.length > 1) unrecognized.push({ name: 'ambiguous-proof-files', kind: 'note' });
  return { files, unrecognized: unrecognized.sort((a, b) => byteOrder(a.name, b.name)) };
}

function tryJson(bytes, label, findings) {
  if (!bytes) return null;
  try {
    const value = parseJsonBytes(bytes, label);
    if (!isPlainObject(value)) { findings.push({ code: `${label}_not_object`, message: `${label} is not a JSON object` }); return null; }
    return value;
  } catch (error) {
    if (!(error instanceof PortableError)) throw error;
    findings.push({ code: `${label}_unparsed`, message: safeText(error.message, 200) });
    return null;
  }
}

const decodeText = bytes => { try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return null; } };
const shown = (value, max = 120) => (typeof value === 'string' ? safeText(value, max) : null);

/**
 * Derive the migration analysis from allowlisted legacy bytes. Pure and
 * deterministic, so an inspector can recompute and compare it.
 * @param {Map<string, {role: string, bytes: Buffer}>} files
 */
export function analyzeLegacy(files) {
  const findings = [];
  const proofEntry = [...files].find(([, file]) => file.role === 'legacy-proof-source');
  const receipt = tryJson(files.get('receipt.json')?.bytes, 'receipt', findings);
  const problem = tryJson(files.get('problem.json')?.bytes, 'problem', findings);
  const proofText = proofEntry ? decodeText(proofEntry[1].bytes) : null;
  if (proofEntry && proofText === null) findings.push({ code: 'proof_not_utf8', message: 'Proof file is not valid UTF-8' });

  let digests = null;
  if (receipt) {
    try { digests = readProofDigests(receipt); }
    catch (error) {
      if (!(error instanceof GuardError)) throw error;
      findings.push({ code: 'receipt_digest_conflict', message: safeText(error.message, 200) });
    }
  }
  // Theorem identity: every source that names it must agree.
  const names = [receipt?.id, problem?.id, proofEntry ? proofEntry[0].slice(0, -'.lean'.length) : undefined].filter(v => v !== undefined);
  let theorem = null;
  if (names.length && names.every(name => typeof name === 'string' && IDENT.test(name) && name === names[0])) theorem = names[0];
  else if (names.length) findings.push({ code: 'theorem_conflict', message: 'Receipt, problem and proof file disagree on the theorem name' });

  // Statement digest: bound only when every recorded spelling agrees.
  let statementSha256 = null;
  const statementDigests = [];
  if (digests?.statementSha256) statementDigests.push(digests.statementSha256);
  if (problem) {
    try {
      if (checkStatementDigests(problem).length) statementDigests.push(sha256Hex(Buffer.from(problem.statement, 'utf8')));
    } catch (error) {
      if (!(error instanceof GuardError)) throw error;
      findings.push({ code: 'problem_digest_conflict', message: safeText(error.message, 200) });
    }
  }
  if (typeof receipt?.statement === 'string' && typeof problem?.statement === 'string' && receipt.statement !== problem.statement)
    findings.push({ code: 'statement_conflict', message: 'Receipt and problem statements differ' });
  const conflicted = findings.some(f => ['problem_digest_conflict', 'receipt_digest_conflict', 'statement_conflict'].includes(f.code));
  if (!conflicted && statementDigests.length) {
    if (statementDigests.every(d => d === statementDigests[0])) statementSha256 = statementDigests[0];
    else findings.push({ code: 'statement_digest_conflict', message: 'Recorded statement digests disagree' });
  }

  const proofSourceSha256Claimed = digests?.proofSourceSha256 ?? null;
  const proofSourceSha256Present = proofEntry ? sha256Hex(proofEntry[1].bytes) : null;
  const proofMatch = proofSourceSha256Claimed && proofSourceSha256Present
    ? (proofSourceSha256Claimed === proofSourceSha256Present ? 'matches' : 'differs') : 'unknown';
  if (proofMatch === 'differs') findings.push({ code: 'proof_digest_mismatch', message: 'Proof file bytes differ from the receipt digest' });

  const heartbeats = Number.isSafeInteger(receipt?.heartbeats) && receipt.heartbeats > 0 ? receipt.heartbeats : null;
  let guard = { status: 'not-attempted', message: null };
  if (problem && proofText !== null && heartbeats !== null && theorem !== null) {
    try {
      const record = validateProblem({ id: problem.id, statement: problem.statement, imports: problem.imports, opens: problem.opens });
      validateStandalone(record, proofText, heartbeats);
      guard = { status: 'passes', message: null };
    } catch (error) {
      if (!(error instanceof GuardError)) throw error;
      guard = { status: 'fails', message: safeText(error.message, 200) };
    }
  }

  // Models: compare claimed digests with any model bytes in the archive.
  const presentModels = new Map([...files].filter(([, f]) => f.role === 'legacy-model').map(([name, f]) => [name.slice('models/'.length), sha256Hex(f.bytes)]));
  const models = [];
  const claimedModels = Array.isArray(receipt?.models) ? receipt.models : [];
  if (receipt && !Array.isArray(receipt.models)) findings.push({ code: 'models_unrecorded', message: 'Receipt does not list models' });
  for (const claim of claimedModels) {
    const module = shown(claim?.module, 200);
    const file = typeof claim?.path === 'string' ? path.posix.basename(claim.path) : null;
    const claimedSha256 = isSha256(claim?.sha256) ? claim.sha256 : null;
    const presentSha256 = file && presentModels.has(file) ? presentModels.get(file) : null;
    if (file) presentModels.delete(file);
    const status = presentSha256 === null ? 'absent' : claimedSha256 === null ? 'unknown' : presentSha256 === claimedSha256 ? 'matches' : 'differs';
    if (status === 'differs') findings.push({ code: 'model_digest_mismatch', message: `Model bytes differ from the receipt: ${module ?? 'unnamed'}` });
    models.push({ module, claimedSha256, presentSha256, status, reviewed: false });
  }
  for (const [file, sha256] of presentModels) models.push({ module: null, file: safeText(file, 160), claimedSha256: null, presentSha256: sha256, status: 'unclaimed', reviewed: false });

  const missingRoles = [];
  if (!files.has('receipt.json')) missingRoles.push('receipt');
  if (!files.has('problem.json')) missingRoles.push('problem');
  if (!proofEntry) missingRoles.push('proof-source');
  for (const model of models) if (model.status === 'absent') missingRoles.push(`model:${model.module ?? 'unnamed'}`);
  missingRoles.push('environment-pins');
  if (statementSha256 === null) missingRoles.push('statement-digest');

  const blockedBy = [];
  if (!problem) blockedBy.push('problem');
  if (proofText === null) blockedBy.push('proof-source');
  if (heartbeats === null) blockedBy.push('heartbeats');
  if (theorem === null) blockedBy.push('theorem');
  if (guard.status === 'fails') blockedBy.push('guard');
  if (proofMatch === 'differs') blockedBy.push('proof-digest');

  return {
    subject: { theorem, statementSha256, statementLinkage: statementSha256 === null ? 'unknown' : 'bound',
      proofSourceSha256Claimed, proofSourceSha256Present, proofMatch, heartbeats, scope: 'model', implementationClaim: false },
    historical: { claimedStatus: shown(receipt?.status, 40), claimedAt: shown(receipt?.verifiedAt, 40), claimedTool: shown(receipt?.tool, 40),
      claimedToolVersion: Number.isSafeInteger(receipt?.toolVersion) ? receipt.toolVersion : null,
      claimedRole: shown(receipt?.role, 40), admitted: false, verification: 'none' },
    provenance: { builder: 'unknown', environment: 'unknown', closure: 'unavailable',
      ledger: typeof receipt?.evidenceId === 'string' ? { evidenceId: safeText(receipt.evidenceId, 80), status: 'claimed-unverified' } : { evidenceId: null, status: 'absent' } },
    models: models.sort((a, b) => byteOrder(a.module ?? a.file ?? '', b.module ?? b.file ?? '')),
    guard,
    missingRoles: missingRoles.sort(byteOrder),
    findings: findings.sort((a, b) => byteOrder(a.code, b.code) || byteOrder(a.message, b.message)),
    replay: { requires: 'fresh-local-check', leanBundleEligible: blockedBy.length === 0, blockedBy: blockedBy.sort(byteOrder) },
  };
}

const withNewline = value => Buffer.concat([canonicalBytesOf(value), Buffer.from('\n')]);

/**
 * Migrate a legacy archive into a new side-by-side directory.
 * @returns {Promise<{migrationDir: string, manifestSha256: string, manifest: object}>}
 */
export async function migrateLegacyArchive(legacyDir, destination) {
  const { files, unrecognized } = await readLegacyArchive(legacyDir);
  if (!files.size) fail('empty_archive', 'No recognized legacy files');
  const objects = [];
  const out = new Map();
  for (const [name, file] of [...files].sort(([a], [b]) => byteOrder(a, b))) {
    const sha256 = sha256Hex(file.bytes);
    objects.push({ name, role: file.role, sha256, bytes: file.bytes.length, secretFindings: scanForSecrets(file.bytes.toString('utf8')) });
    out.set(`objects/sha256/${sha256}`, file.bytes);
  }
  const manifest = {
    format: MIGRATION_FORMAT, version: MIGRATION_VERSION, reader: { ...LEGACY_READER }, source: { layout: LEGACY_LAYOUT },
    objects, unrecognized, ...analyzeLegacy(files),
    distributable: objects.every(object => object.secretFindings.length === 0),
    limitations: [...MIGRATION_LIMITATIONS],
  };
  const manifestBytes = withNewline(manifest);
  if (manifestBytes.length > LEGACY_LIMITS.manifestBytes) fail('limit_exceeded', 'Migration manifest too large');
  out.set('manifest.json', manifestBytes);
  const migrationDir = await publishDirectory(destination, out);
  return { migrationDir, manifestSha256: sha256Hex(manifestBytes), manifest };
}

const ANALYSIS_KEYS = Object.freeze(['subject', 'historical', 'provenance', 'models', 'guard', 'missingRoles', 'findings', 'replay']);

/**
 * Inspect a migrated archive without executing anything. Re-verifies every
 * object and, for the current reader version, recomputes the analysis from the
 * stored bytes so an edited manifest (for example `admitted: true`) is refused.
 */
export async function inspectMigration(dir) {
  const root = path.resolve(dir);
  try {
    const top = await listDirectory(root, 'migration');
    for (const entry of top) {
      if (!(entry.name === 'manifest.json' && entry.kind === 'file') && !(entry.name === 'objects' && entry.kind === 'dir'))
        fail('unlisted_content', 'Unexpected entry at the migration root');
    }
    const manifestBytes = await readFileBounded(path.join(root, 'manifest.json'), LEGACY_LIMITS.manifestBytes, 'manifest.json');
    const manifestSha256 = sha256Hex(manifestBytes);
    const manifest = parseJsonBytes(manifestBytes, 'manifest.json');
    if (!isPlainObject(manifest) || manifest.format !== MIGRATION_FORMAT) fail('malformed', 'Not a migration manifest');
    if (manifest.version !== MIGRATION_VERSION)
      return { ok: true, admissible: false, reason: 'unknown_version', manifestSha256, manifest: { format: manifest.format, version: manifest.version } };
    if (!withNewline(manifest).equals(manifestBytes)) fail('malformed', 'Manifest is not in canonical form');
    exactKeys(manifest, ['format', 'version', 'reader', 'source', 'objects', 'unrecognized', ...ANALYSIS_KEYS, 'distributable', 'limitations'], [], 'manifest');
    if (manifest.historical?.admitted !== false || manifest.historical?.verification !== 'none')
      fail('historical_admission', 'A migrated archive can never carry an admitted verification');
    if (!Array.isArray(manifest.objects) || manifest.objects.length > LEGACY_LIMITS.models + 3) fail('malformed', 'Invalid object inventory');

    const files = new Map();
    const listed = new Set();
    for (const entry of manifest.objects) {
      exactKeys(entry, ['name', 'role', 'sha256', 'bytes', 'secretFindings'], [], 'object');
      if (!isSha256(entry.sha256) || !Number.isSafeInteger(entry.bytes) || files.has(entry.name)) fail('malformed', 'Invalid object descriptor');
      const bytes = await readFileBounded(path.join(root, 'objects', 'sha256', entry.sha256), LEGACY_LIMITS.fileBytes, entry.name)
        .catch(error => { if (error instanceof PortableError && error.code === 'missing') fail('incomplete', 'Missing object'); throw error; });
      if (bytes.length !== entry.bytes || sha256Hex(bytes) !== entry.sha256) fail('digest_mismatch', 'Object bytes do not match descriptor');
      if (!canonicalBytesOf(entry.secretFindings).equals(canonicalBytesOf(scanForSecrets(bytes.toString('utf8')))))
        fail('analysis_mismatch', 'Recorded secret findings differ from the stored bytes');
      files.set(entry.name, { role: entry.role, bytes });
      listed.add(entry.sha256);
    }
    const store = await listDirectory(path.join(root, 'objects'), 'objects');
    if (store.some(entry => entry.name !== 'sha256' || entry.kind !== 'dir')) fail('unlisted_content', 'objects/ may only contain sha256/');
    for (const entry of await listDirectory(path.join(root, 'objects', 'sha256'), 'objects/sha256'))
      if (entry.kind !== 'file' || !listed.has(entry.name)) fail('unlisted_content', 'Unlisted object');

    if (manifest.distributable !== manifest.objects.every(entry => entry.secretFindings.length === 0))
      fail('analysis_mismatch', 'Recorded distributable flag differs from the secret findings');
    if (manifest.reader?.name !== LEGACY_READER.name) fail('malformed', 'Unknown legacy reader');
    // Another reader's analysis cannot be recomputed here, so nothing may rely on it.
    if (manifest.reader.version !== LEGACY_READER.version)
      return { ok: true, admissible: false, reason: 'unknown_reader_version', manifestSha256, manifest, files, readerCurrent: false };
    const recomputed = analyzeLegacy(files);
    for (const key of ANALYSIS_KEYS)
      if (!canonicalBytesOf(recomputed[key]).equals(canonicalBytesOf(manifest[key]))) fail('analysis_mismatch', `Recorded ${key} differs from the stored bytes`);
    return { ok: true, admissible: true, reason: null, manifestSha256, manifest, files, readerCurrent: true };
  } catch (error) {
    if (error instanceof PortableError) return { ok: false, admissible: false, reason: error.code, message: error.message };
    throw error;
  }
}

/**
 * Prepare exportLeanBundle input from an inspected migration, so an old proof
 * can be replayed through the current Lean path. The result still needs a
 * fresh local replay against an approved problem record before any credit.
 */
export function leanBundleInputFromMigration(inspected) {
  if (!inspected?.ok || !inspected.admissible) return { ok: false, blockedBy: ['inspection'] };
  const { manifest, files } = inspected;
  if (!manifest.replay.leanBundleEligible) return { ok: false, blockedBy: [...manifest.replay.blockedBy] };
  const problem = parseJsonBytes(files.get('problem.json').bytes, 'problem');
  const proof = [...files.values()].find(file => file.role === 'legacy-proof-source');
  const receipt = files.get('receipt.json');
  return {
    ok: true,
    input: {
      problem: { id: problem.id, statement: problem.statement, imports: problem.imports ?? ['Mathlib'], opens: problem.opens ?? [] },
      source: proof.bytes.toString('utf8'),
      heartbeats: manifest.subject.heartbeats,
      producerClaims: {
        legacyClaimedStatus: manifest.historical.claimedStatus,
        legacyReceiptSha256: receipt ? sha256Hex(receipt.bytes) : null,
        migrationManifestSha256: inspected.manifestSha256,
      },
    },
  };
}
