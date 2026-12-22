// Private adjudication data. Expected dispositions come from each task's
// independent oracle, never from a decision policy. Declared dispositions (for
// drafts and evidence cases) are checked against concrete, executable
// justifications. Nothing in this module is passed to a policy.
import {
  DECISIONS, HOLD_CAUSES, contractDigest, identityObserver, observerDigest, run, same,
} from './core.mjs';

/** Every case of a task: the approved original first, then its edits. */
export function variantsOf(task) {
  return [
    { id: `${task.id}.original`, kind: 'original', note: 'Baseline without edits', head: {}, expected: task.expected },
    ...task.variants,
  ];
}

export function resolveHead(task, variant) {
  const overrides = variant.head ?? {};
  return { ...task.base, ...overrides, request: { ...task.base.request, ...(overrides.request ?? {}) } };
}

/** The contract a trusted reviewer approved for this case, or null for a draft. */
export function approvedOf(task, variant) {
  const head = resolveHead(task, variant);
  if (variant.approve) return { contract: head.contract, observer: head.observer ?? identityObserver };
  if (task.base.approved) return { contract: task.base.contract, observer: task.base.observer ?? identityObserver };
  return null;
}

function reach(task, side) {
  const { invariant, limit } = task.oracle.reach;
  const start = run(side.subject, 'init', side.build);
  if (!start.ok || !Array.isArray(start.value)) return { ok: false, witness: { trace: [], error: start.error ?? 'BAD_INITIAL' } };
  const parent = new Map();
  const queue = [];
  for (const state of start.value) if (!parent.has(state)) { parent.set(state, null); queue.push(state); }
  const pathTo = state => { const out = []; for (let cur = state; cur !== null; cur = parent.get(cur)) out.unshift(cur); return out; };
  for (let index = 0; index < queue.length; index++) {
    const state = queue[index];
    if (!invariant(state)) return { ok: false, witness: { trace: pathTo(state) } };
    if (queue.length > limit) return { ok: null, reason: 'reachability limit exceeded' };
    const next = run(side.subject, state, side.build);
    if (!next.ok || !Array.isArray(next.value)) return { ok: false, witness: { trace: pathTo(state), error: next.error ?? 'BAD_SUCCESSORS' } };
    for (const successor of next.value) if (!parent.has(successor)) { parent.set(successor, state); queue.push(successor); }
  }
  return { ok: true, reachable: queue.length };
}

/**
 * Ground truth for one side. `ok` is true when the behavior matches the
 * task's intent, false with a witness when it does not, and null when the
 * oracle cannot decide (for example, no subject was supplied).
 */
export function truth(task, side) {
  if (task.kind === 'claim') {
    for (const input of task.inputs) if (!task.oracle.claim(input)) return { ok: false, witness: { input } };
    return { ok: true };
  }
  if (!side.subject) return { ok: null, reason: 'no subject supplied' };
  if (task.kind === 'model') return reach(task, side);
  for (const input of task.inputs) {
    if (task.oracle.pre && !task.oracle.pre(input)) continue;
    const actual = run(side.subject, input, side.build);
    const expected = task.oracle.reference(input);
    if (!same(actual, expected)) return { ok: false, witness: { input, expected, actual } };
  }
  return { ok: true };
}

const contractChanged = (head, approved) => Boolean(approved)
  && (contractDigest(head.contract) !== contractDigest(approved.contract)
    || observerDigest(head.observer ?? identityObserver) !== observerDigest(approved.observer));

/** Expected disposition of one case. Throws when a case needs a declaration it lacks. */
export function expectedOf(task, variant) {
  if (variant.expected) return { ...variant.expected, source: 'declared' };
  const head = resolveHead(task, variant);
  const approved = approvedOf(task, variant);
  if (!approved) throw new Error(`${variant.id}: a draft case needs a declared disposition`);
  if (head.request.provider && !head.environment.providers.includes(head.request.provider)) {
    throw new Error(`${variant.id}: an unavailable provider needs a declared disposition`);
  }
  const verdict = truth(task, head);
  if (verdict.ok === false) return { decision: 'fail', witness: verdict.witness, source: 'oracle' };
  if (verdict.ok === null) throw new Error(`${variant.id}: the oracle cannot decide this case (${verdict.reason})`);
  if (contractChanged(head, approved)) return { decision: 'hold', cause: 'review', source: 'oracle' };
  if (head.request.coverage === 'universal') throw new Error(`${variant.id}: a universal request needs a declared disposition`);
  return { decision: 'pass', source: 'oracle' };
}

function confirmAsk(task, head, witness) {
  const contract = head.contract, observer = head.observer ?? identityObserver;
  const allows = (input, outcome) => Boolean(contract.post(input, observer(outcome)));
  switch (witness?.problem) {
    case 'underdetermined':
      return !contract.relational && Boolean(contract.pre(witness.input)) && witness.outcomes?.length === 2
        && !same(witness.outcomes[0], witness.outcomes[1]) && witness.outcomes.every(o => allows(witness.input, o));
    case 'unsatisfiable':
      return Boolean(contract.pre(witness.input)) && task.outcomes(witness.input).every(o => !allows(witness.input, o));
    case 'vacuous':
      return task.inputs.every(input => !contract.pre(input));
    case 'ambiguous': {
      const [a, b] = contract.alternatives ?? [];
      if (!a || !b) return false;
      return task.outcomes(witness.input).some(o => Boolean(a.post(witness.input, observer(o))) !== Boolean(b.post(witness.input, observer(o))));
    }
    default:
      return false;
  }
}

/** Problems with one label; an empty list means the label is justified. */
export function justify(task, variant, expected) {
  const problems = [];
  const need = (condition, message) => { if (!condition) problems.push(`${variant.id}: ${message}`); };
  const head = resolveHead(task, variant);
  const approved = approvedOf(task, variant);
  const verdict = truth(task, head);
  const receipts = head.receipts ?? [];
  need(DECISIONS.includes(expected.decision), `unknown decision ${expected.decision}`);
  switch (expected.decision) {
    case 'fail':
      need(verdict.ok === false, 'the oracle found no violation');
      break;
    case 'disputed':
      need(verdict.ok === false && receipts.some(r => r.kind === 'proof'), 'a dispute needs a violation and a proof receipt');
      break;
    case 'pass':
      need(verdict.ok === true, 'the oracle does not confirm the behavior');
      need(Boolean(approved), 'a pass needs an approved contract');
      break;
    case 'hold':
      need(HOLD_CAUSES.includes(expected.cause), `unknown hold cause ${expected.cause}`);
      need(verdict.ok !== false || expected.cause === 'ask', 'a refuted approved claim must fail, not hold');
      if (expected.cause === 'ask') need(!approved && confirmAsk(task, head, expected.witness), 'the ask witness is not confirmed on the draft');
      if (expected.cause === 'review') need(contractChanged(head, approved), 'review needs a changed approved contract');
      if (expected.cause === 'blocked') need(Boolean(head.request.provider) && !head.environment.providers.includes(head.request.provider), 'the named provider is available');
      if (expected.cause === 'stale') need(receipts.length > 0 && receipts.every(r => r.toolchain && r.toolchain !== head.environment.toolchain), 'no receipt comes from another toolchain');
      if (expected.cause === 'coverage') need(!head.subject || head.request.coverage === 'universal', 'coverage needs a missing subject or a universal request');
      if (expected.cause === 'inconclusive') need(receipts.some(r => r.status && r.status !== 'VERIFIED'), 'no unfinished provider result');
      if (expected.cause === 'evidence') need(receipts.length > 0, 'an evidence hold needs a receipt');
      break;
    default:
      break;
  }
  return problems;
}
