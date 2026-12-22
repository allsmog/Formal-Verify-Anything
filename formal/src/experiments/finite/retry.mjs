// Finite retry protocol pilot (FVA-053). Experimental only.
//
// A closed JSON model of one message that a sender retries against a handler
// which deduplicates by remembering the message id. No source evaluation,
// embedded functions or expression parser. Two state variables:
//   applied  how many times the side effect ran (natural number)
//   seen     whether the deduplication memory holds the message id
// Actions, in fixed exploration order:
//   deliver  always enabled. If seen, the duplicate is dropped and the state is
//            unchanged (a stuttering step). Otherwise the effect runs once and
//            the id is remembered.
//   restart  always enabled. Volatile memory is erased. Durable memory is kept,
//            which makes restart a stuttering step.
//
// Filter semantics: a successor outside the filter is recorded as a filtered
// edge and checked against the safety invariant, but it is never added to the
// state set or expanded. Any filtered edge downgrades coverage to 'filtered'
// and the claim is limited to the filtered instance.
//
// Fairness semantics (TLA+ style, applied only by checkLiveness):
//   - every state has an implicit stuttering self-loop;
//   - action A is enabled at s only if A changes s (ENABLED <<A>>_vars);
//   - A is taken only by a step that changes the state;
//   - weak:   a behavior is unfair if A is eventually always enabled and never taken;
//   - strong: a behavior is unfair if A is enabled infinitely often and taken finitely often.
// Safety checks ignore fairness. Liveness is never inferred from a safety run.

import { inputError } from '../../review/errors.mjs';
import { deepFreeze, digestObject } from '../../review/canonical.mjs';
import { isPlain, requireClosed, requireArray, requireSafeInt, requireEnum, sameList } from './shape.mjs';

export const MODEL_VERSION = 'fva.pilot.retry/1';
export const PROPERTY_VERSION = 'fva.pilot.retry-property/1';
export const RESULT_VERSION = 'fva.pilot.retry-result/1';
export const CERTIFICATE_VERSION = 'fva.pilot.retry-certificate/1';
export const TRACE_VERSION = 'fva.pilot.retry-trace/1';
export const LASSO_VERSION = 'fva.pilot.retry-lasso/1';
export const ENGINE = Object.freeze({ id: 'fva.pilot.retry.bfs', version: '1' });
export const ACTION_ORDER = Object.freeze(['deliver', 'restart']);
export const DEDUP_KINDS = Object.freeze(['volatile', 'durable']);
export const FAIRNESS_KINDS = Object.freeze(['weak', 'strong']);
export const MAX_BOUND = 64;
export const MAX_ORACLE_STATES = 20;
export const DEFAULT_LIMITS = Object.freeze({ maxStates: 4096, maxEdges: 16384, maxOracleStates: 16 });
export const INITIAL = Object.freeze({ applied: 0, seen: false });

// ---------------------------------------------------------------------------
// Validation

export function validateModel(input) {
  requireClosed(input, ['version', 'dedup', 'filter', 'fairness', 'checkDeadlock'], '$');
  if (input.version !== MODEL_VERSION) throw inputError('UNSUPPORTED_VERSION', `Expected ${MODEL_VERSION}`, { path: '$.version' });
  const dedup = requireEnum(input.dedup, DEDUP_KINDS, '$.dedup');
  let filter = null;
  if (input.filter !== null) {
    requireClosed(input.filter, ['maxApplied'], '$.filter');
    filter = { maxApplied: requireSafeInt(input.filter.maxApplied, '$.filter.maxApplied', 0, MAX_BOUND) };
  }
  requireArray(input.fairness, '$.fairness', { max: ACTION_ORDER.length });
  const seen = new Set();
  const fairness = input.fairness.map((entry, index) => {
    const path = `$.fairness[${index}]`;
    requireClosed(entry, ['action', 'kind'], path);
    const action = requireEnum(entry.action, ACTION_ORDER, `${path}.action`);
    const kind = requireEnum(entry.kind, FAIRNESS_KINDS, `${path}.kind`);
    if (seen.has(action)) throw inputError('DUPLICATE_FAIRNESS', 'At most one fairness condition per action', { path });
    seen.add(action);
    return { action, kind };
  }).sort((a, b) => ACTION_ORDER.indexOf(a.action) - ACTION_ORDER.indexOf(b.action));
  if (typeof input.checkDeadlock !== 'boolean') throw inputError('INVALID_SHAPE', 'Expected a boolean', { path: '$.checkDeadlock' });
  return deepFreeze({ version: MODEL_VERSION, dedup, filter, fairness, checkDeadlock: input.checkDeadlock });
}

export function validateProperty(input) {
  if (!isPlain(input)) throw inputError('INVALID_SHAPE', 'Expected a plain object', { path: '$' });
  const kind = requireEnum(input.kind, ['safety', 'liveness'], '$.kind');
  if (kind === 'safety') {
    requireClosed(input, ['version', 'kind', 'maxApplied'], '$');
  } else {
    requireClosed(input, ['version', 'kind', 'minApplied'], '$');
  }
  if (input.version !== PROPERTY_VERSION) throw inputError('UNSUPPORTED_VERSION', `Expected ${PROPERTY_VERSION}`, { path: '$.version' });
  return kind === 'safety'
    ? deepFreeze({ version: PROPERTY_VERSION, kind, maxApplied: requireSafeInt(input.maxApplied, '$.maxApplied', 0, MAX_BOUND) })
    : deepFreeze({ version: PROPERTY_VERSION, kind, minApplied: requireSafeInt(input.minApplied, '$.minApplied', 0, MAX_BOUND) });
}

export function validateLimits(input) {
  if (input === undefined) return DEFAULT_LIMITS;
  if (!isPlain(input)) throw inputError('INVALID_SHAPE', 'Expected a plain object', { path: '$.limits' });
  const out = { ...DEFAULT_LIMITS };
  for (const key of Object.keys(input)) {
    if (!Object.hasOwn(DEFAULT_LIMITS, key)) throw inputError('UNKNOWN_FIELD', 'Unknown limit', { path: `$.limits.${key.slice(0, 40)}` });
    const max = key === 'maxOracleStates' ? MAX_ORACLE_STATES : 1_000_000;
    out[key] = requireSafeInt(input[key], `$.limits.${key}`, 1, max);
  }
  return Object.freeze(out);
}

// ---------------------------------------------------------------------------
// First implementation: object states, FIFO exploration.

export const stateKey = (state) => `${state.applied}:${state.seen ? 1 : 0}`;
export function parseStateKey(key) {
  const colon = key.indexOf(':');
  return { applied: Number(key.slice(0, colon)), seen: key.slice(colon + 1) === '1' };
}

/** Successor of one action, or null when the action is disabled or unknown. */
export function step(model, state, action) {
  if (action === 'deliver') return state.seen ? { ...state } : { applied: state.applied + 1, seen: true };
  if (action === 'restart') return model.dedup === 'durable' ? { ...state } : { applied: state.applied, seen: false };
  return null;
}

export function successors(model, state) {
  const out = [];
  for (const action of ACTION_ORDER) {
    const next = step(model, state, action);
    if (next !== null) out.push([action, next]);
  }
  return out;
}

const inFilter = (model, state) => model.filter === null || state.applied <= model.filter.maxApplied;

/**
 * FIFO exploration with fixed action order. The first violation found is on a
 * shortest path. Edges into filtered states are counted separately.
 */
export function explore(model, { limits = DEFAULT_LIMITS, violates = null, expand = null } = {}) {
  const initKey = stateKey(INITIAL);
  const predecessor = new Map([[initKey, null]]);
  const order = [initKey];
  const transitions = [];
  const filteredEdges = [];
  const deadlocks = [];
  const snapshot = (extra) => ({ states: [...order], transitions: transitions.map(edge => [...edge]),
    filteredEdges: filteredEdges.map(edge => [...edge]), deadlocks: [...deadlocks], ...extra });
  const pathTo = (key) => {
    const states = [];
    const actions = [];
    for (let cur = key; ;) {
      states.push(parseStateKey(cur));
      const link = predecessor.get(cur);
      if (!link) break;
      actions.push(link.action);
      cur = link.from;
    }
    return { states: states.reverse(), actions: actions.reverse() };
  };
  if (!inFilter(model, INITIAL)) return snapshot({ result: 'inconclusive', cause: 'INITIAL_FILTERED' });
  if (violates && violates(INITIAL)) return snapshot({ result: 'refuted', trace: pathTo(initKey) });
  const frontier = [INITIAL];
  for (let head = 0; head < frontier.length; head++) {
    const state = frontier[head];
    const from = stateKey(state);
    if (expand && !expand(state)) continue;
    const next = successors(model, state);
    if (next.length === 0) deadlocks.push(from);
    for (const [action, target] of next) {
      if (transitions.length + filteredEdges.length >= limits.maxEdges) {
        return snapshot({ result: 'inconclusive', cause: 'PARTIAL_COVERAGE' });
      }
      const to = stateKey(target);
      const inside = inFilter(model, target);
      (inside ? transitions : filteredEdges).push([from, action, to]);
      if (violates && violates(target)) {
        const prefix = pathTo(from);
        return snapshot({ result: 'refuted', trace: { states: [...prefix.states, target], actions: [...prefix.actions, action] } });
      }
      if (!inside || predecessor.has(to)) continue;
      predecessor.set(to, { from, action });
      order.push(to);
      frontier.push(target);
      if (order.length > limits.maxStates) return snapshot({ result: 'inconclusive', cause: 'PARTIAL_COVERAGE' });
    }
  }
  return snapshot({ result: 'complete', coverage: filteredEdges.length ? 'filtered' : 'complete' });
}

// ---------------------------------------------------------------------------
// Second implementation: string keys, explicit universe and fixpoint
// reachability. Used for certificates, trace and lasso replay, and the
// liveness oracle. It deliberately shares no code with step() or explore().

const appliedOf = (key) => Number(key.slice(0, key.indexOf(':')));

export function nextKey(model, key, action) {
  const colon = key.indexOf(':');
  const applied = Number(key.slice(0, colon));
  const seen = key.slice(colon + 1) === '1';
  if (action === 'deliver') return seen ? key : `${applied + 1}:1`;
  if (action === 'restart') return model.dedup === 'volatile' ? `${applied}:0` : key;
  if (action === 'stutter') return key;
  return null;
}

const edgeText = ([from, action, to]) => `${from} ${action} ${to}`;

/** Enumerate the reachable fragment of an explicit bounded universe. */
export function enumerateIndependently(model, property) {
  const cap = model.filter ? model.filter.maxApplied : MAX_BOUND;
  const inside = (key) => appliedOf(key) <= cap;
  const reached = new Set(['0:0']);
  for (let changed = true; changed;) {
    changed = false;
    for (let applied = 0; applied <= cap; applied++) {
      for (const seen of ['0', '1']) {
        const key = `${applied}:${seen}`;
        if (!reached.has(key)) continue;
        for (const action of ['restart', 'deliver']) {
          const to = nextKey(model, key, action);
          if (inside(to) && !reached.has(to)) { reached.add(to); changed = true; }
        }
      }
    }
  }
  const states = [...reached].sort();
  const edges = [];
  const filteredEdges = [];
  for (const key of states) {
    for (const action of ACTION_ORDER) {
      const to = nextKey(model, key, action);
      (inside(to) ? edges : filteredEdges).push(edgeText([key, action, to]));
    }
  }
  if (model.filter === null && filteredEdges.length) return { ok: false, reason: 'UNIVERSE_BOUND_REACHED' };
  const violations = [];
  if (property.kind === 'safety') {
    for (const key of states) if (appliedOf(key) > property.maxApplied) violations.push(key);
    for (const text of filteredEdges) {
      const to = text.split(' ')[2];
      if (appliedOf(to) > property.maxApplied) violations.push(to);
    }
  }
  return { ok: true, states, edges: edges.sort(), filteredEdges: filteredEdges.sort(), violations };
}

/** Validate a positive safety certificate against the independent enumeration. */
export function checkCertificate(model, property, certificate) {
  if (!isPlain(certificate) || certificate.version !== CERTIFICATE_VERSION) return { ok: false, reason: 'unsupported certificate' };
  const reference = enumerateIndependently(model, property);
  if (!reference.ok) return reference;
  const list = (value) => (Array.isArray(value) ? value : null);
  const states = list(certificate.states);
  const transitions = list(certificate.transitions);
  const filtered = list(certificate.filteredEdges);
  if (!states || !transitions || !filtered) return { ok: false, reason: 'certificate fields missing' };
  if (!sameList([...states].sort(), reference.states)) return { ok: false, reason: 'state set differs from the independent enumeration' };
  if (!sameList(transitions.map(edgeText).sort(), reference.edges)) return { ok: false, reason: 'transition set differs from the independent enumeration' };
  if (!sameList(filtered.map(edgeText).sort(), reference.filteredEdges)) return { ok: false, reason: 'filtered edge set differs from the independent enumeration' };
  const coverage = reference.filteredEdges.length ? 'filtered' : 'complete';
  if (certificate.coverage !== coverage) return { ok: false, reason: `coverage must be ${coverage}` };
  if (certificate.edgeCount !== transitions.length + filtered.length) return { ok: false, reason: 'edge count does not match the edges' };
  if (reference.violations.length) return { ok: false, reason: `invariant fails at ${reference.violations[0]}` };
  return { ok: true };
}

const asKey = (state) => (isPlain(state) && Number.isSafeInteger(state.applied) && state.applied >= 0
  && typeof state.seen === 'boolean' ? stateKey(state) : null);

/** Replay a safety counterexample step by step. */
export function replaySafetyTrace(model, property, trace) {
  if (!isPlain(trace) || !Array.isArray(trace.states) || !Array.isArray(trace.actions)) return { ok: false, reason: 'malformed trace' };
  if (trace.states.length !== trace.actions.length + 1) return { ok: false, reason: 'trace states and actions disagree' };
  const keys = trace.states.map(asKey);
  if (keys.some(key => key === null)) return { ok: false, reason: 'malformed trace state' };
  if (keys[0] !== '0:0') return { ok: false, reason: 'trace does not start at the initial state' };
  const cap = model.filter ? model.filter.maxApplied : Number.POSITIVE_INFINITY;
  for (let k = 0; k < trace.actions.length; k++) {
    if (appliedOf(keys[k]) > property.maxApplied) return { ok: false, reason: `invariant already violated before step ${k + 1}` };
    if (appliedOf(keys[k]) > cap) return { ok: false, reason: `trace expands a filtered state at step ${k + 1}` };
    if (!ACTION_ORDER.includes(trace.actions[k])) return { ok: false, reason: `unknown action at step ${k + 1}` };
    if (nextKey(model, keys[k], trace.actions[k]) !== keys[k + 1]) return { ok: false, reason: `state mismatch after step ${k + 1}` };
  }
  if (appliedOf(keys.at(-1)) <= property.maxApplied) return { ok: false, reason: 'final state satisfies the invariant' };
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Fairness: two independent algorithms over an explicit graph.
// nodes: string[], edges: [from, action, to][], fairness: {action, kind}[],
// enabledAt(node, action): true when the action changes the state at node.

function fairOn(members, takenInside, fairness, enabledAt) {
  return fairness.every(({ action, kind }) => {
    if (takenInside(action)) return true;
    const enabled = members.filter(node => enabledAt(node, action)).length;
    return kind === 'weak' ? enabled < members.length : enabled === 0;
  });
}

/**
 * Streett-style emptiness check by recursive SCC decomposition. Returns the
 * members of one fair strongly connected set, or null if none exists.
 */
export function findFairComponent(nodes, edges, fairness, enabledAt) {
  const succ = new Map(nodes.map(node => [node, []]));
  const pred = new Map(nodes.map(node => [node, []]));
  for (const [from, action, to] of edges) {
    if (!succ.has(from) || !succ.has(to)) continue;
    succ.get(from).push({ action, to });
    pred.get(to).push(from);
  }
  const reach = (start, next, within) => {
    const seen = new Set([start]);
    const stack = [start];
    while (stack.length) {
      for (const to of next(stack.pop())) if (within.has(to) && !seen.has(to)) { seen.add(to); stack.push(to); }
    }
    return seen;
  };
  const components = (within) => {
    const left = new Set(within);
    const out = [];
    for (const node of nodes) {
      if (!left.has(node)) continue;
      const forward = reach(node, key => succ.get(key).map(edge => edge.to), within);
      const backward = reach(node, key => pred.get(key), within);
      const component = new Set([...forward].filter(key => backward.has(key)));
      for (const key of component) left.delete(key);
      out.push(component);
    }
    return out;
  };
  const search = (within) => {
    for (const component of components(within)) {
      const members = nodes.filter(node => component.has(node));
      const takenInside = (action) => members.some(node => succ.get(node)
        .some(edge => edge.action === action && edge.to !== node && component.has(edge.to)));
      const failing = fairness.find(condition => !fairOn(members, takenInside, [condition], enabledAt));
      if (!failing) return members;
      const rest = new Set(members.filter(node => !enabledAt(node, failing.action)));
      if (rest.size) {
        const found = search(rest);
        if (found) return found;
      }
    }
    return null;
  };
  return search(new Set(nodes));
}

/**
 * Exhaustive oracle: try every nonempty node subset. A fair behavior exists
 * iff some subset is strongly connected (stuttering makes singletons
 * connected) and satisfies every fairness condition on its internal edges.
 */
export function fairSubsetSearch(nodes, edges, fairness, enabledAt) {
  const n = nodes.length;
  if (n > MAX_ORACLE_STATES) throw inputError('ORACLE_LIMIT', `Subset oracle supports at most ${MAX_ORACLE_STATES} nodes`, { path: '$' });
  const index = new Map(nodes.map((node, i) => [node, i]));
  const out = nodes.map(() => []);
  const inn = nodes.map(() => []);
  for (const [from, action, to] of edges) {
    if (!index.has(from) || !index.has(to) || from === to) continue;
    out[index.get(from)].push({ to: index.get(to), action });
    inn[index.get(to)].push(index.get(from));
  }
  const closure = (start, mask, next) => {
    let seen = 1 << start;
    const stack = [start];
    while (stack.length) {
      for (const j of next(stack.pop())) {
        if ((mask >> j) & 1 && !((seen >> j) & 1)) { seen |= 1 << j; stack.push(j); }
      }
    }
    return seen;
  };
  let tested = 0;
  for (let mask = 1; mask < 2 ** n; mask++) {
    tested++;
    const members = [];
    for (let i = 0; i < n; i++) if ((mask >> i) & 1) members.push(i);
    const first = members[0];
    if (closure(first, mask, i => out[i].map(edge => edge.to)) !== mask) continue;
    if (closure(first, mask, i => inn[i]) !== mask) continue;
    const takenInside = (action) => members.some(i => out[i].some(edge => edge.action === action && (mask >> edge.to) & 1));
    if (fairOn(members.map(i => nodes[i]), takenInside, fairness, enabledAt)) {
      return { fair: members.map(i => nodes[i]), tested };
    }
  }
  return { fair: null, tested };
}

// ---------------------------------------------------------------------------
// Public checks

function assumptionsFor(model, kind) {
  const out = [
    'One message, one handler and one deduplication memory',
    'deliver is always enabled: the sender retries without bound',
    model.dedup === 'durable'
      ? 'restart preserves the deduplication memory: durability is an assumption, not a result'
      : 'restart erases the deduplication memory',
    model.filter
      ? `states with applied > ${model.filter.maxApplied} are filtered: not expanded, invariant still checked`
      : 'no state filter',
  ];
  if (kind === 'safety') out.push('fairness is not used by safety checks; no liveness result is implied');
  else {
    out.push('every state may stutter; an action counts as enabled only when it changes the state');
    out.push(model.fairness.length
      ? `fairness: ${model.fairness.map(f => `${f.kind === 'weak' ? 'WF' : 'SF'}(${f.action})`).join(', ')}`
      : 'no fairness: any behavior may stutter forever');
  }
  return out;
}

function header(model, property) {
  return { version: RESULT_VERSION, engine: ENGINE, modelSha256: digestObject(model), propertySha256: digestObject(property),
    property: property.kind, fairness: model.fairness, filter: model.filter, checkDeadlock: model.checkDeadlock };
}

const counts = (native) => ({ states: native.states.length, transitions: native.transitions.length,
  filteredEdges: native.filteredEdges.length, deadlocks: native.deadlocks.length });

/** Safety: applied never exceeds property.maxApplied. */
export function checkSafety(modelInput, propertyInput, limitsInput) {
  const model = validateModel(modelInput);
  const property = validateProperty(propertyInput);
  if (property.kind !== 'safety') throw inputError('WRONG_PROPERTY_KIND', 'checkSafety needs a safety property', { path: '$.kind' });
  const limits = validateLimits(limitsInput);
  const native = explore(model, { limits, violates: state => state.applied > property.maxApplied });
  const checks = [{ engine: ENGINE.id, mode: 'bfs-safety', outcome: native.result }];
  let result = 'inconclusive';
  let basis = 'none';
  let evidence = null;
  let cause = native.cause ?? null;
  if (native.result === 'refuted') {
    evidence = { version: TRACE_VERSION, states: native.trace.states, actions: native.trace.actions };
    const replay = replaySafetyTrace(model, property, evidence);
    checks.push({ engine: 'fva.pilot.retry.replay', mode: 'trace-replay', outcome: replay.ok ? 'replayed' : 'replay-failed', detail: replay.reason ?? null });
    if (replay.ok) { result = 'refuted'; basis = 'counterexample'; } else cause = 'REPLAY_FAILED';
  } else if (native.result === 'complete') {
    evidence = { version: CERTIFICATE_VERSION, coverage: native.coverage, states: [...native.states].sort(),
      transitions: native.transitions, filteredEdges: native.filteredEdges,
      edgeCount: native.transitions.length + native.filteredEdges.length };
    const verdict = checkCertificate(model, property, evidence);
    checks.push({ engine: 'fva.pilot.retry.enumeration', mode: 'certificate', outcome: verdict.ok ? 'certificate-valid' : 'certificate-rejected', detail: verdict.reason ?? null });
    if (verdict.ok) { result = 'established'; basis = 'exhaustion'; } else cause = 'CERTIFICATE_REJECTED';
  }
  const deadlockFound = model.checkDeadlock && native.deadlocks.length > 0;
  if (deadlockFound && result === 'established') { result = 'refuted'; basis = 'counterexample'; cause = 'DEADLOCK'; }
  return {
    ...header(model, property), result, basis, cause,
    coverage: native.result === 'complete' ? native.coverage : 'not-exhausted',
    scope: result === 'established' ? (native.coverage === 'filtered' ? 'filtered-instance' : 'complete-instance') : null,
    counts: counts(native), evidence, checks, assumptions: assumptionsFor(model, 'safety'), liveness: 'not-checked',
  };
}

function shortestPath(start, targets, adjacency, allowed) {
  const back = new Map([[start, null]]);
  const queue = [start];
  for (let head = 0; head < queue.length; head++) {
    const node = queue[head];
    if (targets.has(node)) {
      const states = [];
      const actions = [];
      for (let cur = node; ;) {
        states.push(cur);
        const link = back.get(cur);
        if (!link) break;
        actions.push(link.action);
        cur = link.from;
      }
      return { states: states.reverse(), actions: actions.reverse() };
    }
    for (const { action, to } of adjacency.get(node) ?? []) {
      if (allowed.has(to) && !back.has(to)) { back.set(to, { from: node, action }); queue.push(to); }
    }
  }
  return null;
}

/** Build a lasso: prefix to the component, then a cycle covering every member and internal changing edge. */
function buildLasso(initKey, members, nodes, edges) {
  const adjacency = new Map();
  for (const [from, action, to] of edges) {
    if (!adjacency.has(from)) adjacency.set(from, []);
    adjacency.get(from).push({ action, to });
  }
  const component = new Set(members);
  const prefix = shortestPath(initKey, component, adjacency, new Set(nodes));
  const entry = prefix.states.at(-1);
  const cycleStates = [entry];
  const cycleActions = [];
  let current = entry;
  const walkTo = (target) => {
    const path = shortestPath(current, new Set([target]), adjacency, component);
    cycleStates.push(...path.states.slice(1));
    cycleActions.push(...path.actions);
    current = target;
  };
  for (const [from, action, to] of edges) {
    if (from === to || !component.has(from) || !component.has(to)) continue;
    walkTo(from);
    cycleStates.push(to);
    cycleActions.push(action);
    current = to;
  }
  for (const node of members) if (!cycleStates.includes(node)) walkTo(node);
  if (current !== entry) walkTo(entry);
  if (cycleActions.length === 0) { cycleStates.push(entry); cycleActions.push('stutter'); }
  return {
    version: LASSO_VERSION,
    prefix: { states: prefix.states.map(parseStateKey), actions: prefix.actions },
    cycle: { states: cycleStates.map(parseStateKey), actions: cycleActions },
  };
}

/** Independent replay of a liveness counterexample, including fairness of the cycle. */
export function replayLasso(model, property, lasso) {
  if (!isPlain(lasso) || !isPlain(lasso.prefix) || !isPlain(lasso.cycle)) return { ok: false, reason: 'malformed lasso' };
  const parts = {};
  for (const name of ['prefix', 'cycle']) {
    const part = lasso[name];
    if (!Array.isArray(part.states) || !Array.isArray(part.actions) || part.states.length !== part.actions.length + 1) {
      return { ok: false, reason: `malformed ${name}` };
    }
    const keys = part.states.map(asKey);
    if (keys.some(key => key === null)) return { ok: false, reason: `malformed ${name} state` };
    for (let k = 0; k < part.actions.length; k++) {
      const action = part.actions[k];
      if (!ACTION_ORDER.includes(action) && !(name === 'cycle' && action === 'stutter')) return { ok: false, reason: `unknown action in ${name}` };
      if (nextKey(model, keys[k], action) !== keys[k + 1]) return { ok: false, reason: `${name} step ${k + 1} does not replay` };
    }
    parts[name] = { keys, actions: part.actions };
  }
  const { prefix, cycle } = parts;
  if (prefix.keys[0] !== '0:0') return { ok: false, reason: 'prefix does not start at the initial state' };
  if (prefix.keys.at(-1) !== cycle.keys[0]) return { ok: false, reason: 'prefix does not reach the cycle' };
  if (cycle.actions.length < 1 || cycle.keys.at(-1) !== cycle.keys[0]) return { ok: false, reason: 'cycle does not close' };
  if ([...prefix.keys, ...cycle.keys].some(key => appliedOf(key) >= property.minApplied)) return { ok: false, reason: 'lasso reaches the goal' };
  const visited = cycle.keys.slice(0, -1);
  for (const { action, kind } of model.fairness) {
    const taken = cycle.actions.some((name, k) => name === action && cycle.keys[k] !== cycle.keys[k + 1]);
    if (taken) continue;
    const enabled = visited.filter(key => nextKey(model, key, action) !== key).length;
    if (kind === 'weak' ? enabled === visited.length : enabled > 0) return { ok: false, reason: `cycle violates ${kind} fairness of ${action}` };
  }
  return { ok: true };
}

function oracleRegion(model, property) {
  const goal = (key) => appliedOf(key) >= property.minApplied;
  if (goal('0:0')) return { nodes: [], edges: [] };
  const nodes = ['0:0'];
  const known = new Set(nodes);
  for (let i = 0; i < nodes.length && nodes.length <= MAX_ORACLE_STATES + 1; i++) {
    for (const action of ['restart', 'deliver']) {
      const to = nextKey(model, nodes[i], action);
      if (!goal(to) && !known.has(to)) { known.add(to); nodes.push(to); }
    }
  }
  const edges = [];
  for (const from of nodes) {
    for (const action of ACTION_ORDER) {
      const to = nextKey(model, from, action);
      if (known.has(to)) edges.push([from, action, to]);
    }
  }
  return { nodes: nodes.sort(), edges };
}

/** Liveness: eventually applied >= property.minApplied, under the model's explicit fairness. */
export function checkLiveness(modelInput, propertyInput, limitsInput) {
  const model = validateModel(modelInput);
  const property = validateProperty(propertyInput);
  if (property.kind !== 'liveness') throw inputError('WRONG_PROPERTY_KIND', 'checkLiveness needs a liveness property', { path: '$.kind' });
  const limits = validateLimits(limitsInput);
  const goal = (state) => state.applied >= property.minApplied;
  const native = explore(model, { limits, expand: state => !goal(state) });
  const base = { ...header(model, property), assumptions: assumptionsFor(model, 'liveness'), counts: counts(native) };
  const checks = [{ engine: ENGINE.id, mode: 'bfs-region', outcome: native.result }];
  const stop = (cause, extra = {}) => ({ ...base, result: 'inconclusive', basis: 'none', cause, evidence: null, checks, ...extra });
  if (native.result !== 'complete') return stop(native.cause ?? 'PARTIAL_COVERAGE');
  if (native.filteredEdges.length) return stop('FILTER_TRUNCATES_BEHAVIORS');
  const bad = native.states.filter(key => !goal(parseStateKey(key)));
  const badSet = new Set(bad);
  const edges = native.transitions.filter(([from, , to]) => badSet.has(from) && badSet.has(to));
  const enabledAt = (key, action) => {
    const next = step(model, parseStateKey(key), action);
    return next !== null && stateKey(next) !== key;
  };
  const component = findFairComponent(bad, edges, model.fairness, enabledAt);
  checks.push({ engine: 'fva.pilot.fairness.scc', mode: 'streett-scc', outcome: component ? 'fair-cycle' : 'no-fair-cycle' });

  const region = oracleRegion(model, property);
  if (region.nodes.length > limits.maxOracleStates) return stop('ORACLE_LIMIT');
  if (!sameList(region.nodes, [...bad].sort())) {
    checks.push({ engine: 'fva.pilot.fairness.subsets', mode: 'region', outcome: 'disagree' });
    return stop('ORACLE_DISAGREES');
  }
  const oracle = fairSubsetSearch(region.nodes, region.edges, model.fairness,
    (key, action) => nextKey(model, key, action) !== key);
  checks.push({ engine: 'fva.pilot.fairness.subsets', mode: 'all-subsets', outcome: oracle.fair ? 'fair-cycle' : 'no-fair-cycle', subsets: oracle.tested });
  if (Boolean(component) !== Boolean(oracle.fair)) return stop('ORACLE_DISAGREES');

  if (!component) {
    return { ...base, result: 'established', basis: 'exhaustion', cause: null, checks,
      evidence: { version: 'fva.pilot.retry-liveness/1', nonGoalStates: [...bad].sort(), subsetsChecked: oracle.tested } };
  }
  const lasso = buildLasso(stateKey(INITIAL), component, bad, edges);
  const replay = replayLasso(model, property, lasso);
  checks.push({ engine: 'fva.pilot.retry.replay', mode: 'lasso-replay', outcome: replay.ok ? 'replayed' : 'replay-failed', detail: replay.reason ?? null });
  if (!replay.ok) return stop('REPLAY_FAILED');
  return { ...base, result: 'refuted', basis: 'counterexample', cause: null, evidence: lasso, checks };
}
