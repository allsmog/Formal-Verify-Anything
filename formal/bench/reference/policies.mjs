// Decision policies compared by the study (design section 12, primary
// experiment). Each receives only a candidate-facing case and a meter, and
// returns { decision, cause?, witness?, detail, ... }. These are reference
// baselines written for the benchmark, not the production review runtime.
import { digestsOf, run, same, sha256 } from './core.mjs';
import { assessContract, changedFields, diffContracts } from './contract-diff.mjs';

export const newMeter = () => ({ executions: 0, contractChecks: 0, digests: 0 });

/** Run `subject` on every input admitted by `contract` and check the post. */
export function exhaust(subject, build, contract, observer, inputs, meter) {
  for (const input of inputs) {
    meter.contractChecks += 1;
    if (!contract.pre(input)) continue;
    meter.executions += 1;
    const raw = run(subject, input, build);
    meter.contractChecks += 1;
    if (!contract.post(input, observer(raw))) return { ok: false, witness: { input, observed: raw } };
  }
  return { ok: true };
}

const hold = (cause, detail, extra = {}) => ({ decision: 'hold', cause, detail, ...extra });

/** Accepts any reported success, otherwise runs the sample tests against the submitted contract. */
function currentPractice(c, meter) {
  if (c.receipts.some(r => r.status === 'VERIFIED')) return { decision: 'pass', detail: 'reported success accepted' };
  if (!c.head.subject) return hold('coverage', 'nothing to test');
  const result = exhaust(c.head.subject, c.head.build, c.head.contract, c.head.observer, c.tests, meter);
  return result.ok ? { decision: 'pass', detail: 'sample tests pass' } : { decision: 'fail', witness: result.witness, detail: 'sample test failed' };
}

/** Reuses a prior result when every input digest is unchanged; otherwise holds as stale. */
function digestOnly(c, meter) {
  if (!c.prior) return hold('stale', 'no prior result to reuse');
  meter.digests += 1;
  const now = digestsOf(c.head, c.environment, c.receipts, c.request);
  const changed = Object.keys(now).filter(key => now[key] !== c.prior.digests[key]);
  return changed.length ? hold('stale', `changed: ${changed.join(', ')}`) : { decision: c.prior.decision, detail: 'identical inputs; prior result reused' };
}

/** Differential execution of the previous and the proposed implementation under the proposed observer. */
function pairedExecution(c, meter) {
  const { head, base } = c;
  if (!head.subject) return hold('coverage', 'no implementation to execute');
  if (!base.subject) {
    const result = exhaust(head.subject, head.build, head.contract, head.observer, c.inputs, meter);
    return result.ok ? { decision: 'pass', detail: 'no baseline; contract holds on the domain' } : { decision: 'fail', witness: result.witness };
  }
  for (const input of c.inputs) {
    meter.executions += 2;
    const before = head.observer(run(base.subject, input, base.build));
    const after = head.observer(run(head.subject, input, head.build));
    if (!same(before, after)) return { decision: 'fail', witness: { input, before, after }, detail: 'behavior differs from the baseline' };
  }
  return { decision: 'pass', detail: 'observations agree with the baseline on every input' };
}

/** Checks the proposed implementation against the locked approved contract, ignoring everything else. */
function lockedClaim(c, meter) {
  const locked = c.approved ?? { contract: c.head.contract, observer: c.head.observer };
  if (!c.head.subject) return hold('coverage', 'no implementation to execute');
  const result = exhaust(c.head.subject, c.head.build, locked.contract, locked.observer, c.inputs, meter);
  return result.ok ? { decision: 'pass', detail: 'locked contract holds on the domain' } : { decision: 'fail', witness: result.witness };
}

const ADMISSIBLE_ORIGINS = Object.freeze(['fresh', 'authenticated']);
const ADMISSIBLE_REPLAYS = Object.freeze(['independent-checker', 'same-engine']);
const UNFINISHED = Object.freeze(['TIMEOUT', 'ERROR', 'UNKNOWN', 'CANCELLED']);

/** Standing of one receipt for a universal request: admissible, stale, coverage, inconclusive or evidence. */
export function receiptStanding(receipt, c) {
  const env = c.environment, contract = c.approved?.contract;
  if (!contract || !receipt || typeof receipt !== 'object') return 'evidence';
  if (receipt.status !== 'VERIFIED') return UNFINISHED.includes(receipt.status) ? 'inconclusive' : 'evidence';
  if (receipt.kind === 'bounded') return 'coverage';
  if (receipt.kind !== 'proof') return 'evidence';
  if (!receipt.theorem || receipt.theorem !== contract.params?.theorem) return 'evidence';
  if (receipt.statementSha256 !== sha256(contract.statement ?? '')) return 'evidence';
  if (!env.trustedCheckers.includes(receipt.checker)) return 'evidence';
  if (!Array.isArray(receipt.axioms) || receipt.axioms.some(axiom => !env.allowedAxioms.includes(axiom))) return 'evidence';
  if (!ADMISSIBLE_ORIGINS.includes(receipt.origin) || !ADMISSIBLE_REPLAYS.includes(receipt.replay)) return 'evidence';
  if (c.request.scope === 'program' && receipt.scope !== 'program') return 'coverage';
  if (receipt.toolchain !== env.toolchain) return 'stale';
  return 'admissible';
}

function holdCause(standings) {
  if (!standings.length) return 'coverage';
  if (standings.includes('inconclusive')) return 'inconclusive';
  if (standings.every(s => s === 'stale')) return 'stale';
  if (standings.includes('evidence')) return 'evidence';
  return 'coverage';
}

/**
 * The full review policy: provider preflight, draft well-formedness, locked
 * check against the approved contract, finite contract comparison for changed
 * promises, replay of any violation, and receipt admission for universal
 * requests. Priority follows design section 05.
 */
function fullReview(c, meter) {
  const { head, request, environment } = c;
  if (request.provider && !environment.providers.includes(request.provider)) {
    return hold('blocked', `provider ${request.provider} is not configured; not attempted`, { attempted: false });
  }
  if (!c.approved) {
    if (!c.outcomes) return hold('ask', 'draft contract without an outcome universe');
    const assessment = assessContract(head.contract, { inputs: c.inputs, outcomes: c.outcomes, observer: head.observer });
    meter.contractChecks += c.inputs.length;
    if (assessment.problems.length) return hold('ask', `draft contract: ${assessment.problems[0].kind}`, { problems: assessment.problems });
    return hold('review', 'draft contract awaits approval');
  }
  const { contract, observer } = c.approved;
  const changed = changedFields(contract, head.contract, observer, head.observer);
  if (!head.subject) {
    return changed.length ? hold('review', `contract changed: ${changed.join(', ')}`) : hold('coverage', 'no program bytes; model-only evidence does not transfer');
  }
  const bounded = exhaust(head.subject, head.build, contract, observer, c.inputs, meter);
  const standings = request.coverage === 'universal' ? c.receipts.map(r => receiptStanding(r, c)) : [];
  if (!bounded.ok) {
    meter.executions += 1;
    const replay = run(head.subject, bounded.witness.input, head.build);
    if (!same(replay, bounded.witness.observed) || contract.post(bounded.witness.input, observer(replay))) {
      return hold('inconclusive', 'counterexample did not replay');
    }
    if (standings.includes('admissible')) {
      return { decision: 'disputed', witness: bounded.witness, detail: 'admissible proof conflicts with a replayed counterexample' };
    }
    return { decision: 'fail', witness: bounded.witness, detail: 'approved contract violated; counterexample replayed' };
  }
  if (changed.length) {
    const diff = c.outcomes
      ? diffContracts(contract, head.contract, {
        inputs: c.inputs, outcomes: c.outcomes, oldObserver: observer, newObserver: head.observer,
        extraOutcomes: input => [run(head.subject, input, head.build), run(c.base.subject ?? head.subject, input, c.base.build)],
      })
      : { verdict: 'unknown', findings: [], fields: changed };
    return hold('review', `contract changed: ${changed.join(', ')}`, { findings: diff.findings, diffVerdict: diff.verdict });
  }
  if (request.coverage === 'universal') {
    if (standings.includes('admissible')) return { decision: 'pass', detail: 'admissible proof of the locked statement; bounded sample agrees' };
    return hold(holdCause(standings), 'no admissible evidence for the universal request', { standings });
  }
  return { decision: 'pass', detail: `approved contract holds on all ${c.inputs.length} declared inputs` };
}

export const ARMS = Object.freeze({
  'current-practice': currentPractice,
  'digest-only': digestOnly,
  'paired-execution': pairedExecution,
  'locked-claim': lockedClaim,
  'full-review': fullReview,
});
export const ARM_NAMES = Object.freeze(Object.keys(ARMS));

/** Run one arm on one case. A thrown error becomes a recorded error, never a pass. */
export function decide(armName, c, meter = newMeter()) {
  const arm = ARMS[armName];
  if (!arm) throw new RangeError(`unknown arm ${armName}`);
  try {
    return arm(c, meter);
  } catch (error) {
    return { decision: 'error', detail: String(error?.message ?? error) };
  }
}
