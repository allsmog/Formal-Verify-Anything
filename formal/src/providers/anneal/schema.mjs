// Known shape of Anneal receipt v3 at the research pin, plus reviewed per-pin policy.
// Declarative data and pure walkers only.

import { SHA256_RE } from './json.mjs';

export const ANNEAL_PINS = Object.freeze({
  research: Object.freeze({
    revision: '5dfc2027737adab6685d99bdaa37ea2b63fb5503',
    leanToolchain: 'leanprover/lean4:v4.35.0',
    qualification: 'planned',
  }),
  observedLater: Object.freeze({
    revision: '3f2abe53d96e922ccb60ebf45ceb226d3820ca2d',
    qualification: 'requires-separate-qualification',
  }),
});

// Reviewed allowlists, one per pin and field. Anything else is unreviewed.
export const REVIEWED_POLICY = Object.freeze({
  [ANNEAL_PINS.research.revision]: Object.freeze({
    candidateFeatures: Object.freeze(['capture_alpha', 'mir_ast', 'mir_semantics']),
    axioms: Object.freeze(['propext', 'Classical.choice', 'Quot.sound']),
    sandboxes: Object.freeze(['linux_bwrap']),
    auditMode: 'strict',
    // con-ron is what the reviewed native pilot reports, lean4 what the upstream sample reports.
    kernels: Object.freeze(['lean4', 'con-ron']),
    leanToolchain: ANNEAL_PINS.research.leanToolchain,
    theorem: 'Proof.verify',
    mirProfileVersion: 1,
    captureSchemaVersion: 5,
    targets: Object.freeze(['x86_64-unknown-linux-gnu']),
  }),
});

export const SCALAR_FIXTURE = Object.freeze({
  pin: ANNEAL_PINS.research.revision,
  root: 'zero',
  signature: 'zero() -> u64',
  expected: 'Expected.claim',
  inputs: Object.freeze({
    'lib.rs': '22208c25edd0603c10494c6e01e3b98045cf9b5fe3cd51f48f323428dc630dfc',
    'Spec.lean': 'caa1ce3c0458cd5b4289cfa57d00bb97453eb1d6fb17868d11f2320f00c23709',
    'Proof.lean': '0979f6490658c98d59ce7d7d00e702f44c9a0ef4a670a4d06a62f8980c3c87ac',
    'request.json': 'dd7ddae274e45bb017adcb8e3b85b128512e4f83521aade3538efb88ef7c38c8',
  }),
  variantLibRs: '0bb30eed60fa92a795ef57fcf2316b4239fc847fa5fddddf36d56d89e6c88316',
});

// Leaf validators.
const leaf = (name, test) => ({ kind: 'leaf', name, test });
const L = {
  str: leaf('string', (v) => typeof v === 'string'),
  bool: leaf('boolean', (v) => typeof v === 'boolean'),
  int: leaf('safe integer', (v) => Number.isSafeInteger(v)),
  nat: leaf('nonnegative safe integer', (v) => Number.isSafeInteger(v) && v >= 0),
  sha: leaf('lowercase sha256 hex', (v) => typeof v === 'string' && SHA256_RE.test(v)),
  json: leaf('any JSON', () => true),
  intOrStr: leaf('integer or string', (v) => Number.isSafeInteger(v) || typeof v === 'string'),
};
const arr = (items) => ({ kind: 'array', items });
const map = (values) => ({ kind: 'map', values });
const obj = (fields, required = []) => ({ kind: 'object', fields, required });

const nameModule = obj({ name: L.str, module: L.str }, ['name', 'module']);

// Pinned cargo-anneal writes a short diagnostic instead of a success
// envelope on a failed proof. It carries no claim, graph or authority.
export const PROOF_FAILURE_V3 = obj({
  schema_version: L.int, status: L.str, phase: L.str, detail: L.str, hint: L.str,
  artifacts: L.str, taint_reasons: arr(L.str), elaboration_sandbox: L.str,
}, ['schema_version', 'status', 'phase', 'detail', 'taint_reasons']);

const graphEdge = obj({
  module: L.str, isMeta: L.bool, importAll: L.bool, isExported: L.bool,
}, ['module', 'isMeta', 'importAll', 'isExported']);

export const RECEIPT_V3 = obj({
  artifacts: L.str,
  specification_manifest_version: L.nat,
  observed_anneal_unstable_features: arr(obj({ id: L.str, source: L.str }, ['id', 'source'])),
  schema_version: L.int,
  status: L.str,
  taint_reasons: arr(L.str),
  elaboration_sandbox: L.str,
  experimental: L.bool,
  candidate_features: arr(L.str),
  request_sha256: L.sha,
  capture_sha256: L.sha,
  capture_binary_sha256: L.sha,
  model_manifest_sha256: L.sha,
  specification_manifest_sha256: L.sha,
  spec_closure_sha256: L.sha,
  toolchain_identity: obj({ sha256_locked: arr(L.str), sha256_recorded: arr(L.str), unhashed: arr(L.str) }),
  correspondence_provenance: obj({ applicable: L.bool, reason: L.str }, ['applicable']),
  scope: obj({ kind: L.str, roots: arr(L.str) }, ['kind', 'roots']),
  selected: arr(obj({ def_id: L.nat, path: L.str, body_index: L.nat }, ['def_id', 'path'])),
  census: arr(obj({
    def_id: L.nat, path: L.str, kind: L.str, has_body: L.bool, selected: L.bool, required: L.bool,
  }, ['def_id', 'path'])),
  sources: arr(obj({ relative_path: L.str, sha256: L.sha }, ['relative_path', 'sha256'])),
  configuration: obj({
    allow_foreign_exports: L.bool,
    crate_root: L.str,
    crate_name: L.str,
    crate_type: L.str,
    panic: L.str,
    edition: L.str,
    target: L.str,
    cfg: arr(L.str),
    env: map(L.str),
    opt_level: L.intOrStr,
    debug_assertions: L.bool,
    overflow_checks: L.bool,
    mir_preserve_ub: L.bool,
    pointer_bits: L.nat,
    endian: L.str,
    declared_source_files: arr(L.str),
  }),
  timing_ms: map(L.nat),
  assumptions: arr(L.str),
  deferred: arr(L.json),
  spec_warnings: arr(L.json),
  audit: obj({
    theorem: L.str,
    canonicalRoot: L.str,
    subject: L.str,
    specification: L.str,
    expected: L.str,
    mirProfileVersion: L.int,
    graph: map(arr(graphEdge)),
    conRonSha256: L.sha,
    expectedConeDeclarations: L.nat,
    expectedConeSha256: L.sha,
    initPrimitivesSha256: L.sha,
    leanexportSha256: L.sha,
    nanodaBinSha256: L.sha,
    pinnedPrimitivesCount: L.nat,
    proofNdjsonSha256: L.sha,
    sysrootPinnedDeclarations: L.nat,
    sysrootPinsSha256: L.sha,
    timingMs: map(L.nat),
    toolchain: L.str,
    moduleIdentities: map(obj({
      sourceSha256: L.sha,
      artifacts: arr(obj({ part: L.str, sha256: L.sha }, ['part', 'sha256'])),
    }, ['sourceSha256', 'artifacts'])),
    axioms: arr(L.str),
    sorryDeclarations: arr(L.json),
    replay: L.bool,
    exactType: L.bool,
    replayedDeclarations: L.nat,
    checkedAlternateProofs: L.nat,
    auditMode: L.str,
    kernelsPassed: arr(L.str),
    kernelsSkipped: arr(L.json),
    paranoidQuorum: L.bool,
    specWarnings: arr(L.json),
    specificationUserDecls: arr(obj({ module: L.str, name: L.str, kind: L.str })),
    specificationEnvelope: obj({
      entries: arr(obj({
        identity: L.str,
        is_unsafe: L.bool,
        terminates: L.bool,
        no_unwind: L.bool,
        no_abort: L.bool,
        require_inhabited: L.bool,
      }, ['identity'])),
      stubs: arr(L.json),
      refutations: arr(L.json),
      claim_shapes: arr(L.str),
      gaps: arr(L.str),
      law_heads: arr(L.json),
      has_step_bounds: L.bool,
    }),
    subjectClosure: arr(nameModule),
    modelClosure: arr(nameModule),
    specificationClosure: arr(nameModule),
    sources: arr(obj({ module: L.str, role: L.str, sourceSha256: L.sha,
      artifacts: arr(obj({ sha256: L.sha }, ['sha256'])),
    }, ['module', 'role', 'sourceSha256'])),
    bindings: obj({
      requestSha256: L.sha,
      captureSha256: L.sha,
      modelManifestSha256: L.sha,
      specificationManifestSha256: L.sha,
    }),
  }, ['theorem', 'canonicalRoot', 'expected', 'axioms', 'sources']),
}, [
  'schema_version', 'status', 'taint_reasons', 'experimental', 'candidate_features',
  'request_sha256', 'capture_sha256', 'scope', 'selected', 'sources', 'configuration', 'audit',
]);

// Fields whose absence leaves a required fact unknown (not malformed, still blocking).
export const EXPECTED_V3_FIELDS = Object.freeze([
  'capture_binary_sha256', 'model_manifest_sha256', 'specification_manifest_sha256',
  'spec_closure_sha256', 'correspondence_provenance', 'census', 'elaboration_sandbox',
  'assumptions', 'deferred', 'audit/bindings', 'audit/mirProfileVersion', 'audit/auditMode',
  'audit/kernelsPassed', 'audit/kernelsSkipped', 'audit/sorryDeclarations', 'audit/specificationEnvelope',
]);

const pointer = (parts) => (parts.length === 0 ? '' : `/${parts.map((p) => String(p).replaceAll('~', '~0').replaceAll('/', '~1')).join('/')}`);

// Walk a value against a shape. Reports malformed, missing-required and unknown fields
// by JSON pointer. Never throws on untrusted data.
export function walkShape(value, shape, parts = [], out = { malformed: [], missing: [], unknown: [] }) {
  // v3 also has legacy receipts whose import entries were bare names.
  if (shape === graphEdge && typeof value === 'string') return out;
  if (shape.kind === 'leaf') {
    if (!shape.test(value)) out.malformed.push({ path: pointer(parts), expected: shape.name });
    return out;
  }
  if (shape.kind === 'array') {
    if (!Array.isArray(value)) { out.malformed.push({ path: pointer(parts), expected: 'array' }); return out; }
    value.forEach((item, index) => walkShape(item, shape.items, [...parts, index], out));
    return out;
  }
  const isObject = value !== null && typeof value === 'object' && !Array.isArray(value);
  if (!isObject) { out.malformed.push({ path: pointer(parts), expected: 'object' }); return out; }
  if (shape.kind === 'map') {
    for (const [k, v] of Object.entries(value)) walkShape(v, shape.values, [...parts, k], out);
    return out;
  }
  for (const key of shape.required) {
    if (!Object.hasOwn(value, key)) out.missing.push({ path: pointer([...parts, key]) });
  }
  for (const [k, v] of Object.entries(value)) {
    if (Object.hasOwn(shape.fields, k)) walkShape(v, shape.fields[k], [...parts, k], out);
    else out.unknown.push({ path: pointer([...parts, k]) });
  }
  return out;
}

export function getPath(value, slashPath) {
  let cur = value;
  for (const key of slashPath.split('/')) {
    if (cur === null || typeof cur !== 'object' || !Object.hasOwn(cur, key)) return undefined;
    cur = cur[key];
  }
  return cur;
}
