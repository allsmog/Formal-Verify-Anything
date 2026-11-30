import { createHash } from 'node:crypto';
import { GuardError } from './guard.mjs';

// An Evidence record is the only thing a finding may cite. Tools produce records;
// agents cite their IDs. Each record states what kind of process produced it
// (authority), how close it came to the real code running (confidence), and where
// it ran (environment). See formal/docs/evidence-fidelity-design.md.

export const EVIDENCE_SCHEMA_VERSION = 1;

export const PREDICATES = Object.freeze([
  'fva.proof', 'fva.source-citation', 'fva.model-fidelity', 'fva.reproduction', 'fva.prior-art', 'fva.review',
]);

export const AUTHORITIES = Object.freeze([
  'lean-kernel', 'filesystem-read', 'process-execution', 'corpus-search', 'agent-assertion',
]);

// inferred: true of a model only. derived: read from the real source, not run.
// observed: the real code did it.
export const CONFIDENCE_RANK = Object.freeze({ inferred: 1, derived: 2, observed: 3 });

export const ISOLATIONS = Object.freeze(['none', 'loopback-only']);

// The authority each predicate must carry. A record whose authority does not
// match its predicate is refused, so no producer can claim a stronger kind.
const PREDICATE_AUTHORITY = Object.freeze({
  'fva.proof': 'lean-kernel',
  'fva.source-citation': 'filesystem-read',
  'fva.model-fidelity': 'filesystem-read',
  'fva.reproduction': 'process-execution',
  'fva.prior-art': 'corpus-search',
  'fva.review': 'agent-assertion',
});

// The highest confidence each authority can support.
const AUTHORITY_CEILING = Object.freeze({
  'lean-kernel': 'inferred', 'filesystem-read': 'derived', 'process-execution': 'observed',
  'corpus-search': 'derived', 'agent-assertion': 'inferred',
});

/** JSON with sorted keys, so equal content always hashes to the same digest. */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).filter(key => value[key] !== undefined).sort();
  return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

const digestOf = text => createHash('sha256').update(text).digest('hex');

/** The digest covers every field except the digest and the ID derived from it. */
export function contentDigestOf(record) {
  const { contentDigest, evidenceId, ...content } = record;
  return digestOf(canonicalJson(content));
}

export const evidenceIdOf = digest => `ev_${digest.slice(0, 24)}`;

/** Build a sealed-content record. The ledger adds the MAC; this adds the digest and ID. */
export function makeEvidence({ predicateType, producer, confidence, environment = null, payload, coverage = null,
  limitations = [], claimRef = null, stance = 'supports', producedAt = new Date().toISOString() }) {
  if (!PREDICATES.includes(predicateType)) throw new GuardError(`unknown evidence predicate: ${predicateType}`);
  const authority = PREDICATE_AUTHORITY[predicateType];
  if (!(confidence in CONFIDENCE_RANK)) throw new GuardError(`unknown confidence: ${confidence}`);
  if (CONFIDENCE_RANK[confidence] > CONFIDENCE_RANK[AUTHORITY_CEILING[authority]])
    throw new GuardError(`${authority} evidence cannot be ${confidence}`);
  if (!['supports', 'contradicts'].includes(stance)) throw new GuardError('stance must be supports or contradicts');
  if (environment !== null && !ISOLATIONS.includes(environment.isolation))
    throw new GuardError(`unknown isolation: ${environment.isolation}`);
  const record = {
    schemaVersion: EVIDENCE_SCHEMA_VERSION, predicateType, producer, authority, confidence, environment,
    claimRef, stance, payload, coverage, limitations, producedAt,
  };
  const contentDigest = contentDigestOf(record);
  return { evidenceId: evidenceIdOf(contentDigest), ...record, contentDigest };
}

/** Recompute a record's digest and ID. Returns a reason string, or null when intact. */
export function checkEvidenceIntegrity(record) {
  if (!record || typeof record !== 'object') return 'not a record';
  if (!PREDICATES.includes(record.predicateType)) return `unknown predicate ${record.predicateType}`;
  if (record.authority !== PREDICATE_AUTHORITY[record.predicateType]) return 'authority does not match predicate';
  if (!(record.confidence in CONFIDENCE_RANK)) return 'unknown confidence';
  if (CONFIDENCE_RANK[record.confidence] > CONFIDENCE_RANK[AUTHORITY_CEILING[record.authority]]) return 'confidence above authority ceiling';
  const digest = contentDigestOf(record);
  if (digest !== record.contentDigest) return 'content digest mismatch';
  if (evidenceIdOf(digest) !== record.evidenceId) return 'evidence ID does not match content';
  return null;
}

export const atLeast = (confidence, required) => CONFIDENCE_RANK[confidence] >= CONFIDENCE_RANK[required];
