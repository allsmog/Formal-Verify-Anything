// Trusted clean Lean replay, separate from inspection (FVA-017).
//
// Authority comes only from (1) a manifest digest supplied by the caller over a
// separate channel, (2) approved problem records loaded locally by the caller,
// and (3) the locally installed pinned environment. Anything the bundle says
// about itself (environment, models, producer claims, prior verdicts) is
// compared against those trusted inputs and otherwise ignored. The proof is
// re-guarded, compiled twice in fresh sandboxed processes from read-only copies,
// and decided by a separate kernel replay that never runs it.
import { isDeepStrictEqual } from 'node:util';
import { GuardError, validateProblem } from '../guard.mjs';
import { FINAL_VALIDATION_POLICY } from '../compiler.mjs';
import {
  LeanProviderError, checkLeanFinal, isSha256Hex, prepareLeanFinal, readLocalModels, readPinnedEnvironment,
} from '../providers/lean.mjs';
import { BUNDLE_LIMITATIONS, inspectLeanBundle } from './lean-bundle.mjs';

export const REPLAY_RECEIPT_SCHEMA = 'fva.lean-replay-receipt/1';
/** Default wall-clock ceiling for one bundle (Lean replay profile). */
export const DEFAULT_REPLAY_BUDGET_MS = 15 * 60 * 1000;
export const REPLAY_LIMITATIONS = Object.freeze([
  ...BUNDLE_LIMITATIONS,
  'Replay trusts the installed toolchain and Mathlib packages. It refuses a local module whose compiled file does not match its source, and does not rebuild it.',
  'The compilations and the kernel replay are runs of one Lean kernel on one machine, not independent checkers.',
]);

/**
 * Normalize the caller's approved problems into a Map keyed by theorem ID.
 * Accepts a Map, an array of problem records, or an object keyed by ID.
 */
function approvedProblemMap(trustedProblems) {
  if (trustedProblems instanceof Map) return trustedProblems;
  if (Array.isArray(trustedProblems)) return new Map(trustedProblems.map(problem => [problem.id, problem]));
  if (trustedProblems && typeof trustedProblems === 'object') return new Map(Object.entries(trustedProblems));
  throw new TypeError('trustedProblems must be a Map, array or object of approved problem records');
}

function receipt(base, status, reason, extra = {}) {
  return { schema: REPLAY_RECEIPT_SCHEMA, status, reason, ...base, ...extra, limitations: [...REPLAY_LIMITATIONS] };
}

function environmentDifferences(claimed, local) {
  const names = [...new Set([...Object.keys(claimed ?? {}), ...Object.keys(local)])].sort();
  return names.filter(name => claimed?.[name] !== local[name] || local[name] === null)
    .map(name => ({ file: name, claimedSha256: claimed?.[name] ?? null, localSha256: local[name] ?? null }));
}

/**
 * Replay one bundle.
 *
 * @param {object} options
 * @param {string} options.bundleDir             bundle directory (untrusted)
 * @param {string} options.trustedManifestSha256 exact digest from a separate trusted channel
 * @param {Map|Array|object} options.trustedProblems approved local problem records
 * @param {number} options.heartbeats            approved heartbeat budget
 * @param {string} options.projectRoot           absolute trusted checkout with installed pins
 * @param {string[]} [options.allowedModels]     explicitly approved extra model modules
 * @param {Function} [options.compile]           injectable compileLean-compatible function
 * @param {Function} [options.replay]            injectable replayProof-compatible function
 * @returns {Promise<object>} replay receipt with status VERIFIED, REJECTED or REFUSED
 */
export async function replayLeanBundle({
  bundleDir, trustedManifestSha256, trustedProblems, heartbeats, projectRoot, allowedModels = [],
  compile, replay, lake, timeoutMs, scratchParent, budgetMs = DEFAULT_REPLAY_BUDGET_MS,
}) {
  const deadline = Date.now() + budgetMs;
  if (!isSha256Hex(trustedManifestSha256))
    return receipt({ trustedManifestSha256: trustedManifestSha256 ?? null }, 'REFUSED', 'trusted_digest_required');
  const base = { trustedManifestSha256, validationPolicy: FINAL_VALIDATION_POLICY, producerClaimsUsed: false };

  // Inspection: structure and hashes only.
  const inspected = await inspectLeanBundle(bundleDir);
  if (!inspected.ok) return receipt(base, 'REFUSED', `inspection_${inspected.reason}`, { message: inspected.message });
  if (inspected.manifestSha256 !== trustedManifestSha256)
    return receipt({ ...base, manifestSha256: inspected.manifestSha256 }, 'REFUSED', 'manifest_digest_mismatch');
  if (!inspected.admissible) return receipt({ ...base, manifestSha256: inspected.manifestSha256 }, 'REFUSED', inspected.reason);
  const { manifest, objects } = inspected;
  const subject = manifest.subject;
  const withSubject = { ...base, manifestSha256: inspected.manifestSha256, theorem: subject.theorem,
    statementSha256: subject.statementSha256, sourceSha256: subject.sourceSha256 };

  // Statement binding: the approved local record, never the bundle, defines the theorem.
  const approved = approvedProblemMap(trustedProblems).get(subject.theorem);
  if (!approved) return receipt(withSubject, 'REFUSED', 'unapproved_theorem');
  let trusted;
  try { trusted = validateProblem(approved, { allowedModels }); }
  catch (error) {
    if (error instanceof GuardError) return receipt(withSubject, 'REFUSED', 'approved_record_invalid', { message: error.message });
    throw error;
  }
  let bundled;
  try { bundled = JSON.parse(objects.get('problem').toString('utf8')); }
  catch { return receipt(withSubject, 'REFUSED', 'statement_binding_mismatch', { message: 'Problem object is not JSON' }); }
  const expected = { id: trusted.id, statement: trusted.statement, imports: [...trusted.imports], opens: [...trusted.opens] };
  if (!isDeepStrictEqual(bundled, expected) || subject.statementSha256 !== trusted.statementHash ||
      !isDeepStrictEqual(subject.imports, expected.imports) || !isDeepStrictEqual(subject.opens, expected.opens))
    return receipt(withSubject, 'REFUSED', 'statement_binding_mismatch');
  if (!Number.isSafeInteger(heartbeats) || subject.heartbeats !== heartbeats)
    return receipt(withSubject, 'REFUSED', 'budget_mismatch', { approvedHeartbeats: heartbeats ?? null, bundleHeartbeats: subject.heartbeats });

  // Environment and model binding against locally installed bytes.
  const localEnvironment = await readPinnedEnvironment(projectRoot);
  const missing = Object.entries(localEnvironment).filter(([, digest]) => digest === null).map(([file]) => file);
  if (missing.length) return receipt(withSubject, 'REFUSED', 'dependency_unavailable', { missing });
  const envDiff = environmentDifferences(manifest.environmentClaims, localEnvironment);
  if (envDiff.length) return receipt(withSubject, 'REFUSED', 'environment_pin_mismatch', { differences: envDiff });
  let localModels;
  try { localModels = await readLocalModels(projectRoot, trusted.imports); }
  catch (error) {
    if (error instanceof GuardError || error instanceof LeanProviderError)
      return receipt(withSubject, 'REFUSED', 'model_guard_rejected', { message: error.message });
    throw error;
  }
  if (localModels.some(model => model.sha256 === null))
    return receipt(withSubject, 'REFUSED', 'dependency_unavailable', { missing: localModels.filter(m => m.sha256 === null).map(m => m.path) });
  if (!isDeepStrictEqual(manifest.models, localModels))
    return receipt(withSubject, 'REFUSED', 'model_binding_mismatch', { claimedModels: manifest.models, localModels });

  // Re-guard the exact proof bytes against the trusted statement and budget.
  const source = objects.get('proof-source').toString('utf8');
  if (!Buffer.from(source, 'utf8').equals(objects.get('proof-source')))
    return receipt(withSubject, 'REFUSED', 'guard_rejected', { message: 'Proof source is not valid UTF-8' });
  const prepared = prepareLeanFinal({ problem: approved, source, heartbeats, allowedModels });
  if (!prepared.ok) return receipt(withSubject, 'REFUSED', prepared.refusal.reason, { message: prepared.refusal.message });

  const result = await checkLeanFinal(prepared.plan, source, { projectRoot, compile, replay, lake, timeoutMs, scratchParent, deadline });

  // Closure after checking: the trusted inputs must not have moved underneath us.
  const afterEnvironment = await readPinnedEnvironment(projectRoot);
  const afterModels = await readLocalModels(projectRoot, trusted.imports);
  const closureStable = isDeepStrictEqual(afterEnvironment, localEnvironment) && isDeepStrictEqual(afterModels, localModels);
  const evidence = { environment: localEnvironment, models: localModels, checks: result.checks, replay: result.replay ?? null, closureStable };
  if (!closureStable) return receipt(withSubject, 'REJECTED', 'environment_changed_during_replay', evidence);
  if (result.disposition !== 'ADMITTED') return receipt(withSubject, result.disposition, result.reason, evidence);
  return receipt(withSubject, 'VERIFIED', null, evidence);
}
