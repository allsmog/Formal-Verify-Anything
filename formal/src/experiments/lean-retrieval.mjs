// Dependency-scoped lemma lookup benchmark (FVA-061).
//
// Retrieval sees only declarations visible before the goal under its pinned
// imports: the transitive import closure plus earlier declarations in the
// goal's own module. Future declarations, benchmark solutions, held-out
// family material and the goal itself are excluded before any scoring. Every
// returned premise is re-checked by a separately written verifier. Two
// deterministic methods are compared on the same scope: exact matching up to
// variable renaming (baseline) and ranked token-overlap lookup. No model,
// network or verifier code is involved; retrieval only proposes tactics that
// still pass the unchanged guard and final admission.
import { validateTactic } from '../guard.mjs';

export const RETRIEVAL_SCHEMA = 'fva.lean-retrieval-benchmark/1';
export const DEFAULT_RETRIEVAL_K = 3;

export class RetrievalError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'RetrievalError';
    this.code = code;
  }
}

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const declarationName = /^[A-Za-z_][A-Za-z0-9_']*(?:\.[A-Za-z_][A-Za-z0-9_']*)*$/u;
const TOKEN = /[A-Za-z_][A-Za-z0-9_'.]*|\d+|[()]|[^\sA-Za-z0-9_()]+/gu;
const SOLUTION_ROLES = new Set(['benchmark-solution', 'reference-proof']);
/** Locale-independent code-unit order, so rankings are identical on every machine. */
const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function wellFormed(decl) {
  return isRecord(decl) && typeof decl.name === 'string' && declarationName.test(decl.name) &&
    typeof decl.module === 'string' && decl.module.length > 0 && Number.isSafeInteger(decl.order) && decl.order >= 0 &&
    typeof decl.type === 'string' && decl.type.length > 0 &&
    (decl.params === undefined || (Array.isArray(decl.params) && decl.params.every(p => typeof p === 'string')));
}

function checkContext(context) {
  if (!isRecord(context) || typeof context.theorem !== 'string' || typeof context.module !== 'string' ||
      !Number.isSafeInteger(context.order) || !Array.isArray(context.imports) || !context.imports.every(i => typeof i === 'string'))
    throw new RetrievalError('invalid_context', 'Retrieval context needs theorem, module, order and imports');
  return { heldOutFamilies: [], ...context };
}

/** Breadth-first transitive import closure over the index module graph. */
export function importClosure(index, imports) {
  const modules = isRecord(index?.modules) ? index.modules : {};
  const seen = new Set();
  const unknown = [];
  const queue = [...imports];
  while (queue.length) {
    const name = queue.shift();
    if (seen.has(name)) continue;
    if (!Object.hasOwn(modules, name)) { if (!unknown.includes(name)) unknown.push(name); continue; }
    seen.add(name);
    for (const child of modules[name]?.imports ?? []) queue.push(child);
  }
  return { modules: [...seen].sort(), unknown: unknown.sort() };
}

/**
 * Partition the index into visible declarations and exclusions by reason.
 * Malformed entries fail closed. Order of checks makes reasons exclusive.
 */
export function scopeDeclarations(index, rawContext) {
  const context = checkContext(rawContext);
  const closure = importClosure(index, context.imports);
  const imported = new Set(closure.modules);
  const heldOut = new Set(context.heldOutFamilies);
  const excluded = { malformed: 0, self: 0, solution: 0, heldOut: 0, future: 0, unimported: 0 };
  const visible = [];
  const names = new Map();
  for (const decl of Array.isArray(index?.declarations) ? index.declarations : []) {
    if (!wellFormed(decl)) { excluded.malformed++; continue; }
    names.set(decl.name, (names.get(decl.name) ?? 0) + 1);
  }
  for (const decl of Array.isArray(index?.declarations) ? index.declarations : []) {
    if (!wellFormed(decl) || names.get(decl.name) !== 1) { if (wellFormed(decl)) excluded.malformed++; continue; }
    if (decl.name === context.theorem) { excluded.self++; continue; }
    if (SOLUTION_ROLES.has(decl.role) || typeof decl.solutionFor === 'string') { excluded.solution++; continue; }
    if (typeof decl.family === 'string' && heldOut.has(decl.family)) { excluded.heldOut++; continue; }
    if (decl.module === context.module) {
      if (decl.order < context.order) visible.push(decl);
      else excluded.future++;
      continue;
    }
    if (imported.has(decl.module)) visible.push(decl);
    else excluded.unimported++;
  }
  visible.sort((a, b) => compareText(a.module, b.module) || a.order - b.order || compareText(a.name, b.name));
  return { visible, excluded, closure: closure.modules, unknownImports: closure.unknown, context };
}

/**
 * Independent re-check of returned premise names against the raw index, with
 * a separately written recursive closure. Returns violations; empty is good.
 */
export function verifyScope(premiseNames, index, rawContext) {
  const context = checkContext(rawContext);
  const graph = isRecord(index?.modules) ? index.modules : {};
  const reachable = new Set();
  const walk = name => {
    if (reachable.has(name) || !Object.hasOwn(graph, name)) return;
    reachable.add(name);
    (graph[name]?.imports ?? []).forEach(walk);
  };
  context.imports.forEach(walk);
  const violations = [];
  for (const name of premiseNames) {
    const matches = (index?.declarations ?? []).filter(d => isRecord(d) && d.name === name);
    if (matches.length !== 1 || !wellFormed(matches[0])) { violations.push({ name, reason: 'unknown_or_ambiguous' }); continue; }
    const decl = matches[0];
    if (decl.name === context.theorem) violations.push({ name, reason: 'self' });
    else if (SOLUTION_ROLES.has(decl.role) || typeof decl.solutionFor === 'string') violations.push({ name, reason: 'solution' });
    else if ((context.heldOutFamilies ?? []).includes(decl.family)) violations.push({ name, reason: 'held_out' });
    else if (decl.module === context.module ? !(decl.order < context.order) : !reachable.has(decl.module))
      violations.push({ name, reason: decl.module === context.module ? 'future_declaration' : 'not_imported' });
  }
  return violations;
}

export const tokenize = text => String(text).match(TOKEN) ?? [];

/** Replace variable tokens by positional placeholders in order of first use. */
export function normalizeTokens(tokens, variables) {
  const vars = new Set(variables);
  const slots = new Map();
  return tokens.map(token => {
    if (!vars.has(token)) return token;
    if (!slots.has(token)) slots.set(token, `?${slots.size}`);
    return slots.get(token);
  });
}

const goalVariables = goal => (goal?.hypotheses ?? []).map(h => String(h.name).split('._@.')[0]);

/** Baseline: exact conclusion match up to renaming of bound variables. */
export function deterministicMatch(goal, visible) {
  const target = normalizeTokens(tokenize(goal.target), goalVariables(goal));
  const cost = { comparisons: 0, tokenOps: 0 };
  const matches = [];
  for (const decl of visible) {
    cost.comparisons++;
    const candidate = normalizeTokens(tokenize(decl.type), decl.params ?? []);
    if (candidate.length !== target.length) { cost.tokenOps++; continue; }
    let equal = true;
    for (let i = 0; i < target.length; i++) {
      cost.tokenOps++;
      if (candidate[i] !== target[i]) { equal = false; break; }
    }
    if (equal) matches.push(decl.name);
  }
  return { premises: matches, cost };
}

/** Ranked lookup: Jaccard overlap of non-variable tokens, top k, ties by name. */
export function rankedLookup(goal, visible, { k = DEFAULT_RETRIEVAL_K } = {}) {
  if (!Number.isSafeInteger(k) || k < 1) throw new RetrievalError('invalid_k', 'k must be a positive integer');
  const constants = (tokens, vars) => new Set(normalizeTokens(tokens, vars).filter(t => !t.startsWith('?')));
  const target = constants(tokenize(goal.target), goalVariables(goal));
  const cost = { comparisons: 0, tokenOps: 0 };
  const scored = [];
  for (const decl of visible) {
    cost.comparisons++;
    const candidate = constants(tokenize(decl.type), decl.params ?? []);
    cost.tokenOps += target.size + candidate.size;
    let shared = 0;
    for (const token of candidate) if (target.has(token)) shared++;
    const union = target.size + candidate.size - shared;
    const score = union ? shared / union : 0;
    if (score > 0) scored.push({ name: decl.name, score });
  }
  scored.sort((a, b) => b.score - a.score || compareText(a.name, b.name));
  return { premises: scored.slice(0, k).map(s => s.name), scores: scored.slice(0, k), cost };
}

/** Tactic proposals for retrieved premises; names that fail the guard are dropped. */
export function premiseProposals(premises) {
  const proposals = [];
  for (const name of premises) {
    for (const tactic of [`simp [${name}]`, `rw [${name}]`]) {
      try { validateTactic(tactic); proposals.push({ tactic }); } catch { /* dropped by guard */ }
    }
  }
  return proposals;
}

/**
 * Build a retrieval function bound to one task scope for use inside a proposer.
 * Each call logs premise IDs and cost. Throws if a scope violation is ever
 * detected, so a leak cannot silently reach a proposer.
 */
export function createScopedRetriever(index, context, { k = DEFAULT_RETRIEVAL_K } = {}) {
  const scope = scopeDeclarations(index, context);
  const log = [];
  const retrieve = goal => {
    const exact = deterministicMatch(goal, scope.visible);
    const ranked = rankedLookup(goal, scope.visible, { k });
    const premises = [...new Set([...exact.premises, ...ranked.premises])];
    const violations = verifyScope(premises, index, context);
    if (violations.length) throw new RetrievalError('scope_violation', `Retrieval returned out-of-scope premises: ${violations.map(v => `${v.name}:${v.reason}`).join(', ')}`);
    const entry = { premiseIds: premises, exact: exact.premises, ranked: ranked.premises,
      cost: { comparisons: exact.cost.comparisons + ranked.cost.comparisons, tokenOps: exact.cost.tokenOps + ranked.cost.tokenOps } };
    log.push(entry);
    return entry;
  };
  return { retrieve, scope, log };
}

/**
 * Offline benchmark over tasks that carry a `retrieval` context and gold
 * premises. Gold premises are used only for scoring after retrieval.
 */
export function runRetrievalBenchmark({ index, tasks, k = DEFAULT_RETRIEVAL_K, clock = () => performance.now() }) {
  const rows = [];
  const totals = {
    deterministic: { tasks: 0, hits: 0, recallSum: 0, premises: 0, comparisons: 0, tokenOps: 0, wallMs: 0 },
    ranked: { tasks: 0, hits: 0, recallSum: 0, premises: 0, comparisons: 0, tokenOps: 0, wallMs: 0 },
  };
  let violations = 0;
  for (const task of tasks) {
    if (!task.retrieval) continue;
    // Scope always comes from the pinned problem record, never from fixture overrides.
    const context = { ...task.retrieval.context, theorem: task.problem.id, imports: [...(task.problem.imports ?? [])] };
    const scope = scopeDeclarations(index, context);
    const goal = task.retrieval.goal;
    const gold = new Set(task.retrieval.goldPremises ?? []);
    const row = { id: task.problem.id, visible: scope.visible.length, excluded: scope.excluded, unknownImports: scope.unknownImports };
    for (const [method, run] of [['deterministic', () => deterministicMatch(goal, scope.visible)], ['ranked', () => rankedLookup(goal, scope.visible, { k })]]) {
      const started = clock();
      const found = run();
      const wallMs = clock() - started;
      const checked = verifyScope(found.premises, index, context);
      violations += checked.length;
      const hits = found.premises.filter(name => gold.has(name)).length;
      row[method] = { premiseIds: found.premises, hit: hits > 0, recall: gold.size ? hits / gold.size : null,
        cost: found.cost, wallMs, scopeViolations: checked };
      const total = totals[method];
      total.tasks++;
      total.hits += hits > 0 ? 1 : 0;
      total.recallSum += gold.size ? hits / gold.size : 0;
      total.premises += found.premises.length;
      total.comparisons += found.cost.comparisons;
      total.tokenOps += found.cost.tokenOps;
      total.wallMs += wallMs;
    }
    rows.push(row);
  }
  const summary = method => {
    const t = totals[method];
    return { tasks: t.tasks, hitRate: t.tasks ? t.hits / t.tasks : null, meanRecall: t.tasks ? t.recallSum / t.tasks : null,
      premisesReturned: t.premises, comparisons: t.comparisons, tokenOps: t.tokenOps, wallMs: t.wallMs };
  };
  const deterministic = summary('deterministic');
  const ranked = summary('ranked');
  return {
    schema: RETRIEVAL_SCHEMA, k, status: violations ? 'INVALID' : 'OK', scopeViolations: violations,
    deterministic, ranked,
    additionalCost: { comparisons: ranked.comparisons - deterministic.comparisons, tokenOps: ranked.tokenOps - deterministic.tokenOps },
    rows,
  };
}
