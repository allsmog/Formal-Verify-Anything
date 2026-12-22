// Bounded explicit-state checker for the closed queue.model/1 format.
// No source evaluation, embedded functions or expression parsing: the model is
// four validated integers and two enumerated words. Exploration is FIFO with a
// fixed action order, so the first violation found is a shortest trace.

export const PROVIDER_ID = 'fva.finite.queue';
export const PROVIDER_VERSION = '1';
export const ACTION_ORDER = Object.freeze(['admit', 'finish']);
export const DEFAULT_LIMITS = Object.freeze({ maxStates: 100003, maxEdges: 200008 });

function admitEnabled(model, active) {
  return model.guard === 'lt' ? active < model.capacity : active <= model.capacity;
}

/** Enabled labeled successors of one state, in fixed action order. */
export function successors(model, active) {
  const out = [];
  if (admitEnabled(model, active)) out.push(['admit', active + 1]);
  if (active > 0) out.push(['finish', active - 1]);
  return out;
}

export function holds(invariant, active) {
  return active >= invariant.lower && active <= invariant.upper;
}

/**
 * Explore all reachable states. Returns a typed native outcome.
 * @returns {{result: 'established'|'refuted'|'inconclusive', states: number[], transitions: [number,string,number][],
 *   edgeCount: number, trace?: {states:number[], actions:string[], final:number}, cause?: string}}
 */
export function explore(model, invariant, limits = DEFAULT_LIMITS) {
  const predecessor = new Map([[model.initial, null]]);
  const order = [model.initial];
  const transitions = [];
  const pathTo = (state) => {
    const states = [], actions = [];
    for (let cur = state; cur !== undefined;) {
      states.push(cur);
      const link = predecessor.get(cur);
      if (!link) break;
      actions.push(link.action);
      cur = link.from;
    }
    return { states: states.reverse(), actions: actions.reverse() };
  };
  if (!holds(invariant, model.initial)) {
    return { result: 'refuted', states: [...order], transitions, edgeCount: 0,
      trace: { states: [model.initial], actions: [], final: model.initial } };
  }
  const frontier = [model.initial];
  let head = 0;
  while (head < frontier.length) {
    const state = frontier[head++];
    for (const [action, next] of successors(model, state)) {
      transitions.push([state, action, next]);
      if (transitions.length > limits.maxEdges) {
        return { result: 'inconclusive', cause: 'PARTIAL_COVERAGE', states: [...order], transitions, edgeCount: transitions.length };
      }
      if (!holds(invariant, next)) {
        const prefix = pathTo(state);
        return { result: 'refuted', states: [...order], transitions, edgeCount: transitions.length,
          trace: { states: [...prefix.states, next], actions: [...prefix.actions, action], final: next } };
      }
      if (!predecessor.has(next)) {
        predecessor.set(next, { from: state, action });
        order.push(next);
        frontier.push(next);
        if (order.length > limits.maxStates) {
          return { result: 'inconclusive', cause: 'PARTIAL_COVERAGE', states: [...order], transitions, edgeCount: transitions.length };
        }
      }
    }
  }
  return { result: 'established', states: [...order], transitions, edgeCount: transitions.length };
}

/**
 * Independent replay of a counterexample. Each step must be enabled, every
 * intermediate state must satisfy the invariant and the last must violate it.
 */
export function replayTrace(model, invariant, trace) {
  let active = model.initial;
  if (trace.states[0] !== active) return { ok: false, reason: 'trace does not start at the initial state' };
  if (trace.states.length !== trace.actions.length + 1) return { ok: false, reason: 'trace states and actions disagree' };
  for (let k = 0; k < trace.actions.length; k++) {
    if (!holds(invariant, active)) return { ok: false, reason: `invariant already violated before step ${k + 1}` };
    const action = trace.actions[k];
    let next;
    if (action === 'admit') {
      if (!(model.guard === 'lt' ? active < model.capacity : active <= model.capacity)) return { ok: false, reason: `admit disabled at step ${k + 1}` };
      next = active + 1;
    } else if (action === 'finish') {
      if (active <= 0) return { ok: false, reason: `finish disabled at step ${k + 1}` };
      next = active - 1;
    } else return { ok: false, reason: 'unknown action' };
    if (trace.states[k + 1] !== next) return { ok: false, reason: `state mismatch after step ${k + 1}` };
    active = next;
  }
  if (active !== trace.final) return { ok: false, reason: 'final state mismatch' };
  if (holds(invariant, active)) return { ok: false, reason: 'final state satisfies the invariant' };
  return { ok: true };
}

/**
 * Second implementation: validate a positive certificate against explicit
 * adjacency lists built from the model definition. Rejects missing or extraneous
 * edges even when the claimed edge count happens to be correct.
 */
export function checkCertificate(model, invariant, certificate) {
  const states = certificate.states;
  const stateSet = new Set(states);
  if (stateSet.size !== states.length) return { ok: false, reason: 'duplicate state in certificate' };
  if (!stateSet.has(model.initial)) return { ok: false, reason: 'initial state missing' };
  const table = new Map();
  for (const state of states) {
    const row = [];
    if (model.guard === 'le' ? state <= model.capacity : state < model.capacity) row.push(`admit>${state + 1}`);
    if (state >= 1) row.push(`finish>${state - 1}`);
    table.set(state, row);
  }
  const claimed = new Map(states.map(state => [state, []]));
  for (const edge of certificate.transitions) {
    if (!claimed.has(edge.from)) return { ok: false, reason: `transition from unlisted state ${edge.from}` };
    if (!stateSet.has(edge.to)) return { ok: false, reason: `transition to unlisted state ${edge.to}` };
    claimed.get(edge.from).push(`${edge.action}>${edge.to}`);
  }
  for (const state of states) {
    const expected = [...table.get(state)].sort();
    const got = [...claimed.get(state)].sort();
    if (expected.length !== got.length || expected.some((value, index) => value !== got[index])) {
      return { ok: false, reason: `transitions of state ${state} do not match the model` };
    }
    if (!holds(invariant, state)) return { ok: false, reason: `invariant fails at state ${state}` };
  }
  if (certificate.edgeCount !== certificate.transitions.length) return { ok: false, reason: 'edge count does not match transitions' };
  const reached = new Set([model.initial]);
  const stack = [model.initial];
  while (stack.length) {
    const state = stack.pop();
    for (const label of claimed.get(state)) {
      const to = Number(label.split('>')[1]);
      if (!reached.has(to)) { reached.add(to); stack.push(to); }
    }
  }
  if (reached.size !== stateSet.size) return { ok: false, reason: 'certificate lists an unreachable state' };
  return { ok: true };
}

/** Run the provider and its independent checks. Returns native objects ready to persist. */
export function runFiniteCheck(model, invariant, limits = DEFAULT_LIMITS) {
  const native = explore(model, invariant, limits);
  const checks = [{ engine: PROVIDER_ID, mode: 'explore-fifo', version: PROVIDER_VERSION, outcome: native.result }];
  let result = native.result;
  let evidence = null;
  if (native.result === 'refuted') {
    evidence = { version: 'fva.review.trace/1', states: native.trace.states, actions: native.trace.actions, final: native.trace.final };
    const replay = replayTrace(model, invariant, evidence);
    checks.push({ engine: 'fva.finite.replay', mode: 'trace-replay', version: PROVIDER_VERSION,
      outcome: replay.ok ? 'replayed' : 'replay-failed', detail: replay.ok ? 'counterexample replayed step by step' : replay.reason });
    if (!replay.ok) result = 'inconclusive';
  } else if (native.result === 'established') {
    evidence = { version: 'fva.review.certificate/1', states: [...native.states].sort((a, b) => a - b),
      transitions: native.transitions.map(([from, action, to]) => ({ from, action, to })), edgeCount: native.edgeCount };
    const verdict = checkCertificate(model, invariant, evidence);
    checks.push({ engine: 'fva.finite.adjacency', mode: 'certificate', version: PROVIDER_VERSION,
      outcome: verdict.ok ? 'certificate-valid' : 'certificate-rejected', detail: verdict.ok ? 'every state, edge and invariant rechecked' : verdict.reason });
    if (!verdict.ok) result = 'inconclusive';
  }
  const basis = result === 'established' ? 'exhaustion' : result === 'refuted' ? 'counterexample' : 'none';
  return { native, result, basis, evidence, checks };
}
