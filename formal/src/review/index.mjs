// Public surface of the review service. Adapters (CLI, MCP, reports) should
// import from here only. Providers and renderers are not part of this surface.
export {
  demoQueue, inspect, compare, check, explain, replay, exportBundle, gate, approve, revoke, doctor,
  resolveContractSource, computeComparison, runClaim, PROFILES, OUTPUT_VERSION, DOCTOR_TASKS,
} from './service.mjs';
export { readBundle, writeBundle, ObjectSet, BUNDLE_LIMITS } from './bundle.mjs';
export { parseStrictJson, canonicalize, digestObject, sha256Hex } from './canonical.mjs';
export { decodeObject } from './schema.mjs';
export { evaluateClaim, combineDecisions } from './policy.mjs';
export { ReviewError, EXIT } from './errors.mjs';
export { contractDiff, compareContracts } from './contract-diff.mjs';
