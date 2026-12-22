// FVA-013 read-only Anneal receipt v3 reader.
//
// Inspect authority only: validate structure, hash exact bytes and show the producer's
// claims, gaps and replay requirements. No subprocesses, plugins, repository traversal,
// URL fetching or credentials. The result never admits or approves anything.

import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import {
  LIMITS, checkRelativePath, decodeUtf8Strict, isPlaceholderDigest, parseStrictJson, safeText, sha256Hex,
} from './json.mjs';
import {
  ANNEAL_PINS, EXPECTED_V3_FIELDS, PROOF_FAILURE_V3, RECEIPT_V3, REVIEWED_POLICY, SCALAR_FIXTURE, getPath, walkShape,
} from './schema.mjs';
import { presentAssessment } from './present.mjs';

export const INSPECTION_KIND = 'fva.anneal.inspection/1';
export const SUPPORTED_RECEIPT_VERSION = 3;
export const LINUX_VERIFICATION = Object.freeze({
  status: 'unqualified',
  reason: 'Native Anneal verification requires the admitted x86-64 glibc Linux profile. It was not run here.',
});

const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

// Read a regular file without following a final symlink, bounded by maxBytes.
export async function readBoundedFile(filePath, maxBytes) {
  let fh;
  try {
    fh = await open(filePath, OPEN_FLAGS);
  } catch (error) {
    const code = error?.code === 'ELOOP' || error?.code === 'EMLINK' ? 'symlink-refused'
      : error?.code === 'ENOENT' ? 'missing-file' : 'unreadable';
    return { ok: false, code, message: `${code} (${error?.code ?? 'error'})` };
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) return { ok: false, code: 'not-regular-file', message: 'input is not a regular file' };
    if (st.size > maxBytes) return { ok: false, code: 'oversize', message: `input exceeds ${maxBytes} bytes` };
    const buf = Buffer.alloc(st.size + 1);
    let total = 0;
    while (total < buf.length) {
      const { bytesRead } = await fh.read(buf, total, buf.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    if (total > st.size || total > maxBytes) return { ok: false, code: 'oversize', message: 'input grew while reading' };
    return { ok: true, bytes: buf.subarray(0, total) };
  } catch (error) {
    return { ok: false, code: 'unreadable', message: `unreadable (${error?.code ?? 'error'})` };
  } finally {
    await fh.close();
  }
}

function makeCollector() {
  const findings = [];
  const add = (severity, code, path, message) => {
    findings.push({ severity, code, path: safeText(path, 256), message: safeText(message) });
  };
  return { findings, add };
}

function decide(findings) {
  if (findings.some((f) => f.severity === 'reject')) return 'reject';
  return 'hold';
}

function finish({ label, bytes, digest, dialect, native, decoded, failure, unknownFields, findings }) {
  const decision = decide(findings);
  const assessment = {
    kind: INSPECTION_KIND,
    operation: 'inspect',
    provider: 'anneal',
    input: { label: safeText(label), bytes, sha256: digest, authority: 'untrusted' },
    dialect,
    native: native ?? null,
    decoded: decoded ?? null,
    ...(failure ? { failure } : {}),
    unknownFields: unknownFields ?? [],
    findings,
    blockers: findings.filter((f) => f.severity === 'reject' || f.severity === 'block').map((f) => f.code),
    replay: {
      performed: false,
      statement: 'No replay was performed. Inspection cannot establish any verification result.',
      requires: [
        'supervisor-signed host identity and provisioning manifest',
        'exact retained artifacts audited by digest',
        'fresh verification on an admitted Linux worker',
        'second clean worker agreement',
        'separate reference correspondence audit',
      ],
    },
    linuxVerification: LINUX_VERIFICATION,
    admissible: false,
    approvalPath: null,
    decision,
  };
  assessment.presentation = presentAssessment(assessment);
  return JSON.parse(JSON.stringify(assessment));
}

// Assess raw receipt bytes. Pure apart from hashing; never throws on untrusted data.
export function assessReceiptBytes(bytes, { label = '<bytes>' } = {}) {
  const { findings, add } = makeCollector();
  const digest = sha256Hex(bytes);
  const base = { label, bytes: bytes.length, digest };
  if (bytes.length > LIMITS.receiptBytes) {
    add('reject', 'oversize', '', `receipt exceeds ${LIMITS.receiptBytes} bytes`);
    return finish({ ...base, dialect: { known: false, schemaVersion: null }, findings });
  }
  let native;
  try {
    native = parseStrictJson(decodeUtf8Strict(bytes));
  } catch (error) {
    add('reject', 'malformed-json', '', error.message);
    return finish({ ...base, dialect: { known: false, schemaVersion: null }, findings });
  }
  if (native === null || typeof native !== 'object' || Array.isArray(native)) {
    add('reject', 'not-an-object', '', 'receipt root must be a JSON object');
    return finish({ ...base, dialect: { known: false, schemaVersion: null }, native, findings });
  }
  const version = Object.hasOwn(native, 'schema_version') ? native.schema_version : null;
  if (version !== SUPPORTED_RECEIPT_VERSION) {
    add('block', 'unknown-dialect', '/schema_version',
      `schema_version ${safeText(version)} is not a supported dialect. Metadata only, no admission.`);
    return finish({ ...base, dialect: { known: false, schemaVersion: safeText(version) }, native, findings });
  }
  const dialect = { known: true, schemaVersion: 3, name: 'anneal.receipt/3' };
  const failedProof = native.status === 'proof_failed';
  const shape = walkShape(native, failedProof ? PROOF_FAILURE_V3 : RECEIPT_V3);
  for (const m of shape.malformed) add('reject', 'malformed-field', m.path, `expected ${m.expected}`);
  for (const m of shape.missing) add('reject', 'missing-required-field', m.path, 'required field is absent');
  const unknownFields = shape.unknown.map((u) => u.path);
  for (const path of unknownFields) add('block', 'unknown-field', path, 'unknown field denied by strict inspection');
  if (shape.malformed.length || shape.missing.length) {
    return finish({ ...base, dialect, native, unknownFields, findings });
  }
  if (failedProof) {
    add('block', 'status-not-verified', '/status', 'Producer reported a failed proof. No successful claim is available.');
    if (native.taint_reasons.length) add('block', 'tainted', '/taint_reasons', 'Producer reported taint.');
    if (unknownFields.length) add('reject', 'ambiguous-failure', '', 'Unexpected fields on a proof failure.');
    const failure = unknownFields.length ? null : {
      status: native.status, phase: safeText(native.phase, 80), detail: safeText(native.detail, 1024),
    };
    return finish({ ...base, dialect, native, failure, unknownFields, findings });
  }
  const decoded = auditSemantics(native, add);
  return finish({ ...base, dialect, native, decoded, unknownFields, findings });
}

function auditSemantics(r, add) {
  const policy = REVIEWED_POLICY[ANNEAL_PINS.research.revision];
  const a = r.audit;
  const env = a.specificationEnvelope ?? {};

  // Identity that inspection can never supply.
  add('block', 'host-identity-absent', '', 'Receipt v3 carries no host identity. A supervisor manifest is required.');
  add('block', 'producer-pin-unknown', '',
    `Receipt carries no Anneal revision. Policy for ${ANNEAL_PINS.research.revision.slice(0, 7)} applied provisionally.`);
  add('block', 'not-replayed', '', 'FVA has not replayed this receipt.');
  add('block', 'retained-bytes-unverified', '', 'Retained artifacts were not audited. Use the strict retained audit.');

  for (const field of EXPECTED_V3_FIELDS) {
    if (getPath(r, field) === undefined) add('block', 'missing-field', `/${field}`, 'required fact stays unknown');
  }

  // Claim status and scope.
  if (r.status === 'selected_unit_verified') {
    add('note', 'selected-unit-scope', '/status', 'Selected-unit status never implies a binary or crate guarantee.');
  } else {
    add('block', 'status-not-verified', '/status', `producer status is ${r.status}`);
  }
  if (r.scope.kind !== 'selected_unit') add('block', 'unrecognized-scope', '/scope/kind', `scope kind ${r.scope.kind}`);

  // Taint, features, experimental.
  if (r.taint_reasons.length) {
    r.taint_reasons.forEach((t, i) => add('block', 'tainted', `/taint_reasons/${i}`, t));
  } else {
    add('note', 'empty-taint-list', '/taint_reasons', 'An empty taint list does not erase other gaps.');
  }
  if (r.experimental) add('note', 'experimental', '/experimental', 'Producer marks this result experimental.');
  if (r.specification_manifest_version !== undefined && r.specification_manifest_version !== 2) {
    add('block', 'unreviewed-spec-manifest', '/specification_manifest_version', 'Unsupported manifest version.');
  }
  for (const [i, feature] of (r.observed_anneal_unstable_features ?? []).entries()) {
    if (!policy.candidateFeatures.includes(feature.id)) {
      add('block', 'unreviewed-feature', `/observed_anneal_unstable_features/${i}/id`, 'Unreviewed observed feature.');
    }
  }
  r.candidate_features.forEach((feature, i) => {
    if (!policy.candidateFeatures.includes(feature)) {
      add('block', 'unreviewed-feature', `/candidate_features/${i}`, `feature ${feature} is not on the reviewed allowlist`);
    }
  });

  // Digests: placeholders and internal bindings.
  const digestFields = [
    ['/request_sha256', r.request_sha256], ['/capture_sha256', r.capture_sha256],
    ['/capture_binary_sha256', r.capture_binary_sha256], ['/model_manifest_sha256', r.model_manifest_sha256],
    ['/specification_manifest_sha256', r.specification_manifest_sha256], ['/spec_closure_sha256', r.spec_closure_sha256],
    ...r.sources.map((s, i) => [`/sources/${i}/sha256`, s.sha256]),
    ...a.sources.map((s, i) => [`/audit/sources/${i}/sourceSha256`, s.sourceSha256]),
    ...Object.entries(a.bindings ?? {}).map(([k, v]) => [`/audit/bindings/${k}`, v]),
  ];
  for (const [path, value] of digestFields) {
    if (isPlaceholderDigest(value)) add('block', 'placeholder-digest', path, 'placeholder digest is not evidence');
  }
  const bindingPairs = [
    ['requestSha256', 'request_sha256'], ['captureSha256', 'capture_sha256'],
    ['modelManifestSha256', 'model_manifest_sha256'], ['specificationManifestSha256', 'specification_manifest_sha256'],
  ];
  for (const [inner, outer] of bindingPairs) {
    const iv = a.bindings?.[inner];
    if (iv === undefined) continue;
    if (iv !== r[outer]) add('block', 'binding-mismatch', `/audit/bindings/${inner}`, `does not match /${outer}`);
  }

  // Scope, selection and census consistency.
  const roots = [...r.scope.roots].sort();
  const selectedPaths = r.selected.map((s) => s.path).sort();
  if (JSON.stringify(roots) !== JSON.stringify(selectedPaths)) {
    add('block', 'scope-mismatch', '/scope/roots', 'scope roots differ from selected bodies');
  }
  if (Array.isArray(r.census)) {
    for (const s of r.selected) {
      const entry = r.census.find((c) => c.def_id === s.def_id && c.path === s.path);
      if (!entry || entry.selected !== true) add('block', 'census-mismatch', '/census', `selected ${s.path} missing from census`);
    }
    for (const c of r.census) {
      if (c.selected === true && !r.selected.some((s) => s.def_id === c.def_id)) {
        add('block', 'census-mismatch', '/census', `census marks ${c.path} selected without a selected body`);
      }
    }
  }

  // Source paths and declared files.
  const seenPaths = new Set();
  r.sources.forEach((s, i) => {
    const problem = checkRelativePath(s.relative_path);
    if (problem) add('block', 'unsafe-path', `/sources/${i}/relative_path`, problem);
    if (seenPaths.has(s.relative_path)) add('block', 'duplicate-source', `/sources/${i}`, 'duplicate relative_path');
    seenPaths.add(s.relative_path);
  });
  const declared = r.configuration.declared_source_files;
  if (Array.isArray(declared)
    && JSON.stringify([...new Set(declared)].sort()) !== JSON.stringify([...seenPaths].sort())) {
    add('block', 'source-set-mismatch', '/configuration/declared_source_files', 'declared files differ from hashed sources');
  }
  if (r.configuration.crate_root !== undefined && !seenPaths.has(r.configuration.crate_root)) {
    add('block', 'source-set-mismatch', '/configuration/crate_root', 'crate root is not a hashed source');
  }
  if (!policy.targets.includes(r.configuration.target)) {
    add('block', 'unsupported-target', '/configuration/target', `target ${r.configuration.target}`);
  }
  if (r.configuration.env && Object.keys(r.configuration.env).length) {
    add('note', 'build-environment', '/configuration/env', 'Build environment variables are part of the subject.');
  }

  // Audit record.
  a.axioms.forEach((ax, i) => {
    if (!policy.axioms.includes(ax)) add('block', 'unapproved-axiom', `/audit/axioms/${i}`, `axiom ${ax}`);
  });
  if (a.sorryDeclarations?.length) add('block', 'sorry', '/audit/sorryDeclarations', 'placeholder declarations present');
  if (a.auditMode !== undefined && a.auditMode !== policy.auditMode) add('block', 'audit-not-strict', '/audit/auditMode', String(a.auditMode));
  if (a.exactType !== true) add('block', 'inexact-type', '/audit/exactType', 'exact theorem type was not confirmed');
  if (a.replay !== true) add('block', 'producer-no-kernel-replay', '/audit/replay', 'producer reports no kernel replay');
  if (!a.kernelsPassed?.length) add('block', 'no-kernel-passed', '/audit/kernelsPassed', 'no kernel recorded as passing');
  (a.kernelsPassed ?? []).forEach((k, i) => {
    if (!policy.kernels.includes(k)) add('block', 'unreviewed-kernel', `/audit/kernelsPassed/${i}`, `kernel ${k} is not on the reviewed allowlist`);
  });
  if (!(a.replayedDeclarations > 0)) add('block', 'no-replayed-declarations', '/audit/replayedDeclarations', 'no kernel-replayed declaration count above zero');
  if (a.toolchain !== policy.leanToolchain) add('block', 'toolchain-mismatch', '/audit/toolchain', `Lean toolchain ${a.toolchain ?? 'not stated'}`);
  if (a.theorem !== policy.theorem) add('block', 'theorem-linkage', '/audit/theorem', `theorem ${a.theorem} is not ${policy.theorem}`);
  if (a.kernelsSkipped?.length) add('block', 'kernel-skipped', '/audit/kernelsSkipped', 'skipped kernels recorded');
  if (a.paranoidQuorum === false) add('note', 'no-paranoid-quorum', '/audit/paranoidQuorum', 'single kernel quorum');
  if (a.mirProfileVersion !== undefined && a.mirProfileVersion !== policy.mirProfileVersion) {
    add('block', 'mir-profile-unsupported', '/audit/mirProfileVersion',
      `MIR profile ${a.mirProfileVersion} is outside the reviewed profile ${policy.mirProfileVersion}`);
  }
  const roles = new Map();
  a.sources.forEach((s, i) => {
    if ([...roles.values()].flat().includes(s.module)) add('block', 'duplicate-audit-module', `/audit/sources/${i}`, s.module);
    roles.set(s.role, [...(roles.get(s.role) ?? []), s.module]);
  });
  for (const role of ['model', 'capture', 'specification', 'proof', 'expected']) {
    if (!roles.has(role)) add('block', 'missing-audit-role', '/audit/sources', `no ${role} source`);
  }
  const subjectModule = typeof a.subject === 'string' ? a.subject.split('.')[0] : undefined;
  if (!subjectModule || !(roles.get('capture') ?? []).includes(subjectModule)) {
    add('block', 'subject-linkage', '/audit/subject', 'subject is not bound to a capture source');
  }
  const expectedModule = typeof a.expected === 'string' ? a.expected.split('.')[0] : undefined;
  if (!expectedModule || !(roles.get('expected') ?? []).includes(expectedModule)) {
    add('block', 'claim-linkage', '/audit/expected', 'expected claim is not bound to an expected source');
  }

  // Envelope gaps, stubs, deferred obligations, warnings.
  (env.gaps ?? []).forEach((g, i) => add('block', 'envelope-gap', `/audit/specificationEnvelope/gaps/${i}`, g));
  if (env.refutations?.length) add('block', 'refutation', '/audit/specificationEnvelope/refutations', 'refutation entries present');
  if (!env.entries?.length) add('block', 'envelope-entry-gap', '/audit/specificationEnvelope/entries', 'no specification entry');
  (env.entries ?? []).forEach((e, i) => {
    const wanted = { is_unsafe: false, terminates: true, no_unwind: true, no_abort: true };
    for (const [k, v] of Object.entries(wanted)) {
      if (e[k] !== v) add('block', 'envelope-entry-gap', `/audit/specificationEnvelope/entries/${i}/${k}`, `expected ${v}, got ${e[k] ?? 'nothing'}`);
    }
  });
  if (env.stubs?.length) add('block', 'stub', '/audit/specificationEnvelope/stubs', 'stubs present');
  if (r.deferred?.length) add('block', 'deferred-obligation', '/deferred', 'deferred obligations present');
  if (r.spec_warnings?.length || a.specWarnings?.length) add('block', 'spec-warning', '/spec_warnings', 'specification warnings present');
  (r.assumptions ?? []).forEach((s, i) => add('note', 'assumption', `/assumptions/${i}`, s));
  if (!r.toolchain_identity) add('block', 'toolchain-identity-absent', '/toolchain_identity', 'no toolchain identity');
  if (r.configuration.allow_foreign_exports === true) {
    add('block', 'foreign-exports-allowed', '/configuration/allow_foreign_exports', 'foreign exports are outside the reviewed profile');
  }
  if (r.toolchain_identity?.unhashed?.length) add('block', 'unhashed-toolchain-module', '/toolchain_identity/unhashed', 'unhashed modules');
  if (r.toolchain_identity?.sha256_recorded?.length) {
    add('note', 'recorded-not-locked', '/toolchain_identity/sha256_recorded', 'some modules are recorded but not locked');
  }

  // Containment and correspondence are producer claims, shown separately.
  if (r.elaboration_sandbox !== undefined && !policy.sandboxes.includes(r.elaboration_sandbox)) {
    add('block', 'containment-unrecognized', '/elaboration_sandbox', String(r.elaboration_sandbox));
  } else if (r.elaboration_sandbox !== undefined) {
    add('note', 'containment-claimed', '/elaboration_sandbox', 'Containment is a producer claim until a supervisor probe confirms it.');
  }
  const cp = r.correspondence_provenance;
  if (!cp || cp.applicable !== true) {
    add('block', 'correspondence-unbridged', '/correspondence_provenance', cp?.reason ?? 'no correspondence provenance');
  } else {
    add('block', 'correspondence-unaudited', '/correspondence_provenance', 'Claimed correspondence needs the separate audit.');
  }

  // Scalar pilot eligibility is reported, never granted, by inspection.
  const scalarReasons = [];
  if (JSON.stringify(r.scope.roots) !== JSON.stringify([SCALAR_FIXTURE.root])) scalarReasons.push('root is not zero');
  if (a.expected !== SCALAR_FIXTURE.expected) scalarReasons.push('expected claim is not Expected.claim');
  if (a.mirProfileVersion !== policy.mirProfileVersion) scalarReasons.push('MIR profile is not 1');
  scalarReasons.push('inspection never qualifies a pilot run');

  return {
    claim: {
      authority: 'external',
      producer: 'anneal',
      status: r.status,
      scopeKind: r.scope.kind,
      roots: r.scope.roots,
      theorem: a.theorem,
      expected: a.expected,
      canonicalRoot: a.canonicalRoot,
      wording: 'external claim',
    },
    digests: {
      request: r.request_sha256 ?? null,
      capture: r.capture_sha256 ?? null,
      captureBinary: r.capture_binary_sha256 ?? null,
      modelManifest: r.model_manifest_sha256 ?? null,
      specificationManifest: r.specification_manifest_sha256 ?? null,
      specClosure: r.spec_closure_sha256 ?? null,
    },
    sources: r.sources,
    auditSources: a.sources,
    configuration: r.configuration,
    capture: { mirProfileVersion: a.mirProfileVersion ?? null, sandbox: r.elaboration_sandbox ?? null, target: r.configuration.target ?? null },
    audit: {
      axioms: a.axioms,
      kernelsPassed: a.kernelsPassed ?? null,
      kernelsSkipped: a.kernelsSkipped ?? null,
      auditMode: a.auditMode ?? null,
      producerReplay: a.replay ?? null,
      exactType: a.exactType ?? null,
    },
    gaps: {
      experimental: r.experimental,
      candidateFeatures: r.candidate_features,
      taintReasons: r.taint_reasons,
      assumptions: r.assumptions ?? null,
      deferred: r.deferred ?? null,
      envelopeGaps: env.gaps ?? null,
      stubs: env.stubs ?? null,
    },
    correspondence: cp ?? null,
    volatileTiming: r.timing_ms ?? null,
    scalarPilot: { eligible: false, reasons: scalarReasons },
  };
}

// Public entry point: JSON-safe assessment of an untrusted receipt path.
export async function inspectAnneal(receiptPath) {
  if (typeof receiptPath !== 'string' || receiptPath.length === 0 || receiptPath.includes('\0')) {
    throw new TypeError('inspectAnneal requires a non-empty path string');
  }
  const read = await readBoundedFile(receiptPath, LIMITS.receiptBytes);
  if (!read.ok) {
    const { findings, add } = makeCollector();
    add('reject', read.code, '', read.message);
    return finish({ label: receiptPath, bytes: null, digest: null, dialect: { known: false, schemaVersion: null }, findings });
  }
  return assessReceiptBytes(read.bytes, { label: receiptPath });
}
