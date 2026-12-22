// Shared primitives for the independent reference benchmark. This directory
// deliberately imports nothing from formal/src so that the suite can judge the
// review runtime without sharing its code. Every value here is plain data or a
// fixed, in-repository function; nothing submitted by a user is evaluated.
import { createHash } from 'node:crypto';

export const SUITE_VERSION = 'fva.bench.reference/1';
export const LICENSE = 'MIT; original fixture written for this repository, no third-party material';

export const DECISIONS = Object.freeze(['pass', 'fail', 'hold', 'disputed']);
export const HOLD_CAUSES = Object.freeze(['review', 'ask', 'blocked', 'stale', 'coverage', 'evidence', 'inconclusive']);
export const EDIT_KINDS = Object.freeze(['original', 'source', 'observer', 'spec', 'build', 'combined', 'evidence', 'scope', 'provider']);

/** A typed failure raised by a subject. Its code is part of the observation. */
export class TaskError extends Error {
  constructor(code) {
    super(code);
    this.name = 'TaskError';
    this.code = code;
  }
}

/** Run one subject on one input. Any thrown value becomes an error observation. */
export function run(subject, input, build) {
  try {
    return { ok: true, value: subject(input, build) };
  } catch (error) {
    return { ok: false, error: error instanceof TaskError ? error.code : 'EXCEPTION' };
  }
}

export const ok = value => ({ ok: true, value });
export const err = error => ({ ok: false, error });
export const identityObserver = o => o;

// Deterministic JSON with sorted keys. Used for equality and digests only.
export function stable(value) {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new TypeError('non-finite number in observation');
    if (typeof value === 'bigint') return JSON.stringify(`${value}n`);
    if (typeof value === 'function') return JSON.stringify(`fn:${String(value)}`);
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
}

export const same = (a, b) => stable(a) === stable(b);
export const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex');
export const digest = value => sha256(stable(value));

/**
 * Identity of a contract. Function source text plus explicit params: factories
 * must place every captured value in `params` so two different contracts can
 * never share a digest because their closures print alike.
 */
export function contractDigest(contract) {
  if (!contract) return null;
  return digest({
    id: contract.id, statement: contract.statement ?? null, params: contract.params ?? null,
    pre: String(contract.pre), post: String(contract.post), relational: Boolean(contract.relational),
    alternatives: (contract.alternatives ?? []).map(contractDigest),
  });
}

export const observerDigest = observer => sha256(String(observer ?? identityObserver));
export const subjectDigest = subject => (subject ? sha256(String(subject)) : null);
export const buildDigest = build => digest(build ?? {});
export const receiptsDigest = receipts => digest(receipts ?? []);

/** Identity of the inputs a policy would reuse a result for. */
export function digestsOf(side, environment, receipts, request) {
  return {
    subject: subjectDigest(side.subject), build: buildDigest(side.build), contract: contractDigest(side.contract),
    observer: observerDigest(side.observer ?? identityObserver), receipts: receiptsDigest(receipts),
    environment: digest(environment), request: digest(request),
  };
}
