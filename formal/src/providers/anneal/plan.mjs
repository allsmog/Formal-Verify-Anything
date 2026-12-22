// Scalar pilot plan (FVA-020, 021, 024 planning). Pure data and validation.
// Argument vectors are inert descriptions for a future supervised Linux worker.
// Nothing here spawns, provisions or fetches.

import { SHA256_RE, safeText } from './json.mjs';
import { ANNEAL_PINS, REVIEWED_POLICY, SCALAR_FIXTURE } from './schema.mjs';

export const PLAN_KIND = 'fva.anneal.scalar-plan/1';

export const SCALAR_PROFILE = Object.freeze({
  name: 'anneal-scalar',
  os: 'linux',
  arch: 'x86_64',
  libc: 'glibc',
  target: 'x86_64-unknown-linux-gnu',
});

export const SCALAR_BUDGET = Object.freeze({
  wallSeconds: 30 * 60,
  memoryBytes: 16 * 1024 ** 3,
  cores: 4,
  scratchBytes: 20 * 1024 ** 3,
  processes: 256,
  network: 'disabled',
});

const policy = REVIEWED_POLICY[ANNEAL_PINS.research.revision];

export const SCALAR_ARGV = Object.freeze({
  verify: Object.freeze([
    'cargo-anneal', 'verify', '--request', '/input/request.json',
    '--artifacts', '/out/artifacts', '--receipt-out', '/out/receipt.json',
    '--timing-sidecar-out', '/out/timing.json',
  ]),
  inspect: Object.freeze([
    'cargo-anneal', 'inspect', '/out/receipt.json', '--format', 'json', '--unknown-fields', 'deny',
    '--verify-artifacts', '/out/artifacts', '--require-exact-artifacts',
    '--require-untainted', '--require-containment', '--require-kernel-replay', '1',
    `--allowed-axioms=${policy.axioms.join(',')}`,
    `--allow-anneal-unstable=${policy.candidateFeatures.join(',')}`,
  ]),
  audit: Object.freeze(['anneal-audit', '--lean', '<pinned-absolute-lean-path>', '--require-correspondence']),
});

export const SCALAR_STAGES = Object.freeze([
  { id: 'base-a', item: 'FVA-020', expect: 'receipt v3, selected_unit_verified, sole root zero, complete audit, exact artifacts' },
  { id: 'one-byte-edit', item: 'FVA-021', expect: 'only lib.rs changes; old evidence stale before any new run' },
  { id: 'behavior-control', item: 'FVA-021', expect: 'reviewed harness observes 0 on base and 1 on variant' },
  { id: 'proof-control', item: 'FVA-021', expect: 'structured proof_failed with a return obligation diagnostic' },
  { id: 'base-b', item: 'FVA-024', expect: 'second clean worker agrees on every required identity' },
  { id: 'correspondence', item: 'FVA-026', expect: 'separate audit, applicable only to the matching profile' },
]);

const REQUIRED_INPUTS = Object.keys(SCALAR_FIXTURE.inputs);

// inputs: [{ name, sha256, root }] as hashed by the host from a clean copy.
export function planScalarPilot({ inputs, profile = SCALAR_PROFILE, revision = ANNEAL_PINS.research.revision, variant = false } = {}) {
  const reasons = [];
  const refuse = (code, message) => reasons.push({ code, message: safeText(message) });

  if (revision !== ANNEAL_PINS.research.revision) {
    refuse('unqualified-revision', revision === ANNEAL_PINS.observedLater.revision
      ? 'later revision needs its own qualification run' : 'revision is not pinned');
  }
  for (const key of Object.keys(SCALAR_PROFILE)) {
    if (profile?.[key] !== SCALAR_PROFILE[key]) refuse(key === 'target' ? 'unsupported-target' : 'wrong-profile', `${key} must be ${SCALAR_PROFILE[key]}`);
  }

  const list = Array.isArray(inputs) ? inputs : [];
  if (!Array.isArray(inputs)) refuse('missing-file', 'no input inventory');
  const names = new Set();
  for (const input of list) {
    if (input?.root !== '/input') refuse('different-root', `${safeText(input?.name)} is outside /input`);
    if (names.has(input?.name)) refuse('duplicate-input', `${safeText(input?.name)} listed twice`);
    names.add(input?.name);
    if (!REQUIRED_INPUTS.includes(input?.name)) refuse('unexpected-input', `${safeText(input?.name)} has no approved role`);
    if (typeof input?.sha256 !== 'string' || !SHA256_RE.test(input.sha256)) refuse('malformed-digest', `${safeText(input?.name)} digest`);
  }
  for (const name of REQUIRED_INPUTS) {
    const found = list.find((x) => x?.name === name);
    if (!found) { refuse('missing-file', `${name} is required`); continue; }
    const expected = variant && name === 'lib.rs' ? SCALAR_FIXTURE.variantLibRs : SCALAR_FIXTURE.inputs[name];
    if (found.sha256 !== expected) refuse('input-digest-mismatch', `${name} does not match the pinned fixture checksum`);
  }

  return {
    kind: PLAN_KIND,
    status: reasons.length ? 'refused' : 'planned',
    reasons,
    pin: { upstream: 'google/anneal', revision: ANNEAL_PINS.research.revision, leanToolchain: ANNEAL_PINS.research.leanToolchain },
    subject: { root: SCALAR_FIXTURE.root, signature: SCALAR_FIXTURE.signature, expected: SCALAR_FIXTURE.expected, variant },
    inputRoles: REQUIRED_INPUTS.map((name) => ({ name, path: `/input/${name}`, access: 'read-only' })),
    profile: { ...SCALAR_PROFILE },
    budget: { ...SCALAR_BUDGET },
    argv: { verify: [...SCALAR_ARGV.verify], inspect: [...SCALAR_ARGV.inspect], audit: [...SCALAR_ARGV.audit] },
    stages: SCALAR_STAGES.map((s) => ({ ...s })),
    execution: { performed: false, host: 'not executed by this module' },
    linuxVerification: 'unqualified',
  };
}

// The edit control may change only the returned digit in lib.rs.
export function checkEditVariant(baseInputs, variantInputs) {
  const issues = [];
  const get = (list, name) => (Array.isArray(list) ? list.find((x) => x?.name === name)?.sha256 : undefined);
  for (const name of REQUIRED_INPUTS) {
    const b = get(baseInputs, name);
    const v = get(variantInputs, name);
    if (b !== SCALAR_FIXTURE.inputs[name]) issues.push(`base ${name} is not the pinned input`);
    if (name === 'lib.rs') {
      if (v !== SCALAR_FIXTURE.variantLibRs) issues.push('variant lib.rs is not the reviewed one-digit edit');
    } else if (v !== b) {
      issues.push(`variant changed ${name}`);
    }
  }
  if (Array.isArray(variantInputs) && variantInputs.length !== REQUIRED_INPUTS.length) issues.push('variant has extra or missing inputs');
  return { ok: issues.length === 0, issues };
}
