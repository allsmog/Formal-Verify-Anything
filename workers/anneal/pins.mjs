// FVA-018 pinned Linux image, compiler and native setup manifests.
// Validates an approved provisioning lock and compares a new worker's self-report
// against it. Any substitution, omission or addition is refused. No provisioning here.

import { SHA256_RE, isPlaceholderDigest } from '../../formal/src/providers/anneal/json.mjs';
import { ANNEAL_PINS } from '../../formal/src/providers/anneal/schema.mjs';

export const LOCK_KIND = 'fva.anneal.provision-lock/1';
export const REQUIRED_EXECUTABLES = Object.freeze(['cargo-anneal', 'anneal-audit', 'lean']);
const FLOATING = /^(main|master|head|latest|stable|beta|nightly|default|any|\*)$/i;
const IMAGE_DIGEST = /^sha256:[0-9a-f]{64}$/;

const isSha = (v) => typeof v === 'string' && SHA256_RE.test(v) && !isPlaceholderDigest(v);
const isPinnedText = (v) => typeof v === 'string' && v.trim() !== '' && !FLOATING.test(v.trim()) && !/[<>]/.test(v);

export function checkProvisioningLock(lock) {
  const problems = [];
  const p = (code, field) => problems.push({ code, field });
  if (lock?.kind !== LOCK_KIND) p('wrong-kind', 'kind');
  if (lock?.revision === ANNEAL_PINS.observedLater.revision) {
    if (lock?.qualification !== 'separate') p('requires-separate-qualification', 'revision');
  } else if (lock?.revision !== ANNEAL_PINS.research.revision) {
    p('unpinned-revision', 'revision');
  }
  if (lock?.revision === ANNEAL_PINS.research.revision && lock?.leanToolchain !== ANNEAL_PINS.research.leanToolchain) {
    p('lean-toolchain-substituted', 'leanToolchain');
  }
  if (typeof lock?.image !== 'string' || !IMAGE_DIGEST.test(lock.image) || isPlaceholderDigest(lock.image.slice(7))) p('image-not-digest-pinned', 'image');
  if (lock?.platform !== 'x86_64-linux-gnu') p('wrong-platform', 'platform');
  if (!isPinnedText(lock?.rustToolchainEpoch)) p('unresolved-pin', 'rustToolchainEpoch');
  if (!isSha(lock?.archiveSha256)) p('unresolved-pin', 'archiveSha256');
  const epochs = lock?.semanticEpochs;
  if (!epochs || typeof epochs !== 'object' || !Object.keys(epochs).length
    || !Object.values(epochs).every((v) => Number.isSafeInteger(v) || isPinnedText(v))) p('unresolved-pin', 'semanticEpochs');
  const exes = lock?.executables ?? {};
  for (const name of REQUIRED_EXECUTABLES) if (!isSha(exes[name])) p('unresolved-pin', `executables.${name}`);
  for (const [name, digest] of Object.entries(exes)) if (!isSha(digest)) p('unresolved-pin', `executables.${name}`);
  const builds = lock?.compilerBuildIds;
  if (!builds || typeof builds !== 'object' || !Object.keys(builds).length || !Object.values(builds).every(isPinnedText)) p('unresolved-pin', 'compilerBuildIds');
  const libs = lock?.systemLibraries;
  if (!Array.isArray(libs) || !libs.length || !libs.every((l) => isPinnedText(l?.name) && isSha(l?.sha256))) p('unresolved-pin', 'systemLibraries');
  if (lock?.sandboxProbe?.status !== 'passed' || !isSha(lock?.sandboxProbe?.sha256)) p('sandbox-probe-missing', 'sandboxProbe');
  return { ok: problems.length === 0, problems };
}

function flatten(value, prefix = '', out = new Map()) {
  if (value !== null && typeof value === 'object') {
    const keys = Array.isArray(value) ? value.map((_, i) => String(i)) : Object.keys(value).sort();
    if (!keys.length) out.set(prefix, Array.isArray(value) ? '[]' : '{}');
    for (const k of keys) flatten(value[k], prefix ? `${prefix}.${k}` : k, out);
  } else {
    out.set(prefix, JSON.stringify(value));
  }
  return out;
}

// The worker must report exactly the locked identity. Fields are compared after flattening.
export function compareWorkerReport(lock, report) {
  const lockCheck = checkProvisioningLock(lock);
  if (!lockCheck.ok) return { ok: false, refused: 'lock-not-approved', problems: lockCheck.problems, substitutions: [], missing: [], extra: [] };
  const a = flatten(lock);
  const b = flatten(report ?? {});
  const substitutions = [];
  const missing = [];
  const extra = [];
  for (const [k, v] of a) {
    if (!b.has(k)) missing.push(k);
    else if (b.get(k) !== v) substitutions.push({ field: k, expected: v, reported: b.get(k) });
  }
  for (const k of b.keys()) if (!a.has(k)) extra.push(k);
  const ok = !substitutions.length && !missing.length && !extra.length;
  return { ok, refused: ok ? null : 'worker-identity-differs', problems: [], substitutions, missing, extra };
}
