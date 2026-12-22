// One tightly scoped proof-body repair for recognized lint (FVA-044).
//
// A final candidate rejected only for recognized lint warnings may be retried
// once, after a deletion-only edit located by the diagnostic span. The
// theorem, imports, opens, heartbeat budget, audit scaffold, local model
// bytes, pinned environment and warning policy stay fixed and are revalidated.
// The repaired proof is admitted only by the unchanged provider: two fresh
// checks through assessBoundFinal. A wrong pattern here can waste the two charged
// calls but cannot admit anything that final admission would reject. The
// repaired proof is a new package with a new identity that records the one
// it supersedes.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { FINAL_VALIDATION_POLICY, warningDisposition } from '../compiler.mjs';
import { sourcePrefix, standaloneView, validateProblem } from '../guard.mjs';
import {
  ALLOWED_AXIOMS, REQUIRED_FRESH_CHECKS, checkLeanFinal, prepareLeanFinal, readLocalModels, readPinnedEnvironment, sha256Hex,
} from '../providers/lean.mjs';
import { canonicalDigest } from '../support.mjs';

export const LINT_REPAIR_POLICY = 'fva-lint-repair-v1';
export const LINT_REPAIR_CALLS = REQUIRED_FRESH_CHECKS;
export const MAX_LINT_REPAIRS = 1;
export const PROOF_PACKAGE_SCHEMA = 'fva.lean-proof-package/1';

/**
 * Recognized lint diagnostics and their deletion-only repairs. Message shapes
 * are anchored on the header and the closing linter note. Confirm them against
 * native output from the pinned toolchain before interpreting real-Lean runs;
 * an unconfirmed shape only means the retry is not attempted.
 */
export const RECOGNIZED_LINTS = Object.freeze([
  Object.freeze({ id: 'unused_simp_argument', repair: 'remove_simp_argument',
    pattern: /^This simp argument is unused:\n {2}([^\s,\]\[]+)\n[\s\S]*\nNote: This linter can be disabled with `set_option linter\.unusedSimpArgs false`$/u }),
  Object.freeze({ id: 'unused_tactic', repair: 'delete_tactic_line',
    pattern: /^'([^'\n]+)' tactic does nothing\n\nNote: This linter can be disabled with `set_option linter\.unusedTactic false`$/u }),
  Object.freeze({ id: 'unreachable_tactic', repair: 'delete_tactic_line',
    pattern: /^this tactic is never executed\n\nNote: This linter can be disabled with `set_option linter\.unreachableTactic false`$/u }),
]);

const SIMP_FAMILY = /^(?:simp|simp_all|simp only|simp_all only|dsimp|dsimp only|simp_arith|norm_num|field_simp)\b/u;
const BLOCK_OPENER = /(?:^·$|:= by$|\bby$)/u;
const IDENTIFIER = /[A-Za-z_][A-Za-z0-9_'.]*/gu;

/** Classify one warning: permitted by the existing policy, recognized lint, or neither. */
export function recognizeLint(diagnostic) {
  if (diagnostic?.severity !== 'warning') return null;
  if (warningDisposition(diagnostic) === 'benign_unused_variable') return { id: 'permitted_unused_variable', repair: null };
  for (const lint of RECOGNIZED_LINTS) {
    const match = lint.pattern.exec(diagnostic.message);
    if (match) return { id: lint.id, repair: lint.repair, quoted: match[1] ?? null };
  }
  return null;
}

const outcome = (status, reason, extra = {}) => ({ policy: LINT_REPAIR_POLICY, status, reason, chargedCompilerCalls: 0, ...extra });

function tokenCounts(text) {
  const counts = new Map();
  for (const [token] of text.matchAll(IDENTIFIER)) counts.set(token, (counts.get(token) ?? 0) + 1);
  return counts;
}

/** Every identifier occurrence in `after` must already occur at least as often in `before`. */
function deletionOnly(before, after) {
  const prior = tokenCounts(before);
  for (const [token, n] of tokenCounts(after)) if ((prior.get(token) ?? 0) < n) return token;
  return null;
}

function splitArguments(inner) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth--;
    else if (ch === ',' && depth === 0) { parts.push({ start, end: i }); start = i + 1; }
  }
  parts.push({ start, end: inner.length });
  return parts;
}

/** Remove the argument at `[from, to)` (code unit offsets) from its simp list. */
function removeSimpArgument(line, from, to, quoted) {
  const content = line.trimStart();
  if (!SIMP_FAMILY.test(content)) return { error: 'not_a_simp_argument' };
  const open = line.lastIndexOf('[', from);
  const close = line.indexOf(']', to);
  if (open < 0 || close < 0 || line.indexOf(']', open) < from) return { error: 'not_a_simp_argument' };
  const inner = line.slice(open + 1, close);
  const parts = splitArguments(inner);
  const offset = from - (open + 1);
  const index = parts.findIndex(part => part.start <= offset && offset < part.end);
  if (index < 0 || inner.slice(parts[index].start, parts[index].end).trim() !== quoted) return { error: 'span_text_mismatch' };
  const kept = parts.filter((_, i) => i !== index).map(part => inner.slice(part.start, part.end).trim());
  if (kept.some(text => !text)) return { error: 'malformed_simp_list' };
  if (!kept.length) return { line: `${line.slice(0, open).replace(/\s+$/u, '')}${line.slice(close + 1)}` };
  return { line: `${line.slice(0, open + 1)}${kept.join(', ')}${line.slice(close)}` };
}

const codeUnitOffset = (text, column) => Array.from(text).slice(0, column).join('').length;

/**
 * Pure planning step: locate each recognized diagnostic in the proof body and
 * produce the repaired source, or a refusal. No compiler is involved.
 */
export function planLintRepair({ problem, source, heartbeats, diagnostics, allowedModels = [] }) {
  const original = prepareLeanFinal({ problem, source, heartbeats, allowedModels });
  if (!original.ok) return outcome('REFUSED', 'original_guard_rejected', { message: original.refusal.message });
  const list = Array.isArray(diagnostics) ? diagnostics : [];
  if (list.some(d => d?.severity === 'error')) return outcome('NOT_ATTEMPTED', 'errors_present');
  const warnings = list.filter(d => d?.severity === 'warning');
  const classified = warnings.map(d => ({ diagnostic: d, lint: recognizeLint(d) }));
  const unrecognized = classified.filter(item => item.lint === null);
  if (unrecognized.length) return outcome('NOT_ATTEMPTED', 'unrecognized_warning', { unrecognized: unrecognized.map(item => item.diagnostic.message.split('\n')[0]) });
  const repairs = classified.filter(item => item.lint.repair !== null);
  if (!repairs.length) return outcome('NOT_ATTEMPTED', 'no_recognized_lint');

  const frozen = validateProblem(problem, { allowedModels });
  const prefix = sourcePrefix(frozen, heartbeats);
  const suffix = `\n\n#fva_audit ${frozen.id}\n`;
  const bodyLines = source.slice(prefix.length, source.length - suffix.length).split('\n');
  const firstBodyLine = prefix.split('\n').length; // 1-based Lean line of bodyLines[0]
  const byLine = new Map();
  for (const { diagnostic, lint } of repairs) {
    const start = diagnostic.start;
    const end = diagnostic.end;
    if (!start || !end || !Number.isSafeInteger(start.line) || !Number.isSafeInteger(start.column) ||
        !Number.isSafeInteger(end.line) || !Number.isSafeInteger(end.column) || start.line !== end.line || end.column <= start.column)
      return outcome('REFUSED', 'span_unavailable', { lint: lint.id });
    const index = start.line - firstBodyLine;
    if (index < 0 || index >= bodyLines.length) return outcome('REFUSED', 'span_outside_proof', { lint: lint.id, line: start.line });
    const entry = byLine.get(index) ?? [];
    entry.push({ lint, start, end });
    byLine.set(index, entry);
  }

  const edits = [];
  const next = [...bodyLines];
  const deleted = new Set();
  for (const [index, entries] of [...byLine.entries()].sort((a, b) => a[0] - b[0])) {
    const line = bodyLines[index];
    if (entries.some(e => e.lint.repair === 'delete_tactic_line')) {
      if (entries.length !== 1) return outcome('REFUSED', 'overlapping_repairs', { line: entries[0].start.line });
      const { lint, start, end } = entries[0];
      const from = codeUnitOffset(line, start.column);
      const to = codeUnitOffset(line, end.column);
      const span = line.slice(from, to);
      if (span.trim() !== line.trim() || (lint.quoted !== null && span.trim() !== lint.quoted))
        return outcome('REFUSED', 'span_text_mismatch', { lint: lint.id, line: start.line });
      const content = line.trim();
      if (BLOCK_OPENER.test(content) || content.startsWith('have ')) return outcome('REFUSED', 'repair_changes_structure', { line: start.line });
      const indent = line.length - line.trimStart().length;
      const previous = index > 0 ? bodyLines[index - 1] : null;
      const following = index + 1 < bodyLines.length ? bodyLines[index + 1] : null;
      const followingIndent = following === null ? -1 : following.length - following.trimStart().length;
      if (previous !== null && BLOCK_OPENER.test(previous.trim()) && followingIndent < indent)
        return outcome('REFUSED', 'repair_empties_block', { line: start.line });
      deleted.add(index);
      edits.push({ line: start.line, lint: lint.id, kind: 'delete_tactic_line', removed: content });
      continue;
    }
    let text = line;
    for (const { lint, start, end } of [...entries].sort((a, b) => b.start.column - a.start.column)) {
      const from = codeUnitOffset(text, start.column);
      const to = codeUnitOffset(text, end.column);
      if (text.slice(from, to) !== lint.quoted) return outcome('REFUSED', 'span_text_mismatch', { lint: lint.id, line: start.line });
      const removed = removeSimpArgument(text, from, to, lint.quoted);
      if (removed.error) return outcome('REFUSED', removed.error, { lint: lint.id, line: start.line });
      text = removed.line;
      edits.push({ line: start.line, lint: lint.id, kind: 'remove_simp_argument', removed: lint.quoted });
    }
    next[index] = text;
  }
  const repairedLines = next.filter((_, index) => !deleted.has(index));
  if (!repairedLines.some(line => line.trim())) return outcome('REFUSED', 'repair_empties_proof');
  const repairedBody = repairedLines.join('\n');
  const repaired = `${prefix}${repairedBody}${suffix}`;
  if (repaired === source) return outcome('REFUSED', 'repair_is_noop');
  const originalBody = bodyLines.join('\n');
  const introduced = deletionOnly(originalBody, repairedBody);
  if (introduced !== null || /\b(?:set_option|linter)\b/u.test(repairedBody))
    return outcome('REFUSED', 'repair_changes_meaning', { introduced });
  if (!repaired.startsWith(prefix) || !repaired.endsWith(suffix)) return outcome('REFUSED', 'repair_changes_meaning');
  const plan = prepareLeanFinal({ problem, source: repaired, heartbeats, allowedModels });
  if (!plan.ok) return outcome('REFUSED', 'repaired_guard_rejected', { message: plan.refusal.message });
  for (const key of ['theorem', 'statement', 'statementSha256', 'heartbeats', 'validationPolicy'])
    if (plan.plan[key] !== original.plan[key]) return outcome('REFUSED', 'repair_changes_meaning', { field: key });
  if (JSON.stringify(plan.plan.imports) !== JSON.stringify(original.plan.imports) ||
      JSON.stringify(plan.plan.opens) !== JSON.stringify(original.plan.opens))
    return outcome('REFUSED', 'repair_changes_meaning', { field: 'imports' });
  return { policy: LINT_REPAIR_POLICY, status: 'PLANNED', reason: null, chargedCompilerCalls: 0, edits,
    recognized: [...new Set(repairs.map(item => item.lint.id))], originalPlan: original.plan, plan: plan.plan, source: repaired };
}

/** Everything a proof depends on besides its own body, digested from trusted local inputs. */
export async function dependencyIdentity(plan, projectRoot) {
  const environment = await readPinnedEnvironment(projectRoot);
  const models = await readLocalModels(projectRoot, plan.imports);
  const value = { statementSha256: plan.statementSha256, imports: [...plan.imports], opens: [...plan.opens],
    heartbeats: plan.heartbeats, validationPolicy: plan.validationPolicy, allowedAxioms: [...ALLOWED_AXIOMS], environment, models };
  return { digest: canonicalDigest(value), value };
}

export const packageIdentity = (dependencyDigest, sourceSha256) =>
  canonicalDigest({ schema: PROOF_PACKAGE_SCHEMA, dependencyDigest, sourceSha256 });

/**
 * Plan and, if admissible, check one repair. `remainingCalls` is the caller's
 * unspent compiler allowance; a repair needs two. `priorRepairs` counts
 * repairs already applied to this candidate lineage; only one is permitted.
 */
export async function attemptLintRepair({
  problem, source, heartbeats, diagnostics, rejectionReason, remainingCalls, projectRoot,
  allowedModels = [], compile, replay, lake, timeoutMs, scratchParent, priorRepairs = 0,
}) {
  if (!Number.isSafeInteger(priorRepairs) || priorRepairs >= MAX_LINT_REPAIRS) return outcome('NOT_ATTEMPTED', 'repair_limit');
  if (rejectionReason !== 'rejected_warning') return outcome('NOT_ATTEMPTED', 'not_lint_rejection', { rejectionReason: rejectionReason ?? null });
  const planned = planLintRepair({ problem, source, heartbeats, diagnostics, allowedModels });
  if (planned.status !== 'PLANNED') return planned;
  if (!Number.isSafeInteger(remainingCalls) || remainingCalls < LINT_REPAIR_CALLS)
    return outcome('NOT_ATTEMPTED', 'compiler_budget', { remainingCalls: remainingCalls ?? null });
  if (typeof projectRoot !== 'string' || !path.isAbsolute(projectRoot)) throw new TypeError('An absolute project root is required');

  const before = await dependencyIdentity(planned.originalPlan, projectRoot);
  const originalPackage = packageIdentity(before.digest, planned.originalPlan.sourceSha256);
  const result = await checkLeanFinal(planned.plan, planned.source, { projectRoot, compile, replay, lake, timeoutMs, scratchParent });
  const after = await dependencyIdentity(planned.plan, projectRoot);
  const base = {
    policy: LINT_REPAIR_POLICY, chargedCompilerCalls: result.checks.length, edits: planned.edits, recognized: planned.recognized,
    validationPolicy: FINAL_VALIDATION_POLICY, statementSha256: planned.plan.statementSha256,
    dependencyDigest: before.digest, original: { sourceSha256: planned.originalPlan.sourceSha256, packageId: originalPackage },
    repaired: { sourceSha256: planned.plan.sourceSha256, packageId: packageIdentity(after.digest, planned.plan.sourceSha256) },
    checks: result.checks,
  };
  if (after.digest !== before.digest) return { ...base, status: 'REJECTED', reason: 'dependencies_changed' };
  if (result.disposition !== 'ADMITTED') return { ...base, status: result.disposition, reason: result.reason };
  return { ...base, status: 'ADMITTED', reason: null, supersedes: originalPackage, source: planned.source };
}

/**
 * Adapter for an engine result: take the first final candidate rejected for
 * warnings, read the exact source the engine compiled for it, confirm its
 * digest and diagnostics, then attempt one repair.
 */
export async function lintRepairFromEngineResult(result, { problem, heartbeats, projectRoot, remainingCalls, ...options }) {
  const candidate = (result?.finalCandidates ?? []).find(c => c.status === 'REJECTED' && c.reason === 'rejected_warning');
  if (!candidate) return outcome('NOT_ATTEMPTED', 'no_lint_rejected_candidate');
  const attempt = (result.attempts ?? []).find(a => a.evidenceId === candidate.rejectedEvidenceId);
  if (!attempt || typeof attempt.sourceFile !== 'string') return outcome('REFUSED', 'candidate_evidence_missing', { candidate: candidate.id });
  const input = await readFile(path.resolve(projectRoot, attempt.sourceFile), 'utf8');
  const frozen = validateProblem(problem, { allowedModels: options.allowedModels ?? [] });
  const { source, lineOffset } = standaloneView(frozen, input, heartbeats);
  if (sha256Hex(source) !== candidate.sourceHash) return outcome('REFUSED', 'candidate_source_changed', { candidate: candidate.id });
  const shift = pos => pos && Number.isSafeInteger(pos.line) ? { ...pos, line: pos.line - lineOffset } : pos;
  const diagnostics = attempt.diagnostics?.map(d => ({ ...d, start: shift(d.start), end: shift(d.end) }));
  const repair = await attemptLintRepair({ problem, source, heartbeats, diagnostics,
    rejectionReason: candidate.reason, remainingCalls, projectRoot, ...options });
  return { ...repair, candidate: candidate.id };
}
