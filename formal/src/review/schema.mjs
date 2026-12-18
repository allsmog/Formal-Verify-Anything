// Closed schemas for review objects. Every object rejects unknown fields,
// requires every listed field and uses tagged versions. Unknown versions are
// reported separately so a reader can show them as metadata without admission.

import { SHA_PATTERN } from './canonical.mjs';
import { inputError } from './errors.mjs';

export const MAX_QUEUE_BOUND = 100000;
const MAX_TEXT = 4096;

const s = {
  text: (max = MAX_TEXT) => ({ t: 'string', max }),
  id: () => ({ t: 'string', max: 200, pattern: /^[A-Za-z0-9][A-Za-z0-9._:/@+-]*$/ }),
  sha: () => ({ t: 'sha' }),
  shaOrNull: () => ({ t: 'sha', nullable: true }),
  int: (min = 0, max = Number.MAX_SAFE_INTEGER) => ({ t: 'int', min, max }),
  bool: () => ({ t: 'bool' }),
  oneOf: (...values) => ({ t: 'enum', values }),
  lit: (value) => ({ t: 'enum', values: [value] }),
  list: (item, max = 1000) => ({ t: 'array', item, max }),
  map: (item, max = 100) => ({ t: 'map', item, max }),
  obj: (fields, optional = []) => ({ t: 'object', fields, optional: new Set(optional) }),
  nullable: (spec) => ({ ...spec, nullable: true }),
};

function validate(value, spec, path) {
  if (value === null && spec.nullable) return;
  const bad = (message) => { throw inputError('SCHEMA_VIOLATION', message, { path }); };
  switch (spec.t) {
    case 'string':
      if (typeof value !== 'string') bad('Expected a string');
      if (value.length > spec.max) bad(`String longer than ${spec.max}`);
      if (spec.pattern && !spec.pattern.test(value)) bad('String has an invalid format');
      return;
    case 'sha':
      if (typeof value !== 'string' || !SHA_PATTERN.test(value)) bad('Expected 64 lowercase hex digits');
      return;
    case 'int':
      if (!Number.isSafeInteger(value) || value < spec.min || value > spec.max) bad(`Expected an integer in [${spec.min}, ${spec.max}]`);
      return;
    case 'bool':
      if (typeof value !== 'boolean') bad('Expected a boolean');
      return;
    case 'enum':
      if (!spec.values.includes(value)) bad(`Expected one of ${spec.values.map(v => JSON.stringify(v)).join(', ')}`);
      return;
    case 'array':
      if (!Array.isArray(value)) bad('Expected an array');
      if (value.length > spec.max) bad(`Array longer than ${spec.max}`);
      value.forEach((item, index) => validate(item, spec.item, `${path}[${index}]`));
      return;
    case 'map':
      if (!value || typeof value !== 'object' || Array.isArray(value)) bad('Expected an object');
      if (Object.keys(value).length > spec.max) bad(`More than ${spec.max} entries`);
      for (const [key, item] of Object.entries(value)) {
        if (!/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(key)) bad(`Invalid key ${JSON.stringify(key).slice(0, 70)}`);
        validate(item, spec.item, `${path}.${key}`);
      }
      return;
    case 'object': {
      if (!value || typeof value !== 'object' || Array.isArray(value)) bad('Expected an object');
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(spec.fields, key)) throw inputError('UNKNOWN_FIELD', `Unknown field ${JSON.stringify(key).slice(0, 70)}`, { path: `${path}.${key}` });
      }
      for (const [key, child] of Object.entries(spec.fields)) {
        if (!Object.hasOwn(value, key)) {
          if (spec.optional.has(key)) continue;
          throw inputError('MISSING_FIELD', `Missing required field ${key}`, { path: `${path}.${key}` });
        }
        validate(value[key], child, `${path}.${key}`);
      }
      return;
    }
    default:
      bad('Unsupported schema');
  }
}

const SCOPE = s.oneOf('model', 'captured-ir', 'program', 'binary');
const COVERAGE = s.oneOf('universal', 'finite-exhaustive', 'bounded', 'example');
const RESULT = s.oneOf('established', 'refuted', 'inconclusive', 'unsupported');
const BASIS = s.oneOf('proof', 'certificate', 'exhaustion', 'bounded', 'execution', 'counterexample', 'none');
const REF = s.obj({ role: s.id(), path: s.text(512), bytes: s.int(0), sha256: s.sha() });
const ACTION = s.oneOf('admit', 'finish');

export const SCHEMAS = {
  'queue.model/1': s.obj({
    version: s.lit('queue.model/1'), initial: s.int(0, MAX_QUEUE_BOUND), capacity: s.int(0, MAX_QUEUE_BOUND),
    guard: s.oneOf('lt', 'le'), finish: s.lit('decrement-positive'),
  }),
  'queue.invariant/1': s.obj({
    version: s.lit('queue.invariant/1'), lower: s.int(0, MAX_QUEUE_BOUND + 1), upper: s.int(0, MAX_QUEUE_BOUND + 1),
    observation: s.lit('active'), atomic: s.lit(true),
  }),
  'fva.review.project/1': s.obj({
    version: s.lit('fva.review.project/1'), repository: s.id(), entry: s.id(), propertyId: s.id(),
    model: s.text(512), proposedInvariant: s.nullable(s.text(512)), question: s.nullable(s.text(500)),
  }, ['proposedInvariant', 'question']),
  'fva.review.contract/1': s.obj({
    version: s.lit('fva.review.contract/1'), propertyId: s.id(), question: s.text(500), scope: SCOPE, coverage: COVERAGE,
    semantics: s.text(200), quantifier: s.text(200), domain: s.text(500), pre: s.text(500), post: s.text(500),
    observations: s.list(s.text(100), 50), outcomes: s.list(s.text(100), 50), assumptions: s.list(s.text(500), 50),
    exclusions: s.list(s.text(500), 50), bounds: s.map(s.int(0)), nativeSpecSha256: s.sha(),
    meaningClosureSha256: s.sha(), observerSha256: s.sha(), buildPolicySha256: s.sha(),
  }),
  'fva.review.subject/1': s.obj({
    version: s.lit('fva.review.subject/1'), repository: s.id(), entry: s.id(), programSourceSha256: s.shaOrNull(),
    modelSha256: s.shaOrNull(), closureSha256: s.sha(), buildSha256: s.sha(),
  }),
  'fva.review.closure/1': s.obj({
    version: s.lit('fva.review.closure/1'),
    entries: s.list(s.obj({ path: s.text(512), role: s.id(), executable: s.bool(), bytes: s.int(0), sha256: s.sha() }), 10000),
    unresolved: s.list(s.obj({ path: s.text(512), code: s.id() }), 10000),
    excluded: s.list(s.obj({ path: s.text(512), reason: s.id() }), 10000),
  }),
  'fva.review.build/1': s.obj({
    version: s.lit('fva.review.build/1'), checker: s.id(), checkerVersion: s.id(), semantics: s.id(), actionOrder: s.list(ACTION, 2),
  }),
  'fva.review.request/1': s.obj({
    version: s.lit('fva.review.request/1'), contractSha256: s.sha(), subjectSha256: s.sha(), bindingSha256: s.sha(),
    proofPackageSha256: s.shaOrNull(), policySha256: s.sha(), providerLockSha256: s.sha(), budgetSha256: s.sha(), planSha256: s.sha(),
  }),
  'fva.review.receipt/1': s.obj({
    version: s.lit('fva.review.receipt/1'), requestSha256: s.sha(), runId: s.id(), parentReceiptSha256: s.shaOrNull(),
    providerId: s.id(), nativeStatus: s.id(), result: RESULT, basis: BASIS, artifacts: s.list(REF, 1000),
    obligationsSha256: s.sha(), assumptionsUsed: s.list(s.text(500), 50), gaps: s.list(s.text(500), 50),
    trustedComponents: s.list(s.text(200), 50), checksSha256: s.sha(), usageSha256: s.sha(), provenanceSha256: s.sha(),
  }),
  'fva.review.trace/1': s.obj({
    version: s.lit('fva.review.trace/1'), states: s.list(s.int(0, MAX_QUEUE_BOUND + 1), MAX_QUEUE_BOUND + 2),
    actions: s.list(ACTION, MAX_QUEUE_BOUND + 1), final: s.int(0, MAX_QUEUE_BOUND + 1),
  }),
  'fva.review.certificate/1': s.obj({
    version: s.lit('fva.review.certificate/1'), states: s.list(s.int(0, MAX_QUEUE_BOUND + 1), MAX_QUEUE_BOUND + 2),
    transitions: s.list(s.obj({ from: s.int(0, MAX_QUEUE_BOUND + 1), action: ACTION, to: s.int(0, MAX_QUEUE_BOUND + 1) }), 2 * MAX_QUEUE_BOUND + 4),
    edgeCount: s.int(0),
  }),
  'fva.review.obligations/1': s.obj({
    version: s.lit('fva.review.obligations/1'),
    obligations: s.list(s.obj({ id: s.id(), role: s.id(), expected: s.text(500), coverage: COVERAGE, result: RESULT,
      evidence: s.list(s.sha(), 20), unresolved: s.list(s.text(500), 50) }), 100),
  }),
  'fva.review.checks/1': s.obj({
    version: s.lit('fva.review.checks/1'),
    checks: s.list(s.obj({ engine: s.id(), mode: s.id(), version: s.id(), subjectSha256: s.sha(), exact: s.bool(),
      outcome: s.id(), detail: s.text(500) }), 20),
  }),
  'fva.review.usage/1': s.obj({
    version: s.lit('fva.review.usage/1'), statesVisited: s.int(0), edgesVisited: s.int(0),
    elapsedMs: s.nullable(s.int(0)), termination: s.id(),
  }),
  'fva.review.provenance/1': s.obj({
    version: s.lit('fva.review.provenance/1'), producer: s.id(), runId: s.id(), startedAt: s.nullable(s.text(40)),
    isolation: s.id(), origin: s.oneOf('local', 'fixture'), parentRunId: s.nullable(s.id()),
  }),
  'fva.review.binding/1': s.obj({
    version: s.lit('fva.review.binding/1'), propertyId: s.id(), entry: s.id(), native: s.id(), observation: s.id(),
    outcomes: s.list(s.id(), 10),
  }),
  'fva.review.policy/1': s.obj({
    version: s.lit('fva.review.policy/1'), requiredScope: SCOPE, requiredCoverage: COVERAGE, requireApproval: s.bool(),
    admit: s.list(s.id(), 10),
  }),
  'fva.review.provider-lock/1': s.obj({
    version: s.lit('fva.review.provider-lock/1'), providerId: s.id(), providerVersion: s.id(), certificateChecker: s.id(),
  }),
  'fva.review.budget/1': s.obj({ version: s.lit('fva.review.budget/1'), maxStates: s.int(1), maxEdges: s.int(1) }),
  'fva.review.plan/1': s.obj({
    version: s.lit('fva.review.plan/1'), obligations: s.list(s.obj({ id: s.id(), evidence: BASIS }), 50),
    steps: s.list(s.id(), 20), fallbacks: s.list(s.id(), 20),
  }),
  'fva.review.meaning/1': s.obj({
    version: s.lit('fva.review.meaning/1'), nativeSchema: s.id(), predicate: s.id(), observer: s.id(),
  }),
  'fva.review.observer/1': s.obj({ version: s.lit('fva.review.observer/1'), observation: s.id(), type: s.id() }),
  'fva.review.build-policy/1': s.obj({
    version: s.lit('fva.review.build-policy/1'), checkers: s.list(s.id(), 10), semantics: s.id(),
  }),
  'fva.review.bundle/1': s.obj({
    version: s.lit('fva.review.bundle/1'),
    roots: s.obj({ receipt: s.sha(), request: s.sha(), contract: s.sha(), subject: s.sha(), proposedContract: s.shaOrNull() }),
    objects: s.list(s.obj({ sha256: s.sha(), bytes: s.int(0), roles: s.list(s.id(), 8) }), 10000),
    missing: s.list(s.obj({ sha256: s.sha(), role: s.id(), reason: s.id() }), 10000),
    provenance: s.obj({ producer: s.id(), derivation: s.oneOf('check', 'replay', 'export') }),
  }),
  'fva.review.approval/1': s.obj({
    version: s.lit('fva.review.approval/1'), approvalId: s.id(), repository: s.id(), propertyId: s.id(), entry: s.id(),
    contractSha256: s.sha(), policySha256: s.sha(), scope: SCOPE, reviewer: s.id(), selfReview: s.bool(),
    issuedAt: s.text(40), expiresAt: s.nullable(s.text(40)), revocationId: s.id(),
  }),
};

export const KNOWN_VERSIONS = new Set(Object.keys(SCHEMAS));

/** Validate a parsed value against the schema named by its version field. */
export function decodeObject(value, expectedVersion, path = '$') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw inputError('SCHEMA_VIOLATION', 'Expected an object', { path });
  const version = value.version;
  if (typeof version !== 'string') throw inputError('MISSING_FIELD', 'Missing version tag', { path: `${path}.version` });
  if (!KNOWN_VERSIONS.has(version)) throw inputError('UNSUPPORTED_VERSION', `Unsupported version ${JSON.stringify(version).slice(0, 80)}`, { path: `${path}.version` });
  if (expectedVersion) {
    const allowed = Array.isArray(expectedVersion) ? expectedVersion : [expectedVersion];
    if (!allowed.includes(version)) throw inputError('WRONG_VERSION', `Expected ${allowed.join(' or ')}`, { path: `${path}.version`, expected: allowed, observed: version });
  }
  validate(value, SCHEMAS[version], path);
  if (version === 'queue.invariant/1' && value.lower > value.upper) {
    throw inputError('VACUOUS_INVARIANT', 'Invariant lower bound exceeds upper bound; no state satisfies it', { path });
  }
  return value;
}
