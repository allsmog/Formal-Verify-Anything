// Plain-text renderers. They depend only on service result objects. Every
// string that may originate from a bundle or project file passes through
// safeText, so control characters, ANSI escapes and bidi overrides never reach
// the terminal. Output leads with the question, then the answer and scope.

import { safeText } from './errors.mjs';

const t = (value, max) => safeText(value ?? '', max);
const short = (sha) => (sha ? `${sha.slice(0, 12)}` : 'none');
const pad = (label, width = 10) => label.padEnd(width);

export function renderTrace(trace) {
  if (!trace) return [];
  const prefix = pad('active', 11);
  let line = prefix;
  const columns = [];
  trace.states.forEach((state, index) => {
    if (index) line += ' -> ';
    columns.push(line.length);
    line += String(state);
  });
  const actions = Array.from({ length: line.length }, () => ' ');
  trace.actions.forEach((action, index) => { actions[columns[index + 1]] = action === 'admit' ? '+' : '-'; });
  const actionLine = (pad('action', 11) + actions.join('').slice(11)).trimEnd();
  return [line, trace.actions.length ? actionLine : `${pad('action', 11)}(none; the initial state already violates the invariant)`];
}

function answerLine(claim) {
  if (claim.result === 'established') {
    return `No in this model. Visited all ${claim.statesVisited} reachable counts and ${claim.edgesVisited} enabled transitions.`;
  }
  if (claim.result === 'refuted') return `Yes in this model, after ${claim.trace.actions.length} action(s).`;
  return `Unknown: ${claim.result} (${t(claim.nativeStatus, 80)}).`;
}

function limitLine(contract) {
  const assumption = t(contract.assumptions[0] ?? 'no stated assumption');
  return `Assumes ${assumption.charAt(0).toLowerCase()}${assumption.slice(1)}. ${t(contract.exclusions[0] ?? 'No exclusions stated')}.`;
}

function claimBlock(claim, { scope = 'model' } = {}) {
  const lines = [];
  if (claim.result === 'refuted') {
    const steps = claim.trace.actions.length;
    lines.push(`COUNTEREXAMPLE   ${scope}   ${steps ? `first violation after action ${steps}` : 'initial state violates the invariant'}`);
    lines.push(...renderTrace(claim.trace));
    if (claim.explanation) {
      lines.push(`${pad('why', 11)}${t(claim.explanation.why)}`);
      lines.push(`${pad('repair', 11)}${t(claim.explanation.repair)}`);
    }
  } else if (claim.result === 'established') {
    lines.push(`ESTABLISHED      ${scope}   exhausted ${claim.statesVisited} states and ${claim.edgesVisited} transitions under atomic steps`);
  } else {
    lines.push(`${claim.result.toUpperCase().padEnd(17)}${scope}   ${t(claim.nativeStatus, 80)}`);
  }
  for (const gap of claim.gaps ?? []) lines.push(`${pad('gap', 11)}${t(gap)}`);
  return lines;
}

const subjectLines = result => (result.subjectMismatch ?? []).map(item =>
  `subject    ${item.field} changed from ${t(item.base ?? 'none', 200)} to ${t(item.head ?? 'none', 200)}; the base approval does not cover it`);

function excludedLines(excluded) {
  if (!excluded?.length) return [];
  const more = excluded.length > 20 ? `, ... ${excluded.length - 20} more` : '';
  return [`excluded   ${excluded.length} path(s) not hashed, edits there are not detected: ${excluded.slice(0, 20).map(item => t(item, 200)).join(', ')}${more}`];
}

function viewLine(view) {
  return `decision   ${view.decision.toUpperCase()}   review ${view.review}   freshness ${view.freshness}   origin ${view.origin}` +
    (view.reasons.length ? `   reasons ${view.reasons.join(', ')}` : '');
}

export function renderDemo(result) {
  const { base, compare, edited, weakened, restored } = result.steps;
  const c = result.contract;
  const lines = [t(c.question), answerLine(base), limitLine(c), ''];
  lines.push('$ fva compare queue.base --against queue.edited');
  lines.push(...renderCompareLines(compare), '');
  lines.push('$ fva check queue.edited --contract queue.base');
  lines.push(...claimBlock(edited), `${pad('open', 11)}where does the real scheduler reserve a slot atomically?`, '');
  lines.push(`$ fva check queue.weakened --contract queue.base   (proposal ${t(weakened.proposedPost)})`);
  lines.push(`${pad('old contract violated', 34)}${weakened.old.result.toUpperCase()} against ${t(weakened.old.post)}`);
  const rel = weakened.comparison.semantic;
  lines.push(`${pad('proposed contract needs review', 34)}${weakened.proposed.result.toUpperCase()} but ${rel.relation}` +
    `${rel.weakerAt !== null ? ` at active = ${rel.weakerAt}` : ''}; the new success cannot clear the old failure`, '');
  lines.push('$ fva check queue.restored --contract queue.base');
  lines.push(...claimBlock(restored));
  lines.push(`replay     identical input digests: ${restored.sameInputsAsBase ? 'yes' : 'NO'} (request ${short(restored.requestSha256)})` +
    `   distinct run ID: ${restored.distinctRunId ? 'yes' : 'NO'}`);
  lines.push('', 'Built-in fixture data. Nothing was written. Fixture approval applies to this demo only.');
  return lines.join('\n');
}

function renderCompareLines(r) {
  const lines = [];
  const label = r.freshness === 'current' ? 'CURRENT' : r.freshness === 'stale' ? 'STALE' : 'UNKNOWN';
  if (r.modelChanges.length) for (const change of r.modelChanges) lines.push(`${pad(label, 8)}${t(change.text)}`);
  const unexplained = r.closureChanges.filter(change => change.role !== 'model' && change.role !== 'invariant');
  for (const change of unexplained.slice(0, 20)) lines.push(`${pad(label, 8)}${t(change.path, 200)} ${change.change}`);
  if (unexplained.length > 20) lines.push(`${pad(label, 8)}... ${unexplained.length - 20} more changed path(s)`);
  if (!r.modelChanges.length && !unexplained.length && r.freshness === 'stale') {
    for (const change of r.subjectChanges) lines.push(`${pad(label, 8)}subject ${t(change.path)} changed`);
  }
  if (r.freshness === 'current') lines.push(`${pad('CURRENT', 8)}request ${short(r.headRequestSha256)} matches the base`);
  for (const item of r.unresolved.slice(0, 20)) lines.push(`${pad('UNKNOWN', 8)}${t(item.path, 200)} ${item.code}; reuse is blocked`);
  const baseLabel = r.base.review === 'approved' ? 'approved invariant' : `base invariant (${r.base.review})`;
  const p = r.proposal;
  if (p.status === 'absent' || p.status === 'same') lines.push(`${pad('SAME', 8)}${baseLabel}  ${t(r.base.post)}`);
  else {
    const where = p.semantic?.weakerAt !== null && p.semantic?.weakerAt !== undefined ? ` at active = ${p.semantic.weakerAt}`
      : p.semantic?.strongerAt !== null && p.semantic?.strongerAt !== undefined ? ` at active = ${p.semantic.strongerAt}` : '';
    lines.push(`${pad('KEPT', 8)}${baseLabel}  ${t(r.base.post)}`);
    lines.push(`${pad('CHANGED', 8)}proposed invariant  ${t(p.post)}  ${p.status}${where}  (pending review, never auto-approved)`);
  }
  lines.push(`${pad('NEXT', 8)}${t(r.next)}`);
  return lines;
}

export function renderCompare(result) {
  const head = [`${t(result.contract.question)}`, `base ${t(result.base.label)} (${result.base.kind}${result.base.historicalResult ? `, historically ${result.base.historicalResult}` : ''})` +
    ` against ${t(result.head.label)} (${result.head.kind})`, ''];
  return [...head, ...subjectLines(result), ...renderCompareLines(result), ...excludedLines(result.excluded)].join('\n');
}

export function renderCheck(result) {
  const c = result.contract;
  const lines = [t(c.question), `contract   ${t(c.propertyId)}  ${t(c.post)}  ${c.scope}/${c.coverage}  review ${c.review}  (${short(c.contractSha256)})`,
    `target     ${t(result.target.label)}  ${result.target.kind}  ${t(result.target.repository)}:${t(result.target.entry)}  ${t(result.target.modelPath, 200)}`,
    ...subjectLines(result), ...excludedLines(result.target.excluded)];
  if (result.historical) {
    lines.push(`history    stored result ${result.historical.result} is ${result.historical.freshness}` +
      (result.historical.modelChanges.length ? `; ${result.historical.modelChanges.map(m => t(m.text)).join('; ')}` : ''));
  }
  lines.push('', ...claimBlock(result.base));
  if (result.base.result === 'refuted' && c.scope === 'model') lines.push(`${pad('open', 11)}where does the real scheduler reserve a slot atomically?`);
  lines.push(viewLine(result.base.view));
  if (result.exitCode === 0 && result.base.view.decision !== 'pass') lines.push(`${pad('exit', 11)}0 reports the check result only, not the decision; use gate to block a merge`);
  if (result.proposal) {
    const p = result.proposal;
    const rel = p.comparison.semantic;
    lines.push('', `${pad('old contract', 31)}${result.base.result === 'refuted' ? 'violated' : result.base.result}`);
    lines.push(`${pad('proposed contract needs review', 31)}${t(p.contract.post)}  ${p.comparison.status}` +
      `${rel?.weakerAt !== null && rel?.weakerAt !== undefined ? ` at active = ${rel.weakerAt}` : ''}  draft result ${p.claim.result}`);
  }
  if (result.bundle) lines.push('', `bundle     ${t(result.bundle.path, 300)}  manifest ${short(result.bundle.manifestSha256)}`);
  lines.push(`receipt    ${short(result.base.receiptSha256)}  run ${t(result.base.runId)}`);
  return lines.join('\n');
}

export function renderInspect(result) {
  if (!result.supported) return `UNSUPPORTED bundle version ${t(result.bundleVersion)}. Metadata only; nothing admitted.`;
  const c = result.contract;
  const lines = [t(c.question), `VALID      bundle ${short(result.manifestSha256)}  ${result.objects} objects verified by digest  (${result.derivation})`,
    `claim      ${t(c.propertyId)}  ${t(c.post)}  ${c.scope}/${c.coverage}`,
    `subject    ${t(result.subject.repository)}:${t(result.subject.entry)}  model ${short(result.subject.modelSha256)}  program ${short(result.subject.programSourceSha256)}  ${result.subject.closureEntries} input file(s)`,
    `reported   ${result.reported.result} by ${t(result.reported.provider)} (${result.reported.basis})  not rechecked here, not admitted`];
  if (result.trace) lines.push(...renderTrace(result.trace));
  if (result.explanation) lines.push(`${pad('why', 11)}${t(result.explanation.why)}`);
  if (result.certificate) lines.push(`certificate ${result.certificate.states} states, ${result.certificate.edges} edges (reported)`);
  for (const item of result.limitations.assumptions) lines.push(`assumes    ${t(item)}`);
  for (const item of result.limitations.exclusions) lines.push(`excludes   ${t(item)}`);
  for (const item of result.limitations.gaps) lines.push(`gap        ${t(item)}`);
  if (result.proposal) lines.push(`proposal   ${t(result.proposal.post)}  ${result.proposal.status}  pending review`);
  lines.push(`replay     profile ${result.replay.profile}  ${result.replay.available ? 'inputs present' : `missing ${result.replay.missing.map(m => t(m)).join(', ')}`}; requires ${result.replay.requires}`);
  for (const item of result.attestations) lines.push(`attest     ${short(item.name)} ${item.status}`);
  lines.push(viewLine(result.view));
  return lines.join('\n');
}

export function renderExplain(result) {
  const lines = [t(result.contract.question), viewLine(result.view)];
  for (const detail of result.details) {
    lines.push(`reason     ${detail.code}${detail.path ? ` at ${t(detail.path)}` : ''}${detail.next ? `: ${t(detail.next)}` : ''}`);
  }
  if (result.comparison) lines.push(...renderCompareLines(result.comparison));
  if (result.trace) lines.push(...renderTrace(result.trace));
  if (result.explanation) lines.push(`${pad('why', 11)}${t(result.explanation.why)}`, `${pad('repair', 11)}${t(result.explanation.repair)}`);
  for (const item of result.limitations.assumptions) lines.push(`assumes    ${t(item)}`);
  for (const item of result.view.missing) lines.push(`missing    ${t(item)}`);
  lines.push(`next       ${t(result.view.next)}`);
  return lines.join('\n');
}

export function renderReplay(result) {
  const p = result.plan;
  const lines = [`PLAN       profile ${p.profile}  provider ${t(p.provider)}  request ${short(p.requestSha256)}`,
    `budget     ${p.budget.maxStates} states, ${p.budget.maxEdges} edges   steps ${p.steps.map(s => t(s)).join(' -> ')}`];
  if (!result.executed) return [...lines, `NOT RUN    ${result.next}`].join('\n');
  lines.push(`REPLAY     ${result.replay}   original ${result.original.result}   fresh ${result.fresh.result}   parent ${short(result.parentReceiptSha256)}`);
  lines.push(...claimBlock(result.fresh), viewLine(result.fresh.view));
  if (result.bundle) lines.push(`bundle     ${t(result.bundle.path, 300)}`);
  return lines.join('\n');
}

export function renderGate(result) {
  const lines = [`MERGE DECISION    ${result.aggregate.decision.toUpperCase()}    required property ${t(result.rows[0].name)}`];
  for (const row of result.rows) {
    lines.push(`${pad(row.label, 18)}${pad(t(row.post), 18)}${pad(row.view.result, 13)}${row.view.review}${row.required ? '' : ' (optional)'}` +
      `${row.relation?.weakerAt != null ? `  weaker at active = ${row.relation.weakerAt}` : ''}`);
  }
  lines.push(...subjectLines(result.check), ...excludedLines(result.check.target.excluded));
  lines.push(`${pad('implementation', 18)}no correspondence               ${result.implementation.note}`);
  lines.push(`${pad('reasons', 18)}${result.aggregate.reasons.join(', ') || 'none'}`);
  lines.push(`${pad('next', 18)}${t(result.rows[0].view.next)}`);
  return lines.join('\n');
}

export function renderDoctor(result) {
  const lines = [`${result.status}   task ${result.task}   ${result.scope}`];
  for (const item of result.checks) lines.push(`${item.ok ? 'ok     ' : 'MISSING'}  ${item.name}${item.observed ? ` (${t(item.observed)})` : ''}${item.remedy ? `  ${t(item.remedy)}` : ''}`);
  return lines.join('\n');
}

export function renderSimple(result) {
  if (result.command === 'export') return `EXPORTED   ${t(result.bundle.path, 300)}  manifest ${short(result.bundle.manifestSha256)}  ${result.bundle.objects} objects  preflight ${result.preflight}  uploaded no`;
  if (result.command === 'approve') return `APPROVED   ${t(result.approval.propertyId)}  contract ${short(result.approval.contractSha256)}  reviewer ${t(result.approval.reviewer)}${result.approval.selfReview ? ' (self-review)' : ''}  revocation ${t(result.approval.revocationId)}`;
  if (result.command === 'revoke') return `REVOKED    ${t(result.revocationId)}`;
  return JSON.stringify(result);
}

export function renderError(error) {
  return `ERROR      ${error.code ?? 'INTERNAL'}${error.path ? ` at ${t(error.path, 200)}` : ''}: ${t(error.message)}`;
}
