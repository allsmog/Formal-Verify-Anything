// Pure parts of the live Lean proof search experiment (FVA-043/044/045/061).
//
// Nothing here starts a process. Fixtures, source rendering, the tactic guard,
// Lean output parsing, the fixed admission rule, lint repair planning,
// dependency-scoped lemma lookup and the partitioned reuse cache are all
// deterministic functions of their inputs so they can be tested offline.
// live-lean.mjs supplies the process runner and the orchestration.
import { createHash } from 'node:crypto';

export const LIVE_SCHEMA = 'fva.lean-live/1';
export const ADMISSION_POLICY = 'fva-lean-live-admission-v2';
export const LINT_REPAIR_POLICY = 'fva-lean-live-lint-repair-v1';
export const ALLOWED_AXIOMS = Object.freeze(['propext', 'Classical.choice', 'Quot.sound']);
export const FINAL_FRESH_CHECKS = 2;
export const MAX_LINT_REPAIRS = 1;

export const sha256 = text => createHash('sha256').update(text).digest('hex');

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  return `{${Object.keys(value).filter(key => value[key] !== undefined).sort()
    .map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}
export const digest = value => sha256(canonicalJson(value));

const freezeJob = job => Object.freeze({ ...job, proposals: Object.freeze([...(job.proposals ?? [])]) });

/**
 * Fixed safe arithmetic theorems over core Lean (no imports). Proposal lists
 * are the "current proposal order": plausible candidates as a proposer would
 * emit them, including ones expected to fail or to trip a lint. Expected
 * outcomes are not encoded anywhere; only Lean decides.
 */
export const THEOREMS = Object.freeze([
  { id: 'add_comm', name: 'fva_live_add_comm', signature: '(a b : Nat) : a + b = b + a',
    proposals: ['simp [Nat.add_comm, Nat.mul_comm]', 'decide', 'exact Nat.add_comm a b', 'omega'] },
  { id: 'const_sum', name: 'fva_live_const_sum', signature: ': 2 + 3 = 5',
    proposals: ['exact Nat.le_refl 5', 'simp [Nat.mul_comm]', 'rfl'] },
  { id: 'succ_le', name: 'fva_live_succ_le', signature: '(x y : Nat) (h : x < y) : x + 1 ≤ y',
    proposals: ['simp', 'exact Nat.succ_le_of_lt h', 'omega'] },
  { id: 'double_mod', name: 'fva_live_double_mod', signature: '(n : Nat) : (2 * n) % 2 = 0',
    proposals: ['decide', 'rfl', 'simp', 'omega'] },
  { id: 'distrib', name: 'fva_live_distrib', signature: '(x y : Nat) : (x + 2) * y = x * y + 2 * y',
    proposals: ['decide', 'simp', 'rw [Nat.add_mul]', 'omega'] },
  { id: 'const_sub', name: 'fva_live_const_sub', signature: ': 10 - 3 = 7',
    proposals: ['simp only [Nat.sub_self]', 'decide', 'rfl'] },
  { id: 'le_trans', name: 'fva_live_le_trans', signature: '(a b c : Nat) (h1 : a ≤ b) (h2 : b ≤ c) : a ≤ c + 1',
    proposals: ['exact Nat.le_trans h1 h2', 'simp', 'omega'] },
].map(freezeJob));

/** The short deterministic prefix tried before the current order in the prefix arm. */
export const DETERMINISTIC_PREFIX = Object.freeze(['omega', 'decide', 'rfl']);

/** Tactics used by every retrieval-phase arm after any lemma proposals. */
export const FALLBACK_TACTICS = Object.freeze(['omega', 'simp', 'decide']);

/**
 * An ordered theory: lemmas and targets in declaration order. A target may see
 * only lemmas declared before it. The last lemma would close the last target
 * but is declared after it, so it must never be proposed or rendered for it.
 */
export const THEORY = Object.freeze([
  { kind: 'lemma', name: 'fva_live_lib_add_mul', signature: '(a b c : Nat) : (a + b) * c = a * c + b * c', proof: ' := Nat.add_mul a b c' },
  { kind: 'lemma', name: 'fva_live_lib_mul_add', signature: '(a b c : Nat) : a * (b + c) = a * b + a * c', proof: ' := Nat.mul_add a b c' },
  { kind: 'lemma', name: 'fva_live_lib_two_mul', signature: '(a : Nat) : 2 * a = a + a', proof: ' := by omega' },
  { kind: 'target', id: 'ret_distrib', name: 'fva_live_ret_distrib', signature: '(x y : Nat) : (x + 2) * y = x * y + 2 * y' },
  { kind: 'target', id: 'ret_mul_add', name: 'fva_live_ret_mul_add', signature: '(x : Nat) : 3 * (x + 1) = 3 * x + 3 * 1' },
  { kind: 'target', id: 'ret_right_comm', name: 'fva_live_ret_right_comm', signature: '(a b c : Nat) : a * b * c = a * c * b' },
  { kind: 'lemma', name: 'fva_live_lib_mul_right_comm', signature: '(a b c : Nat) : a * b * c = a * c * b', proof: ' := Nat.mul_right_comm a b c' },
].map(entry => Object.freeze({ ...entry })));

// ---------------------------------------------------------------- tactic guard

const FORBIDDEN_WORDS = /\b(?:sorry|admit|native_decide|native|trace|set_option|axiom|unsafe|implemented_by|extern|macro|macro_rules|syntax|elab|elab_rules|import|theorem|lemma|def|abbrev|instance|attribute|open|namespace|section|end|variable|opaque|run_tac|run_cmd|run_elab|initialize|example|structure|inductive|class|mutual|noncomputable|partial|private|protected)\b/u;
const FORBIDDEN_TEXT = /#|@\[|`|--|\/-|-\/|[\u0000-\u0008\u000b-\u001f\u007f]/u;
export const MAX_TACTIC_CHARS = 2000;
export const MAX_TACTIC_LINES = 40;

/** Accept only a plain tactic body that cannot add declarations, options, comments or placeholders. */
export function guardTactic(tactic) {
  if (typeof tactic !== 'string' || !tactic.trim()) return { ok: false, reason: 'empty' };
  if (tactic.length > MAX_TACTIC_CHARS || tactic.split('\n').length > MAX_TACTIC_LINES) return { ok: false, reason: 'too_large' };
  const word = FORBIDDEN_WORDS.exec(tactic);
  if (word) return { ok: false, reason: 'forbidden_word', token: word[0] };
  const text = FORBIDDEN_TEXT.exec(tactic);
  if (text) return { ok: false, reason: 'forbidden_text', token: text[0] };
  return { ok: true, reason: null };
}

// ------------------------------------------------------------ source rendering

export const statementLine = job => `theorem ${job.name} ${job.signature} := by`;

/** Render one standalone file. The statement line and audit footer are fixed by the job. */
export function buildSource({ job, tactic, prelude = [] }) {
  const lemmas = prelude.map(lemma => `theorem ${lemma.name} ${lemma.signature}${lemma.proof}\n`).join('\n');
  const body = tactic.split('\n').map(line => `  ${line}`).join('\n');
  return `-- ${LIVE_SCHEMA} job ${job.id ?? job.name}\n${lemmas ? `${lemmas}\n` : ''}${statementLine(job)}\n${body}\n\n#print axioms ${job.name}\n`;
}

/** Render a file that checks every lemma of a prelude and reports their axioms. */
export function buildPreludeSource(lemmas) {
  const decls = lemmas.map(lemma => `theorem ${lemma.name} ${lemma.signature}${lemma.proof}\n`).join('\n');
  return `-- ${LIVE_SCHEMA} prelude\n${decls}\n${lemmas.map(lemma => `#print axioms ${lemma.name}`).join('\n')}\n`;
}

/** The exact statement line found in a rendered source, or null. */
export function statementIn(source, job) {
  return source.split('\n').find(line => line.startsWith(`theorem ${job.name} `)) ?? null;
}

// -------------------------------------------------------------- output parsing

const SEVERITY = { error: 'error', warning: 'warning', info: 'information', information: 'information' };
const TEXT_DIAGNOSTIC = /^(?:.*?):(\d+):(\d+): (error|warning|info|information)(?:\([^)]*\))?: ?(.*)$/u;
const BARE_DIAGNOSTIC = /^(error|warning): (.*)$/u;

function fromJson(json) {
  return {
    severity: SEVERITY[json.severity] ?? String(json.severity),
    line: json.pos?.line ?? null, column: json.pos?.column ?? null,
    endLine: json.endPos?.line ?? null, endColumn: json.endPos?.column ?? null,
    message: String(json.data ?? json.message ?? '').replace(/\s+$/u, ''),
  };
}

/** Parse `lean --json` output, falling back to the plain `file:line:col: severity: msg` form. */
export function parseLeanOutput(stdout = '', stderr = '') {
  const diagnostics = [];
  let current = null;
  for (const line of `${stdout}\n${stderr}`.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.startsWith('{')) {
      try {
        const json = JSON.parse(trimmed);
        if (json && typeof json === 'object' && 'severity' in json) {
          diagnostics.push(fromJson(json));
          current = null;
          continue;
        }
      } catch { /* not a JSON message; treat as text */ }
    }
    const positioned = TEXT_DIAGNOSTIC.exec(line);
    const bare = positioned ? null : BARE_DIAGNOSTIC.exec(line);
    if (positioned) {
      current = { severity: SEVERITY[positioned[3]], line: Number(positioned[1]), column: Number(positioned[2]),
        endLine: null, endColumn: null, message: positioned[4] };
      diagnostics.push(current);
    } else if (bare) {
      current = { severity: bare[1], line: null, column: null, endLine: null, endColumn: null, message: bare[2] };
      diagnostics.push(current);
    } else if (current && line.length) {
      current.message += `\n${line}`;
    }
  }
  for (const d of diagnostics) d.message = d.message.replace(/\s+$/u, '');
  return diagnostics;
}

/**
 * Axioms reported by `#print axioms name`, or null without exactly one report.
 * The rendered footer prints one. Any second match was printed by something else.
 */
export function reportedAxioms(diagnostics, name) {
  const quoted = `'${name}'`;
  const reports = [];
  for (const d of diagnostics) {
    if (d.severity !== 'information') continue;
    const text = d.message.replace(/\s+/gu, ' ').trim();
    if (text === `${quoted} does not depend on any axioms`) reports.push([]);
    const prefix = `${quoted} depends on axioms: [`;
    if (text.startsWith(prefix) && text.endsWith(']'))
      reports.push(text.slice(prefix.length, -1).split(',').map(item => item.trim()).filter(Boolean));
  }
  return reports.length === 1 ? reports[0] : null;
}

// ------------------------------------------------------------------- admission

/**
 * The single fixed admission rule shared by every arm and phase: a completed
 * process, zero errors, zero warnings, exit status 0, an axiom report for the
 * target and only standard axioms. Search order never changes this rule.
 */
export function assessCheck({ name, exitCode, timedOut, spawnError, diagnostics }) {
  const reject = (reason, extra = {}) => ({ policy: ADMISSION_POLICY, admitted: false, reason, ...extra });
  if (spawnError) return reject('spawn_error');
  if (timedOut) return reject('timeout');
  if (diagnostics.some(d => d.severity === 'error')) return reject('error');
  if (exitCode !== 0) return reject('nonzero_exit');
  const warnings = diagnostics.filter(d => d.severity === 'warning');
  if (warnings.length) return reject('warning', { warnings: warnings.length });
  const axioms = reportedAxioms(diagnostics, name);
  if (axioms === null) return reject('axiom_report_missing');
  const disallowed = axioms.filter(axiom => !ALLOWED_AXIOMS.includes(axiom));
  if (disallowed.length) return reject('disallowed_axiom', { axioms, disallowed });
  return { policy: ADMISSION_POLICY, admitted: true, reason: null, axioms };
}

// ----------------------------------------------------------------- lint repair

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_'.!?]*$/u;
const IDENTIFIERS = /[A-Za-z_][A-Za-z0-9_'.!?]*/gu;
const SIMP_LIST = /\b(simp_all|simp|dsimp)(\s+only)?(\s*)\[([^\]\n]*)\]/gu;

/**
 * Recognize the core unused simp argument lint. The shape is anchored on the
 * header line and the linter option name. An unconfirmed shape only means the
 * repair is not attempted.
 */
export function recognizeLint(diagnostic) {
  if (diagnostic?.severity !== 'warning') return null;
  const lines = diagnostic.message.split('\n');
  if (!/^This simp argument is unused:?\s*$/u.test(lines[0])) return null;
  if (!/linter\.unusedSimpArgs/u.test(diagnostic.message)) return null;
  const argument = lines.slice(1).map(line => line.trim()).find(Boolean);
  if (!argument || !IDENTIFIER.test(argument)) return null;
  return { id: 'unused_simp_argument', argument };
}

function tokenCounts(text) {
  const counts = new Map();
  for (const [token] of text.matchAll(IDENTIFIERS)) counts.set(token, (counts.get(token) ?? 0) + 1);
  return counts;
}

function introducedToken(before, after) {
  const prior = tokenCounts(before);
  for (const [token, n] of tokenCounts(after)) if ((prior.get(token) ?? 0) < n) return token;
  return null;
}

function removeSimpArgument(tactic, argument) {
  const hits = [];
  for (const match of tactic.matchAll(SIMP_LIST)) {
    const items = match[4].split(',').map(item => item.trim());
    items.forEach((item, index) => { if (item === argument) hits.push({ match, items, index }); });
  }
  if (hits.length !== 1) return { error: hits.length ? 'ambiguous_argument' : 'argument_not_found' };
  const { match, items, index } = hits[0];
  if (items.some(item => !item)) return { error: 'malformed_simp_list' };
  const kept = items.filter((_, i) => i !== index);
  const replacement = kept.length ? `${match[1]}${match[2] ?? ''}${match[3]}[${kept.join(', ')}]` : `${match[1]}${match[2] ?? ''}`;
  return { tactic: `${tactic.slice(0, match.index)}${replacement}${tactic.slice(match.index + match[0].length)}` };
}

/**
 * Plan a deletion-only repair of a proof body rejected solely for recognized
 * lint. The theorem statement, prelude and audit footer are never edited; the
 * caller renders the repaired body with the same job and re-runs the fixed
 * admission rule.
 */
export function planLintRepair({ job, tactic, diagnostics, prelude = [], priorRepairs = 0 }) {
  const result = (status, reason, extra = {}) => ({ policy: LINT_REPAIR_POLICY, status, reason, ...extra });
  if (priorRepairs >= MAX_LINT_REPAIRS) return result('NOT_ATTEMPTED', 'repair_limit');
  if (diagnostics.some(d => d.severity === 'error')) return result('NOT_ATTEMPTED', 'errors_present');
  const warnings = diagnostics.filter(d => d.severity === 'warning');
  if (!warnings.length) return result('NOT_ATTEMPTED', 'no_warnings');
  const lints = warnings.map(recognizeLint);
  if (lints.some(lint => lint === null))
    return result('NOT_ATTEMPTED', 'unrecognized_warning', { unrecognized: warnings.filter((_, i) => lints[i] === null).map(d => d.message.split('\n')[0]) });
  let repaired = tactic;
  const edits = [];
  for (const lint of lints) {
    const step = removeSimpArgument(repaired, lint.argument);
    if (step.error) return result('REFUSED', step.error, { argument: lint.argument });
    repaired = step.tactic;
    edits.push({ lint: lint.id, kind: 'remove_simp_argument', removed: lint.argument });
  }
  if (repaired === tactic) return result('REFUSED', 'repair_is_noop');
  const introduced = introducedToken(tactic, repaired);
  if (introduced !== null) return result('REFUSED', 'repair_changes_meaning', { introduced });
  const guard = guardTactic(repaired);
  if (!guard.ok) return result('REFUSED', 'repaired_guard_rejected', { guard: guard.reason });
  const before = buildSource({ job, tactic, prelude });
  const after = buildSource({ job, tactic: repaired, prelude });
  if (statementIn(before, job) !== statementIn(after, job) || statementIn(after, job) !== statementLine(job))
    return result('REFUSED', 'statement_changed');
  return result('PLANNED', null, { tactic: repaired, edits, statementSha256: sha256(statementLine(job)),
    supersedes: sha256(before), sourceSha256: sha256(after) });
}

// ------------------------------------------------------------- arm proposals

/** Prefix arm: the deterministic prefix, then the current order with duplicates removed. */
export function prefixOrder(proposals, prefix = DETERMINISTIC_PREFIX) {
  const seen = new Set();
  const ordered = [];
  for (const [origin, list] of [['prefix', prefix], ['baseline', proposals]])
    for (const tactic of list) if (!seen.has(tactic)) { seen.add(tactic); ordered.push({ tactic, origin }); }
  return ordered;
}

export const baselineOrder = proposals => proposals.map(tactic => ({ tactic, origin: 'baseline' }));

// ------------------------------------------------------------------- retrieval

const TOKEN = /[A-Za-z_][A-Za-z0-9_'.]*|\d+|[^\sA-Za-z0-9_]/gu;

/** Split a signature into binder names and the goal text. */
export function parseSignature(signature) {
  let rest = signature.trim();
  const binders = [];
  for (;;) {
    const match = /^\(([^():]+):([^()]*)\)\s*/u.exec(rest);
    if (!match) break;
    binders.push(...match[1].trim().split(/\s+/u));
    rest = rest.slice(match[0].length);
  }
  if (!rest.startsWith(':')) throw new Error(`Unparseable signature: ${signature}`);
  return { binders, goal: rest.slice(1).trim() };
}

/** Goal tokens with bound variables and numerals abstracted to `_`. */
export function goalShape(signature) {
  const { binders, goal } = parseSignature(signature);
  const bound = new Set(binders);
  return [...goal.matchAll(TOKEN)].map(([token]) => (bound.has(token) || /^\d+$/u.test(token) ? '_' : token));
}

/** Lemmas declared strictly before `targetName` in the ordered theory. */
export function visibleLemmas(theory, targetName) {
  const index = theory.findIndex(entry => entry.name === targetName);
  if (index < 0) throw new Error(`Unknown target ${targetName}`);
  return theory.slice(0, index).filter(entry => entry.kind === 'lemma');
}

/** Deterministic matching: visible lemmas whose abstracted goal shape is identical. */
export function deterministicMatch(target, visible) {
  const shape = goalShape(target.signature).join(' ');
  return visible.filter(lemma => goalShape(lemma.signature).join(' ') === shape).map(lemma => lemma.name);
}

function bigrams(tokens) {
  const set = new Set();
  for (let i = 0; i + 1 < tokens.length; i++) set.add(`${tokens[i]} ${tokens[i + 1]}`);
  return set;
}

/** Ranked retrieval: top `k` visible lemmas by shape bigram overlap, ties in declaration order. */
export function retrieveLemmas(target, visible, k = 2) {
  const goal = bigrams(goalShape(target.signature));
  return visible
    .map((lemma, order) => {
      const other = bigrams(goalShape(lemma.signature));
      const shared = [...goal].filter(item => other.has(item)).length;
      const union = new Set([...goal, ...other]).size;
      return { name: lemma.name, score: union ? shared / union : 0, order };
    })
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .slice(0, k);
}

export const lemmaProposals = (names, origin) =>
  names.flatMap(name => [{ tactic: `apply ${name}`, origin, premise: name }, { tactic: `rw [${name}]`, origin, premise: name }]);

// ----------------------------------------------------------------------- reuse

/**
 * Exploratory result cache for one project. Entries are partitioned by job,
 * toolchain, import digest and options. A lookup that names another project is
 * refused, so no state crosses projects. Results served from here are a
 * performance hint only and are never used for admission.
 */
export class ReuseCache {
  constructor(projectIdentity) {
    if (typeof projectIdentity !== 'string' || !projectIdentity) throw new TypeError('A project identity is required');
    this.projectIdentity = projectIdentity;
    this.entries = new Map();
    this.log = [];
  }

  key({ jobId, toolchain, importDigest, options, sourceSha256 }) {
    return digest({ project: this.projectIdentity, jobId, toolchain, importDigest, options: options ?? {}, sourceSha256 });
  }

  #assertProject(projectIdentity) {
    if (projectIdentity !== this.projectIdentity) {
      this.log.push({ event: 'refused_cross_project', at: this.log.length });
      throw new Error('cross_project_state_refused');
    }
  }

  peek(partition) {
    this.#assertProject(partition.projectIdentity);
    return this.entries.has(this.key(partition));
  }

  async lookup(partition, compute, clock = () => performance.now()) {
    this.#assertProject(partition.projectIdentity);
    const key = this.key(partition);
    const started = clock();
    if (this.entries.has(key)) {
      const value = this.entries.get(key);
      this.log.push({ event: 'warm', jobId: partition.jobId, importDigest: partition.importDigest, key, ms: clock() - started });
      return { ...value, reused: true };
    }
    const value = await compute();
    const ms = clock() - started;
    if (value?.completed) this.entries.set(key, value);
    this.log.push({ event: 'cold', jobId: partition.jobId, importDigest: partition.importDigest, key, ms, stored: Boolean(value?.completed) });
    return { ...value, reused: false };
  }
}
