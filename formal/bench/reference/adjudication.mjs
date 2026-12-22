// Independent adjudication records. The suite ships with none: every label is
// the suite author's until outside reviewers classify the cases blind (before
// seeing any tool decision). A task counts as accepted only when every one of
// its cases has at least two distinct blind reviewers who agree with the label.
import { DECISIONS, HOLD_CAUSES } from './core.mjs';

export const ADJUDICATION_VERSION = 'fva.bench.adjudication/1';
export const REQUIRED_REVIEWERS = 2;
const FIELDS = new Set(['version', 'reviewer', 'caseId', 'decision', 'cause', 'blind', 'minutes', 'notes']);
const VERDICTS = [...DECISIONS, 'unresolved'];
// Opaque pseudonyms only; this rejects e-mail addresses and free-form names.
const REVIEWER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Parse a document: either an array of records or { version, records }. */
export function parseAdjudications(text) {
  const doc = JSON.parse(text);
  if (Array.isArray(doc)) return doc;
  if (doc && typeof doc === 'object' && doc.version === ADJUDICATION_VERSION && Array.isArray(doc.records)) return doc.records;
  throw new TypeError(`expected an array or { "version": "${ADJUDICATION_VERSION}", "records": [...] }`);
}

/** Keep valid records; report every rejected one with its index. */
export function validateAdjudications(records, caseIds) {
  const known = new Set(caseIds);
  const valid = [], errors = [], pairs = new Set();
  records.forEach((record, index) => {
    const fail = message => errors.push(`record ${index}: ${message}`);
    if (!record || typeof record !== 'object' || Array.isArray(record)) return fail('not an object');
    const extra = Object.keys(record).filter(key => !FIELDS.has(key));
    if (extra.length) return fail(`unknown field ${extra[0]}`);
    if (record.version !== ADJUDICATION_VERSION) return fail('unsupported version');
    if (typeof record.reviewer !== 'string' || !REVIEWER.test(record.reviewer)) return fail('reviewer must be an opaque pseudonym');
    if (!known.has(record.caseId)) return fail(`unknown case ${String(record.caseId)}`);
    if (!VERDICTS.includes(record.decision)) return fail(`unknown decision ${String(record.decision)}`);
    if (record.decision === 'hold' ? !HOLD_CAUSES.includes(record.cause) : record.cause !== undefined) return fail('cause is required for hold and only for hold');
    if (typeof record.blind !== 'boolean') return fail('blind must be true or false');
    if (record.minutes !== undefined && !(Number.isFinite(record.minutes) && record.minutes >= 0)) return fail('minutes must be a nonnegative number');
    if (record.notes !== undefined && (typeof record.notes !== 'string' || record.notes.length > 2000)) return fail('notes must be a string of at most 2000 characters');
    const pair = `${record.reviewer}\n${record.caseId}`;
    if (pairs.has(pair)) return fail('duplicate reviewer and case');
    pairs.add(pair);
    valid.push(record);
  });
  return { records: valid, errors };
}

const category = r => (r.decision === 'hold' ? `hold:${r.cause}` : r.decision);
const agrees = (record, label) => category(record) === category(label);

/** Cohen's kappa between two reviewers on the cases both classified. */
export function cohensKappa(first, second) {
  const byCase = new Map(first.map(r => [r.caseId, category(r)]));
  const shared = second.filter(r => byCase.has(r.caseId)).map(r => [byCase.get(r.caseId), category(r)]);
  if (!shared.length) return { shared: 0, agreement: null, kappa: null };
  const n = shared.length;
  const observed = shared.filter(([a, b]) => a === b).length / n;
  const counts = new Map();
  for (const [a, b] of shared) {
    counts.set(a, [(counts.get(a)?.[0] ?? 0) + 1, counts.get(a)?.[1] ?? 0]);
    counts.set(b, [counts.get(b)?.[0] ?? 0, (counts.get(b)?.[1] ?? 0) + 1]);
  }
  let expected = 0;
  for (const [ca, cb] of counts.values()) expected += (ca / n) * (cb / n);
  const kappa = expected === 1 ? null : (observed - expected) / (1 - expected);
  return { shared: n, agreement: Math.round(observed * 10000) / 10000, kappa: kappa === null ? null : Math.round(kappa * 10000) / 10000 };
}

/**
 * Per-task adjudication status: pending, partial, unresolved, disputed or accepted.
 * `labelled` is the output of labelSuite().
 */
export function summarizeAdjudication(records, labelled) {
  const byCase = new Map();
  for (const record of records) byCase.set(record.caseId, [...(byCase.get(record.caseId) ?? []), record]);
  const byTask = new Map();
  for (const entry of labelled) byTask.set(entry.task.id, [...(byTask.get(entry.task.id) ?? []), entry]);
  const tasks = {};
  const disagreements = [];
  for (const [taskId, entries] of byTask) {
    let any = false, unresolved = false, disputed = false, complete = true;
    for (const { case: c, label } of entries) {
      const list = byCase.get(c.caseId) ?? [];
      if (list.length) any = true;
      for (const record of list) {
        if (record.decision === 'unresolved') unresolved = true;
        else if (!agrees(record, label)) { disputed = true; disagreements.push({ caseId: c.caseId, reviewer: record.reviewer, recorded: category(record), label: category(label) }); }
      }
      const blindReviewers = new Set(list.filter(r => r.blind && r.decision !== 'unresolved').map(r => r.reviewer));
      if (blindReviewers.size < REQUIRED_REVIEWERS) complete = false;
    }
    tasks[taskId] = !any ? 'pending' : unresolved ? 'unresolved' : disputed ? 'disputed' : complete ? 'accepted' : 'partial';
  }
  const reviewers = [...new Set(records.map(r => r.reviewer))].sort();
  const pairwise = [];
  for (let i = 0; i < reviewers.length; i++) {
    for (let j = i + 1; j < reviewers.length; j++) {
      pairwise.push({ reviewers: [reviewers[i], reviewers[j]],
        ...cohensKappa(records.filter(r => r.reviewer === reviewers[i]), records.filter(r => r.reviewer === reviewers[j])) });
    }
  }
  const counts = { pending: 0, partial: 0, unresolved: 0, disputed: 0, accepted: 0 };
  for (const status of Object.values(tasks)) counts[status] += 1;
  return {
    records: records.length, reviewers: reviewers.length, nonBlindRecords: records.filter(r => !r.blind).length,
    minutes: records.reduce((sum, r) => sum + (r.minutes ?? 0), 0), tasks, counts, disagreements, pairwise,
  };
}
