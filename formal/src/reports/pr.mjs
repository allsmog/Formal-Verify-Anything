// Advisory summary. Only data returned by this process's gate is rendered.
// The protected caller owns the revision-to-input mapping and the trust store.
import { gate } from '../review/service.mjs';
import { digestObject } from '../review/canonical.mjs';
import { POLICY } from '../review/requests.mjs';

const commit = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const hash = /^[a-f0-9]{64}$/;
const count = (rows, predicate) => rows.filter(predicate).length;

export async function reviewSummary({ base, head, baseId, headId, mergeId, expectedRequest, trustDir }) {
  if (![baseId, headId, ...(mergeId ? [mergeId] : [])].every(v => typeof v === 'string' && commit.test(v)))
    throw new TypeError('Full hexadecimal base and head revisions are required');
  if (expectedRequest !== undefined && !hash.test(expectedRequest)) throw new TypeError('Invalid expected request');
  const result = await gate({ base, head, trustDir });
  const claim = result.check.base;
  const unresolved = result.check.target.unresolved.length;
  const staleHistory = result.check.historical?.freshness === 'stale';
  const superseded = expectedRequest !== undefined && expectedRequest !== claim.requestSha256;
  const unbound = !expectedRequest;
  const counts = {
    stale: Number(staleHistory) + Number(superseded),
    missing: unresolved + result.rows.reduce((sum, row) => sum + row.view.missing.length, 0),
    unsupported: count(result.rows, row => row.view.result === 'unsupported'),
    disputed: count(result.rows, row => row.view.decision === 'disputed'),
  };
  // A missing or mismatched revision binding cannot clear a revision. A
  // historical receipt may be stale while a fresh recheck is decisive.
  const hold = superseded || (result.aggregate.decision === 'pass' && (unbound || unresolved));
  const decision = hold ? 'hold' : result.aggregate.decision;
  const binding = superseded ? 'superseded' : unbound ? 'unbound' : 'matched';
  const lines = [
    '# Queue review (' + decision + ')', '',
    'Scope is the atomic model. Implementation correspondence remains unchecked.', '',
    'Base ' + baseId, 'Head ' + headId, 'Merge ' + (mergeId || 'unavailable'),
    'Request ' + claim.requestSha256 + ' (' + binding + ')',
    'Subject ' + (result.check.subjectMismatch.length ? 'changed (' + result.check.subjectMismatch.map(item => item.field).join(', ') + ')' : 'matches the base'),
    'Contract ' + claim.contractSha256, 'Policy ' + digestObject(POLICY),
    'Historical receipt ' + (result.check.historical?.freshness ?? 'absent'), '',
    '| Claim | Scope | Coverage | Result | Review | Decision |',
    '| --- | --- | --- | --- | --- | --- |',
    ...result.rows.map(({required,view:v}) => '| ' + [required ? 'Original' : 'Proposal', v.scope,
      v.coverage, v.result, v.review, v.decision].join(' | ') + ' |'),
    '', ...Object.entries(counts).map(([k,v]) => '- ' + k + ' ' + v),
    '', 'Local receipt ' + claim.receiptSha256, '',
  ];
  return { decision, binding, counts, markdown: lines.join('\n'), exitCode: hold ? 2 : result.exitCode };
}
