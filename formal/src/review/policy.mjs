// Pure decision procedure. No IO, no clocks, no environment: every input is
// parsed data and locally resolved trust facts. Returns a fva.review.view/1
// object plus ordered reason details with field paths and next actions.

export const COVERAGE_RANK = Object.freeze({ example: 0, bounded: 1, 'finite-exhaustive': 2, universal: 3 });
const PRIORITY = Object.freeze({ pass: 0, hold: 1, fail: 2, disputed: 3 });

const NEXT = {
  CONTRACT_CHANGED: 'evaluate against the approved base contract, and review the proposal separately',
  STALE_EVIDENCE: 'check the current target; the stored result is historical',
  UNKNOWN_FRESHNESS: 'compare against an explicit target before relying on this result',
  UNVERIFIED_IMPORT: 'replay under a local profile to obtain admissible evidence',
  FIXTURE_ONLY: 'built-in fixture data cannot clear a gate; check a real target',
  ARTIFACTS_INCOMPLETE: 'restore the missing artifacts or replay',
  NO_ELIGIBLE_EVIDENCE: 'run check under an authorized profile',
  EVIDENCE_CONFLICT: 'investigate both records; neither recency nor counts resolve a conflict',
  REPLAY_DIVERGED: 'investigate the divergent replay before relying on either result',
  SCOPE_MISMATCH: 'establish correspondence between the model and the requested scope',
  PARTIAL_COVERAGE: 'raise the budget or use a checker with sufficient coverage',
  BLOCKING_GAP: 'resolve the listed gaps',
  REVIEW_PENDING: 'a human reviewer must approve this exact contract in the trusted store',
  SUBJECT_MISMATCH: 'restore the base repository, entry, property and model path, or review this subject as a new base',
  SUBJECT_UNIDENTIFIED: 'use a base bundle from a directory whose fva-review.json names a repository and entry',
  APPROVAL_REVOKED: 'obtain a new approval; the previous one was revoked',
  APPROVAL_EXPIRED: 'renew the approval',
  APPROVAL_NOT_YET_VALID: 'check the approval issue time and the local clock',
  CLOCK_UNAVAILABLE: 'provide a trusted clock so approvals can be validated',
  CHECKER_INCONCLUSIVE: 'inspect the cause, then rerun with a sufficient budget',
  CHECKER_UNSUPPORTED: 'select a checker that supports this target',
  CHECKER_MISSING: 'install or enable the required checker',
  NO_REQUIRED_PROPERTY: 'declare at least one required property',
};

/**
 * @typedef {{receiptSha256: string, receipt: object, origin: 'local'|'authenticated'|'external'|'fixture',
 *   checkedHere: boolean, artifactsVerified: boolean, coverage: string, scope: string,
 *   replay?: 'none'|'same-engine'|'independent-checker'|'diverged'}} Evidence
 * @param {{contract: object, contractSha256: string, expectedContractSha256?: string|null, targetSha256: string|null,
 *   requiredScope?: string, requiredCoverage?: string, approval: {status: string, reasons: string[]},
 *   evidence: Evidence[], allowFixture?: boolean}} input
 */
export function evaluateClaim(input) {
  const details = [];
  const add = (code, extra = {}) => { if (!details.some(item => item.code === code && item.path === (extra.path ?? null))) details.push({ code, path: null, ...extra, next: NEXT[code] ?? null }); };
  const requiredScope = input.requiredScope ?? input.contract.scope;
  const requiredCoverage = input.requiredCoverage ?? input.contract.coverage;
  const evidence = input.evidence ?? [];

  if (input.expectedContractSha256 && input.expectedContractSha256 !== input.contractSha256) {
    add('CONTRACT_CHANGED', { path: 'contractSha256', expected: input.expectedContractSha256, observed: input.contractSha256 });
  }
  const rows = evidence.map(item => {
    const freshness = input.targetSha256 == null ? 'unknown' : item.receipt.requestSha256 === input.targetSha256 ? 'current' : 'stale';
    const trusted = (item.origin === 'local' && item.checkedHere === true) || item.origin === 'authenticated' || (item.origin === 'fixture' && input.allowFixture === true);
    const inScope = item.scope === input.contract.scope;
    if (!inScope) add('SCOPE_MISMATCH', { path: 'evidence.scope', evidence: item.receiptSha256,
      expected: input.contract.scope, observed: item.scope });
    const admitted = trusted && item.artifactsVerified === true && freshness === 'current' && inScope;
    if (!trusted) add(item.origin === 'fixture' ? 'FIXTURE_ONLY' : 'UNVERIFIED_IMPORT', { evidence: item.receiptSha256 });
    else if (!item.artifactsVerified) add('ARTIFACTS_INCOMPLETE', { evidence: item.receiptSha256 });
    if (freshness === 'stale') add('STALE_EVIDENCE', { path: 'requestSha256', expected: input.targetSha256, observed: item.receipt.requestSha256, evidence: item.receiptSha256 });
    if (freshness === 'unknown') add('UNKNOWN_FRESHNESS', { evidence: item.receiptSha256 });
    return { ...item, freshness, admitted };
  });
  const admitted = rows.filter(row => row.admitted);
  const results = new Set(admitted.map(row => row.receipt.result));
  const pick = admitted.find(row => row.receipt.result === 'refuted') ?? admitted.find(row => row.receipt.result === 'established')
    ?? admitted[0] ?? rows[0] ?? null;
  const view = {
    version: 'fva.review.view/1', receiptSha256: pick?.receiptSha256 ?? null, targetSha256: input.targetSha256 ?? null,
    contractSha256: input.contractSha256, scope: input.contract.scope, coverage: input.contract.coverage,
    result: pick?.receipt.result ?? 'inconclusive', basis: pick?.receipt.basis ?? 'none',
    freshness: pick?.freshness ?? (input.targetSha256 == null ? 'unknown' : 'stale'),
    review: input.approval.status === 'approved' ? 'approved' : input.approval.status === 'revoked' ? 'revoked' : 'pending',
    origin: pick?.origin ?? 'local', replay: rows.find(row => row.replay === 'diverged')?.replay ?? pick?.replay ?? 'none',
    decision: 'hold', reasons: [], evidence: [], missing: [], next: '',
  };
  view.evidence = (admitted.length ? admitted : rows).map(row => row.receiptSha256);

  const diverged = rows.some(row => row.replay === 'diverged');
  if (results.has('established') && results.has('refuted')) {
    add('EVIDENCE_CONFLICT', { evidence: admitted.filter(row => ['established', 'refuted'].includes(row.receipt.result)).map(row => row.receiptSha256) });
    view.decision = 'disputed';
    view.evidence = rows.map(row => row.receiptSha256);
  } else if (diverged) {
    add('REPLAY_DIVERGED', { evidence: rows.map(row => row.receiptSha256) });
    view.decision = 'disputed';
    view.evidence = rows.map(row => row.receiptSha256);
  } else if (details.some(item => item.code === 'CONTRACT_CHANGED')) {
    view.decision = 'hold';
  } else if (!pick || !pick.admitted) {
    add('NO_ELIGIBLE_EVIDENCE');
    view.decision = 'hold';
  } else {
    let blocked = false;
    if (requiredScope !== input.contract.scope) {
      add('SCOPE_MISMATCH', { path: 'scope', expected: requiredScope, observed: input.contract.scope });
      view.missing.push(`correspondence: ${input.contract.scope} to ${requiredScope}`);
      blocked = true;
    }
    const result = pick.receipt.result;
    if (result === 'refuted' && !blocked) {
      if (input.approval.status === 'approved') view.decision = 'fail';
      else { for (const code of input.approval.reasons) add(code); view.decision = 'hold'; }
    } else if (result === 'established' && !blocked) {
      if (typeof pick.coverage !== 'string' || typeof requiredCoverage !== 'string' ||
          !Object.hasOwn(COVERAGE_RANK, pick.coverage) || !Object.hasOwn(COVERAGE_RANK, requiredCoverage) ||
          COVERAGE_RANK[pick.coverage] < COVERAGE_RANK[requiredCoverage]) {
        add('PARTIAL_COVERAGE', { path: 'coverage', expected: requiredCoverage, observed: pick.coverage }); blocked = true;
      }
      if (pick.receipt.gaps.length) {
        add('BLOCKING_GAP', { path: 'receipt.gaps', observed: pick.receipt.gaps.length });
        view.missing.push(...pick.receipt.gaps); blocked = true;
      }
      if (input.approval.status !== 'approved') { for (const code of input.approval.reasons) add(code); blocked = true; }
      view.decision = blocked ? 'hold' : 'pass';
    } else if (result === 'inconclusive') {
      add('CHECKER_INCONCLUSIVE'); view.decision = 'hold';
    } else if (result === 'unsupported') {
      add('CHECKER_UNSUPPORTED'); view.decision = 'hold';
    } else view.decision = 'hold';
  }
  if (view.decision === 'pass') for (const code of input.approval.reasons) add(code);
  view.reasons = details.map(item => item.code);
  view.next = details.find(item => item.next && item.code !== 'SELF_REVIEW')?.next
    ?? (view.decision === 'pass' ? 'none; the approved claim holds for this exact target' : view.decision === 'fail'
      ? 'restore the guard or request a separate policy decision' : 'inspect the reasons');
  return { view, details };
}

/** Combine rows with priority disputed > fail > hold > pass. Optional rows never hide required ones. */
export function combineDecisions(rows) {
  const required = rows.filter(row => row.required);
  if (!required.length) return { decision: 'hold', reasons: ['NO_REQUIRED_PROPERTY'] };
  let decision = 'pass';
  const reasons = new Set();
  for (const row of required) {
    const value = row.view?.decision;
    const known = typeof value === 'string' && Object.hasOwn(PRIORITY, value);
    const next = known ? value : 'hold';
    if (!known) reasons.add('UNKNOWN_DECISION');
    if (PRIORITY[next] > PRIORITY[decision]) decision = next;
    for (const reason of row.view?.reasons ?? []) reasons.add(reason);
  }
  return { decision, reasons: [...reasons] };
}

export const DECISION_EXIT = Object.freeze({ pass: 0, fail: 1, hold: 2, disputed: 3 });
export const RESULT_EXIT = Object.freeze({ established: 0, refuted: 1, inconclusive: 2, unsupported: 2 });
