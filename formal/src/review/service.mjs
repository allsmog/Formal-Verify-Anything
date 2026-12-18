// Review service: coordinates demo, inspect, compare, check, explain, replay,
// export, gate and doctor. Returns one plain result object per operation for
// all renderers. Inspection and compare never execute target material; check
// and replay run only the built-in in-process finite checker (profile
// finite-local), which evaluates validated integers and enumerated words.

import { access, lstat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import path from 'node:path';
import { digestObject, parseStrictJson } from './canonical.mjs';
import { EXIT, inputError, ReviewError } from './errors.mjs';
import { decodeObject } from './schema.mjs';
import { matchFiniteProfile } from './capabilities.mjs';
import { runFiniteCheck, explore, PROVIDER_ID, DEFAULT_LIMITS } from './finite.mjs';
import { BUILD, BUILD_POLICY, MEANING, OBSERVER, POLICY, buildContract, buildRequest, buildSubject, compareContracts, fieldDiff } from './requests.mjs';
import { diffClosures, readRegularFile, resolveTarget, builtinTarget, MAX_DESCRIPTOR_BYTES, PROJECT_FILE } from './scope.mjs';
import { ObjectSet, readBundle, writeBundle } from './bundle.mjs';
import { assertTrustOutside, loadTrust, resolveApproval, recordApproval, recordRevocation } from './approvals.mjs';
import { combineDecisions, evaluateClaim, DECISION_EXIT, RESULT_EXIT } from './policy.mjs';
import { BUILTINS, builtinName } from './demo-data.mjs';

export const OUTPUT_VERSION = 'fva.review.cli/1';
export const PROFILES = Object.freeze({
  'finite-local': { providerId: PROVIDER_ID, execution: 'in-process', network: false, subprocess: false },
});
const TRUSTED_COMPONENTS = ['node runtime', 'formal/src/review/finite.mjs', 'formal/src/review/canonical.mjs'];
const GUARD_SYMBOL = { lt: '<', le: '<=' };

// ---------------------------------------------------------------- sources

async function isBundleDirectory(absolute) {
  const stat = await lstat(absolute).catch(() => null);
  if (!stat?.isDirectory() || stat.isSymbolicLink()) return false;
  return (await lstat(path.join(absolute, 'manifest.json')).catch(() => null))?.isFile() === true;
}

/**
 * Resolve the base contract: a bundle, a project directory with a proposed
 * invariant, a queue.invariant/1 file or a built-in fixture name.
 */
export async function resolveContractSource(spec, { cwd = process.cwd() } = {}) {
  if (typeof spec !== 'string' || !spec.length) throw inputError('INVALID_ARGUMENT', 'A contract source is required', { path: 'contract' });
  const absolute = path.resolve(cwd, spec);
  const exists = await lstat(absolute).then(() => true, () => false);
  const name = spec.startsWith('builtin:') || !exists ? builtinName(spec) : null;
  if (name) {
    const invariant = structuredClone(BUILTINS[name].invariant);
    const contract = buildContract(invariant);
    return { kind: 'builtin', origin: 'fixture', label: name, contract, contractSha256: digestObject(contract), invariant, bundle: null, paths: [] };
  }
  if (!exists) throw inputError('INPUT_MISSING', 'Contract source does not exist and is not a built-in name', { path: path.basename(spec) });
  if (await isBundleDirectory(absolute)) {
    const bundle = await readBundle(absolute);
    if (!bundle.supported) throw inputError('UNSUPPORTED_VERSION', 'Bundle version is not supported; it can only be inspected', { path: 'manifest.json.version', observed: bundle.version });
    return { kind: 'bundle', origin: 'external', label: path.basename(absolute), contract: bundle.contract, contractSha256: bundle.contractSha256,
      invariant: bundle.invariant, bundle, paths: [absolute] };
  }
  const stat = await lstat(absolute);
  if (stat.isDirectory()) {
    const target = await resolveTarget(absolute, { allowBareBuiltin: false });
    if (!target.proposedInvariant) throw inputError('CONTRACT_MISSING', `${PROJECT_FILE} declares no proposedInvariant`, { path: `${PROJECT_FILE}.proposedInvariant` });
    const contract = buildContract(target.proposedInvariant, { propertyId: target.propertyId, question: target.question ?? undefined });
    return { kind: 'project', origin: 'local', label: target.label, contract, contractSha256: digestObject(contract),
      invariant: target.proposedInvariant, bundle: null, paths: [absolute] };
  }
  const { bytes } = await readRegularFile(absolute, MAX_DESCRIPTOR_BYTES, path.basename(absolute));
  const invariant = decodeObject(parseStrictJson(bytes, { path: path.basename(absolute) }), 'queue.invariant/1', path.basename(absolute));
  const contract = buildContract(invariant);
  return { kind: 'invariant-file', origin: 'local', label: path.basename(absolute), contract, contractSha256: digestObject(contract),
    invariant, bundle: null, paths: [path.dirname(absolute)] };
}

async function openTrust(trustDir, reviewedPaths) {
  if (!trustDir) return null;
  assertTrustOutside(trustDir, reviewedPaths);
  return loadTrust(trustDir);
}

// ---------------------------------------------------------------- claims

function evidenceCoverage(result) { return result === 'established' ? 'finite-exhaustive' : 'bounded'; }

/**
 * Check one target against one contract with the finite provider and build the
 * complete receipt object graph. Pure apart from the injected clock and run ID.
 */
export function runClaim(target, contract, invariant, { runId = randomUUID(), now = null, parentReceiptSha256 = null, parentRunId = null } = {}) {
  // A valid digest authenticates bytes only. Refuse to run if the advertised
  // scope or observer differs from what the finite provider actually checks.
  const expected = buildContract(invariant, { propertyId: contract.propertyId, question: contract.question });
  if (digestObject(expected) !== digestObject(contract))
    throw inputError('CONTRACT_CHANGED', 'The declared contract does not describe this checker and invariant', { path: 'contract' });
  if (target.modelSha256 !== digestObject(target.model))
    throw inputError('SUBJECT_MISMATCH', 'The model differs from the requested subject', { path: 'model' });
  const set = new ObjectSet();
  const contractSha256 = set.addJson(contract, 'contract');
  set.addJson(invariant, 'invariant');
  set.addJson(MEANING, 'meaning'); set.addJson(OBSERVER, 'observer'); set.addJson(BUILD_POLICY, 'build-policy');
  const subject = buildSubject({ repository: target.repository, entry: target.entry, modelSha256: target.modelSha256,
    closureSha256: digestObject(target.closure) });
  set.addJson(subject, 'subject'); set.addJson(target.model, 'model'); set.addJson(target.closure, 'closure'); set.addJson(BUILD, 'build');
  for (const bytes of target.files.values()) set.addBytes(bytes, 'source');
  const { request, requestSha256, objects } = buildRequest(contract, subject);
  set.addJson(request, 'request'); set.addJson(objects.binding, 'binding'); set.addJson(objects.policy, 'policy');
  set.addJson(objects.providerLock, 'provider-lock'); set.addJson(objects.budget, 'budget'); set.addJson(objects.plan, 'plan');

  const started = performance.now();
  const outcome = runFiniteCheck(target.model, invariant, DEFAULT_LIMITS);
  const elapsedMs = Math.round(performance.now() - started);
  const artifacts = [];
  let evidenceSha256 = null;
  if (outcome.evidence) {
    const role = outcome.evidence.version === 'fva.review.trace/1' ? 'trace' : 'certificate';
    evidenceSha256 = set.addJson(outcome.evidence, role);
    artifacts.push({ role, path: `objects/sha256/${evidenceSha256}`, bytes: set.map.get(evidenceSha256).bytes.length, sha256: evidenceSha256 });
  }
  const gaps = [];
  if (target.closure.unresolved.length) gaps.push(`closure has ${target.closure.unresolved.length} unresolved input(s); reuse is blocked`);
  if (outcome.native.cause) gaps.push(`exploration stopped early: ${outcome.native.cause}`);
  const obligations = { version: 'fva.review.obligations/1', obligations: [{ id: `${contract.propertyId}/invariant`, role: 'invariant',
    expected: contract.post, coverage: evidenceCoverage(outcome.result), result: outcome.result,
    evidence: evidenceSha256 ? [evidenceSha256] : [], unresolved: [] }] };
  const checks = { version: 'fva.review.checks/1', checks: outcome.checks.map(check => ({ engine: check.engine, mode: check.mode,
    version: check.version, subjectSha256: digestObject(subject), exact: true, outcome: check.outcome, detail: check.detail ?? check.outcome })) };
  const usage = { version: 'fva.review.usage/1', statesVisited: outcome.native.states.length, edgesVisited: outcome.native.edgeCount,
    elapsedMs, termination: outcome.native.cause ? 'limit' : 'complete' };
  const provenance = { version: 'fva.review.provenance/1', producer: 'fva-review', runId,
    startedAt: now instanceof Date && Number.isFinite(now.getTime()) ? now.toISOString() : null, isolation: 'in-process-pure-data',
    origin: target.origin === 'fixture' ? 'fixture' : 'local', parentRunId };
  const receipt = { version: 'fva.review.receipt/1', requestSha256, runId, parentReceiptSha256, providerId: PROVIDER_ID,
    nativeStatus: outcome.native.cause ? `${outcome.native.result}.${outcome.native.cause}` : outcome.native.result,
    result: outcome.result, basis: outcome.basis, artifacts, obligationsSha256: set.addJson(obligations, 'obligations'),
    assumptionsUsed: [...contract.assumptions], gaps, trustedComponents: TRUSTED_COMPONENTS,
    checksSha256: set.addJson(checks, 'checks'), usageSha256: set.addJson(usage, 'usage'), provenanceSha256: set.addJson(provenance, 'provenance') };
  const receiptSha256 = set.addJson(receipt, 'receipt');
  return { set, contract, contractSha256, invariant, subject, subjectSha256: digestObject(subject), request, requestSha256,
    receipt, receiptSha256, outcome, usage, model: target.model };
}

function claimView(claim, { approval, expectedContractSha256, origin, requiredScope, allowFixture = false }) {
  return evaluateClaim({ contract: claim.contract, contractSha256: claim.contractSha256, expectedContractSha256,
    targetSha256: claim.requestSha256, requiredScope, approval, allowFixture,
    evidence: [{ receiptSha256: claim.receiptSha256, receipt: claim.receipt, origin, checkedHere: true, artifactsVerified: true,
      coverage: evidenceCoverage(claim.receipt.result), scope: claim.contract.scope, replay: 'none' }] });
}

/** Human explanation of a counterexample, derived from the model and trace only. */
export function explainTrace(model, contract, trace) {
  if (!trace) return null;
  if (!trace.actions.length) {
    return { why: `the initial count ${trace.final} is outside ${contract.post}`, repair: 'start inside the approved bounds, then rerun' };
  }
  const last = trace.actions[trace.actions.length - 1];
  const from = trace.states[trace.states.length - 2];
  if (last === 'admit') {
    const loosened = model.guard === 'le' && from === model.capacity;
    return { why: loosened ? `the last admission now succeeds at active = ${from}` : `the admission at active = ${from} reaches ${trace.final}, outside ${contract.post}`,
      repair: loosened ? 'restore strict admission, then rerun' : 'align the capacity with the approved bound, or propose a separate contract change for review' };
  }
  return { why: `finish at active = ${from} reaches ${trace.final}, below the approved lower bound`, repair: 'review the lower bound, then rerun' };
}

function claimSummary(claim, view, details) {
  const trace = claim.outcome.evidence?.version === 'fva.review.trace/1' ? claim.outcome.evidence : null;
  return {
    receiptSha256: claim.receiptSha256, requestSha256: claim.requestSha256, contractSha256: claim.contractSha256, runId: claim.receipt.runId,
    result: claim.receipt.result, basis: claim.receipt.basis, nativeStatus: claim.receipt.nativeStatus,
    statesVisited: claim.usage.statesVisited, edgesVisited: claim.usage.edgesVisited, post: claim.contract.post,
    trace, explanation: explainTrace(claim.model, claim.contract, trace), gaps: claim.receipt.gaps, view, details,
  };
}

function contractSummary(contract, contractSha256, review) {
  return { propertyId: contract.propertyId, question: contract.question, scope: contract.scope, coverage: contract.coverage,
    post: contract.post, assumptions: contract.assumptions, exclusions: contract.exclusions, contractSha256, review };
}

// ---------------------------------------------------------------- compare

export function describeModelChanges(base, head) {
  if (!base) return [{ field: 'model', text: 'base model bytes are not available; treat every field as changed' }];
  const out = [];
  if (base.guard !== head.guard) out.push({ field: 'guard', base: base.guard, head: head.guard, text: `guard changed from ${GUARD_SYMBOL[base.guard]} to ${GUARD_SYMBOL[head.guard]}` });
  if (base.capacity !== head.capacity) out.push({ field: 'capacity', base: base.capacity, head: head.capacity, text: `capacity changed from ${base.capacity} to ${head.capacity}` });
  if (base.initial !== head.initial) out.push({ field: 'initial', base: base.initial, head: head.initial, text: `initial count changed from ${base.initial} to ${head.initial}` });
  return out;
}

/** Pure comparison of a base (contract, subject, request) with a resolved head target. Never executes the head. */
export function computeComparison(base, head, { review = 'pending' } = {}) {
  const headSubject = buildSubject({ repository: head.repository, entry: head.entry, modelSha256: head.modelSha256, closureSha256: digestObject(head.closure) });
  const { request, requestSha256 } = buildRequest(base.contract, headSubject);
  const unresolved = head.closure.unresolved;
  const freshness = unresolved.length ? 'unknown' : requestSha256 === base.requestSha256 ? 'current' : 'stale';
  const requestChanges = fieldDiff(base.request, request).map(change => change.path);
  const subjectChanges = fieldDiff(base.subject, headSubject);
  const closureChanges = base.closure ? diffClosures(base.closure, head.closure) : [];
  const modelChanges = base.subject.modelSha256 === headSubject.modelSha256 ? [] : describeModelChanges(base.model, head.model);
  let proposal = { status: 'absent' };
  if (head.proposedInvariant) {
    const proposed = buildContract(head.proposedInvariant, { propertyId: base.contract.propertyId, question: head.question ?? undefined });
    const comparison = compareContracts(base.contract, base.invariant, proposed, head.proposedInvariant);
    proposal = { ...comparison, post: proposed.post, review: comparison.status === 'same' ? review : 'pending' };
  }
  const reasons = [];
  if (freshness === 'stale') reasons.push('STALE_EVIDENCE');
  if (freshness === 'unknown') reasons.push('UNKNOWN_INPUT');
  if (proposal.status !== 'absent' && proposal.status !== 'same') reasons.push(proposal.status === 'weaker' || proposal.status === 'incomparable' ? 'CONTRACT_WEAKENED' : 'CONTRACT_CHANGED');
  const firstChange = modelChanges[0]?.text ?? (closureChanges[0] ? `${closureChanges[0].path} ${closureChanges[0].change}` : subjectChanges[0] ? `${subjectChanges[0].path} changed` : null);
  const next = freshness === 'current' ? 'the stored request matches; run check for a fresh record if needed'
    : freshness === 'unknown' ? 'resolve the unresolved inputs listed above; reuse is blocked'
      : 'check the edited model against the original invariant';
  return { freshness, headRequestSha256: requestSha256, baseRequestSha256: base.requestSha256, requestChanges, subjectChanges,
    closureChanges, modelChanges, unresolved, proposal, firstChange, reasons, next,
    base: { post: base.contract.post, review, contractSha256: base.contractSha256 } };
}

async function resolveBase(spec, { cwd }) {
  const source = await resolveContractSource(spec, { cwd });
  if (source.bundle) {
    const b = source.bundle;
    return { label: source.label, kind: 'bundle', contract: b.contract, contractSha256: b.contractSha256, invariant: b.invariant,
      subject: b.subject, request: b.request, requestSha256: b.requestSha256, closure: b.closure, model: b.model,
      receipt: b.receipt, receiptSha256: b.receiptSha256, paths: source.paths, repository: b.subject.repository, entry: b.subject.entry };
  }
  const target = await resolveTarget(spec, { cwd });
  const subject = buildSubject({ repository: target.repository, entry: target.entry, modelSha256: target.modelSha256, closureSha256: digestObject(target.closure) });
  const { request, requestSha256 } = buildRequest(source.contract, subject);
  return { label: source.label, kind: source.kind, contract: source.contract, contractSha256: source.contractSha256, invariant: source.invariant,
    subject, request, requestSha256, closure: target.closure, model: target.model, receipt: null, receiptSha256: null,
    paths: source.paths, repository: target.repository, entry: target.entry };
}

export async function compare({ base: baseSpec, against, cwd = process.cwd(), trustDir = null, now = new Date() }) {
  const base = await resolveBase(baseSpec, { cwd });
  const head = await resolveTarget(against, { cwd });
  const trust = await openTrust(trustDir, [...base.paths, head.kind === 'directory' || head.kind === 'file' ? path.resolve(cwd, against) : null]);
  const approval = resolveApproval(trust, { repository: base.repository, propertyId: base.contract.propertyId, entry: base.entry,
    contractSha256: base.contractSha256, policySha256: digestObject(POLICY), scope: base.contract.scope, now });
  const comparison = computeComparison(base, head, { review: approval.status });
  return { version: OUTPUT_VERSION, command: 'compare', ...comparison,
    base: { ...comparison.base, label: base.label, kind: base.kind,
    historicalResult: base.receipt?.result ?? null, receiptSha256: base.receiptSha256 }, head: { label: head.label, kind: head.kind, origin: head.origin },
    contract: contractSummary(base.contract, base.contractSha256, approval.status),
    exitCode: comparison.freshness === 'current' ? EXIT.OK : EXIT.HOLD };
}

// ---------------------------------------------------------------- check

export async function check({ target: targetSpec, contract: contractSpec, out = null, cwd = process.cwd(), trustDir = null,
  now = new Date(), requiredScope = null, runId = randomUUID() }) {
  if (requiredScope && !['model', 'captured-ir', 'program', 'binary'].includes(requiredScope)) {
    throw inputError('INVALID_ARGUMENT', '--scope must be model, captured-ir, program or binary', { path: 'scope' });
  }
  const source = await resolveContractSource(contractSpec, { cwd });
  const target = await resolveTarget(targetSpec, { cwd });
  const targetPath = target.kind === 'builtin' ? null : path.resolve(cwd, targetSpec);
  const trust = await openTrust(trustDir, [...source.paths, targetPath, out ? path.resolve(cwd, out) : null]);
  const approvalFor = (contractSha256) => resolveApproval(trust, { repository: target.repository, propertyId: source.contract.propertyId,
    entry: target.entry, contractSha256, policySha256: digestObject(POLICY), scope: source.contract.scope, now });
  const origin = target.origin === 'fixture' ? 'fixture' : 'local';
  const baseClaim = runClaim(target, source.contract, source.invariant, { runId, now });
  const baseApproval = approvalFor(source.contractSha256);
  const baseEval = claimView(baseClaim, { approval: baseApproval, expectedContractSha256: source.contractSha256, origin, requiredScope: requiredScope ?? undefined });
  let proposal = null;
  let proposedContract = null;
  if (target.proposedInvariant) {
    proposedContract = buildContract(target.proposedInvariant, { propertyId: source.contract.propertyId, question: target.question ?? undefined });
    const comparison = compareContracts(source.contract, source.invariant, proposedContract, target.proposedInvariant);
    if (comparison.status !== 'same') {
      const proposedClaim = runClaim(target, proposedContract, target.proposedInvariant, { runId: randomUUID(), now });
      const proposedApproval = approvalFor(comparison.headSha256);
      const proposedEval = claimView(proposedClaim, { approval: proposedApproval, origin, requiredScope: requiredScope ?? undefined });
      proposal = { comparison, contract: contractSummary(proposedContract, comparison.headSha256, proposedEval.view.review),
        claim: claimSummary(proposedClaim, proposedEval.view, proposedEval.details) };
    } else proposedContract = null;
  }
  let historical = null;
  if (source.bundle) {
    historical = { receiptSha256: source.bundle.receiptSha256, result: source.bundle.receipt.result,
      freshness: source.bundle.requestSha256 === baseClaim.requestSha256 ? 'current' : 'stale',
      changes: fieldDiff(source.bundle.request, baseClaim.request).map(change => change.path),
      modelChanges: source.bundle.subject.modelSha256 === baseClaim.subject.modelSha256 ? [] : describeModelChanges(source.bundle.model, target.model) };
  }
  let bundle = null;
  if (out) {
    if (proposedContract) {
      baseClaim.set.addJson(proposedContract, 'proposed-contract');
      baseClaim.set.addJson(target.proposedInvariant, 'proposed-invariant');
    }
    bundle = await writeBundle(path.resolve(cwd, out), { objects: baseClaim.set, derivation: 'check',
      roots: { receipt: baseClaim.receiptSha256, request: baseClaim.requestSha256, contract: baseClaim.contractSha256,
        subject: baseClaim.subjectSha256, proposedContract: proposedContract ? digestObject(proposedContract) : null } });
  }
  const exitCode = baseEval.view.decision === 'disputed' ? EXIT.DISPUTED : RESULT_EXIT[baseClaim.receipt.result];
  return { version: OUTPUT_VERSION, command: 'check', target: { label: target.label, kind: target.kind, origin: target.origin,
    repository: target.repository, entry: target.entry, unresolved: target.closure.unresolved },
    contract: { ...contractSummary(source.contract, source.contractSha256, baseApproval.status), source: source.kind },
    base: claimSummary(baseClaim, baseEval.view, baseEval.details), proposal, historical, bundle, exitCode };
}

// ---------------------------------------------------------------- inspect / explain

function bundleView(bundle, { targetSha256 = null, approval = { status: 'pending', reasons: ['REVIEW_PENDING'] } } = {}) {
  return evaluateClaim({ contract: bundle.contract, contractSha256: bundle.contractSha256, targetSha256, approval,
    evidence: [{ receiptSha256: bundle.receiptSha256, receipt: bundle.receipt, origin: 'external', checkedHere: false,
      artifactsVerified: true, coverage: evidenceCoverage(bundle.receipt.result), scope: bundle.contract.scope, replay: 'none' }] });
}

function bundleSummary(bundle) {
  const artifact = bundle.artifacts[0]?.value ?? null;
  const trace = artifact?.version === 'fva.review.trace/1' ? artifact : null;
  const certificate = artifact?.version === 'fva.review.certificate/1' ? artifact : null;
  return {
    manifestSha256: bundle.manifestSha256, receiptSha256: bundle.receiptSha256, requestSha256: bundle.requestSha256,
    derivation: bundle.manifest.provenance.derivation, objects: bundle.manifest.objects.length,
    contract: contractSummary(bundle.contract, bundle.contractSha256, 'not evaluated'),
    subject: { repository: bundle.subject.repository, entry: bundle.subject.entry, modelSha256: bundle.subject.modelSha256,
      programSourceSha256: bundle.subject.programSourceSha256, closureEntries: bundle.closure.entries.length,
      unresolved: bundle.closure.unresolved.length, excluded: bundle.closure.excluded.map(item => `${item.path} (${item.reason})`) },
    reported: { result: bundle.receipt.result, basis: bundle.receipt.basis, nativeStatus: bundle.receipt.nativeStatus,
      provider: bundle.receipt.providerId, runId: bundle.receipt.runId, origin: bundle.provenance.origin,
      startedAt: bundle.provenance.startedAt, parentReceiptSha256: bundle.receipt.parentReceiptSha256,
      statesVisited: bundle.usage.statesVisited, edgesVisited: bundle.usage.edgesVisited,
      checks: bundle.checks.checks.map(item => `${item.engine}:${item.outcome}`) },
    trace, explanation: trace && bundle.model ? explainTrace(bundle.model, bundle.contract, trace) : null,
    certificate: certificate ? { states: certificate.states.length, edges: certificate.edgeCount } : null,
    limitations: { assumptions: bundle.contract.assumptions, exclusions: bundle.contract.exclusions, gaps: bundle.receipt.gaps },
    replay: { profile: 'finite-local', available: bundle.replayMissing.length === 0, missing: bundle.replayMissing,
      requires: 'an explicit --execute grant; inspection never executes anything' },
    proposal: bundle.proposedContract ? { post: bundle.proposedContract.post, review: 'pending',
      ...compareContracts(bundle.contract, bundle.invariant, bundle.proposedContract, bundle.proposedInvariant) } : null,
    attestations: bundle.attestations,
  };
}

export async function inspect({ bundle: dir, cwd = process.cwd() }) {
  const bundle = await readBundle(path.resolve(cwd, dir));
  if (!bundle.supported) {
    return { version: OUTPUT_VERSION, command: 'inspect', supported: false, bundleVersion: bundle.version,
      manifestSha256: bundle.manifestSha256, reasons: ['UNSUPPORTED_VERSION'], admitted: false, exitCode: EXIT.OK };
  }
  const { view, details } = bundleView(bundle);
  return { version: OUTPUT_VERSION, command: 'inspect', supported: true, valid: true, ...bundleSummary(bundle), view, details,
    admitted: false, exitCode: EXIT.OK };
}

export async function explain({ bundle: dir, against = null, cwd = process.cwd(), trustDir = null, now = new Date() }) {
  const absolute = path.resolve(cwd, dir);
  const bundle = await readBundle(absolute);
  if (!bundle.supported) throw inputError('UNSUPPORTED_VERSION', 'Bundle version is not supported', { path: 'manifest.json.version', observed: bundle.version });
  const head = against ? await resolveTarget(against, { cwd }) : null;
  const trust = await openTrust(trustDir, [absolute, head && head.kind !== 'builtin' ? path.resolve(cwd, against) : null]);
  const approval = resolveApproval(trust, { repository: bundle.subject.repository, propertyId: bundle.contract.propertyId,
    entry: bundle.subject.entry, contractSha256: bundle.contractSha256, policySha256: digestObject(POLICY), scope: bundle.contract.scope, now });
  let comparison = null, targetSha256 = null;
  if (head) {
    comparison = computeComparison({ contract: bundle.contract, contractSha256: bundle.contractSha256, invariant: bundle.invariant,
      subject: bundle.subject, request: bundle.request, requestSha256: bundle.requestSha256, closure: bundle.closure, model: bundle.model }, head, { review: approval.status });
    targetSha256 = comparison.headRequestSha256;
  }
  const { view, details } = bundleView(bundle, { targetSha256, approval });
  return { version: OUTPUT_VERSION, command: 'explain', ...bundleSummary(bundle), view, details, comparison,
    contractReview: approval.status, exitCode: EXIT.OK };
}

// ---------------------------------------------------------------- replay

export async function replay({ bundle: dir, profile, execute = false, out = null, cwd = process.cwd(), now = new Date(), runId = randomUUID() }) {
  if (!profile) throw inputError('INVALID_ARGUMENT', 'replay requires --profile', { path: 'profile' });
  if (!Object.hasOwn(PROFILES, profile)) throw inputError('PROFILE_NOT_ALLOWED', 'Unknown or unauthorized execution profile', { path: 'profile', observed: String(profile).slice(0, 80) });
  const bundle = await readBundle(path.resolve(cwd, dir));
  if (!bundle.supported) throw inputError('UNSUPPORTED_VERSION', 'Bundle version is not supported', { path: 'manifest.json.version' });
  const compatible = matchFiniteProfile(bundle);
  if (!compatible.ok) {
    throw inputError('PROFILE_MISMATCH', 'Request requires unsupported provider settings', { path: compatible.field });
  }
  const plan = { profile, provider: bundle.requestObjects.providerLock.providerId, requestSha256: bundle.requestSha256,
    budget: { maxStates: bundle.requestObjects.budget.maxStates, maxEdges: bundle.requestObjects.budget.maxEdges },
    inputs: { modelSha256: bundle.subject.modelSha256, invariantSha256: bundle.contract.nativeSpecSha256, closureSha256: bundle.subject.closureSha256 },
    steps: bundle.requestObjects.plan.steps, missing: bundle.replayMissing };
  if (!execute) {
    return { version: OUTPUT_VERSION, command: 'replay', executed: false, plan, reasons: ['EXECUTION_NOT_GRANTED'],
      next: 'rerun with --execute to perform a fresh in-process check', exitCode: EXIT.HOLD };
  }
  if (bundle.replayMissing.length) throw new ReviewError('REPLAY_INPUTS_MISSING', 'Required replay inputs are missing', { path: 'objects', observed: bundle.replayMissing, exit: EXIT.HOLD });
  const files = new Map(bundle.closure.entries.map(entry => [entry.path, bundle.objects.get(entry.sha256).bytes]));
  const target = { kind: 'bundle', origin: bundle.provenance.origin === 'fixture' ? 'fixture' : 'local', label: path.basename(dir),
    repository: bundle.subject.repository, entry: bundle.subject.entry, model: bundle.model, modelSha256: bundle.subject.modelSha256,
    closure: bundle.closure, files };
  const claim = runClaim(target, bundle.contract, bundle.invariant, { runId, now, parentReceiptSha256: bundle.receiptSha256, parentRunId: bundle.receipt.runId });
  if (claim.requestSha256 !== bundle.requestSha256) {
    throw inputError('REQUEST_MISMATCH', 'Reassembled inputs do not reproduce the recorded request', { path: 'request', expected: bundle.requestSha256, observed: claim.requestSha256 });
  }
  const originalEvidence = bundle.artifacts.map(item => item.ref.sha256);
  const freshEvidence = claim.receipt.artifacts.map(item => item.sha256);
  const same = claim.receipt.result === bundle.receipt.result && claim.receipt.basis === bundle.receipt.basis &&
    JSON.stringify(originalEvidence) === JSON.stringify(freshEvidence);
  const replayState = same ? 'same-engine' : 'diverged';
  const { view, details } = evaluateClaim({ contract: bundle.contract, contractSha256: bundle.contractSha256, targetSha256: bundle.requestSha256,
    approval: { status: 'pending', reasons: ['REVIEW_PENDING'] }, allowFixture: false,
    evidence: [
      { receiptSha256: claim.receiptSha256, receipt: claim.receipt, origin: 'local', checkedHere: true, artifactsVerified: true,
        coverage: evidenceCoverage(claim.receipt.result), scope: bundle.contract.scope, replay: replayState },
      { receiptSha256: bundle.receiptSha256, receipt: bundle.receipt, origin: 'external', checkedHere: false, artifactsVerified: true,
        coverage: evidenceCoverage(bundle.receipt.result), scope: bundle.contract.scope, replay: replayState },
    ] });
  let written = null;
  if (out) {
    if (bundle.proposedContract) {
      claim.set.addJson(bundle.proposedContract, 'proposed-contract');
      claim.set.addJson(bundle.proposedInvariant, 'proposed-invariant');
    }
    written = await writeBundle(path.resolve(cwd, out), { objects: claim.set, derivation: 'replay',
      roots: { receipt: claim.receiptSha256, request: claim.requestSha256, contract: claim.contractSha256, subject: claim.subjectSha256,
        proposedContract: bundle.manifest.roots.proposedContract } });
  }
  const exitCode = view.decision === 'disputed' ? EXIT.DISPUTED : RESULT_EXIT[claim.receipt.result];
  return { version: OUTPUT_VERSION, command: 'replay', executed: true, plan, replay: replayState,
    parentReceiptSha256: bundle.receiptSha256, original: { result: bundle.receipt.result, runId: bundle.receipt.runId },
    fresh: claimSummary(claim, view, details), bundle: written, exitCode };
}

// ---------------------------------------------------------------- export

const SECRET_PATTERNS = [
  ['private-key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['aws-access-key', /AKIA[0-9A-Z]{16}/],
  ['github-token', /gh[pousr]_[A-Za-z0-9]{36}/],
  ['slack-token', /xox[abprs]-[A-Za-z0-9-]{10,}/],
  ['api-key', /\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}/],
];

export function privacyPreflight(objects) {
  const findings = [];
  for (const [sha256, object] of objects) {
    const text = object.bytes.toString('latin1');
    for (const [name, pattern] of SECRET_PATTERNS) if (pattern.test(text)) findings.push({ sha256, pattern: name });
  }
  return findings;
}

export async function exportBundle({ bundle: dir, out, cwd = process.cwd() }) {
  if (!out) throw inputError('INVALID_ARGUMENT', 'export requires --out <new-dir>', { path: 'out' });
  const source = path.resolve(cwd, dir);
  const destination = path.resolve(cwd, out);
  if (destination === source || destination.startsWith(source + path.sep)) throw inputError('DESTINATION_INVALID', 'Export destination cannot be inside the source bundle', { path: 'out' });
  const bundle = await readBundle(source);
  if (!bundle.supported) throw inputError('UNSUPPORTED_VERSION', 'Bundle version is not supported', { path: 'manifest.json.version' });
  const findings = privacyPreflight(bundle.objects);
  if (findings.length) throw inputError('SECRET_SUSPECTED', `Privacy preflight found ${findings.length} suspected secret(s); export refused`, { path: 'objects', observed: findings });
  const set = new ObjectSet();
  for (const [, object] of bundle.objects) for (const role of object.roles) set.addBytes(object.bytes, role);
  const written = await writeBundle(destination, { objects: set, roots: bundle.manifest.roots, missing: bundle.manifest.missing, derivation: 'export' });
  return { version: OUTPUT_VERSION, command: 'export', source: { manifestSha256: bundle.manifestSha256, receiptSha256: bundle.receiptSha256 },
    bundle: written, preflight: 'clean', uploaded: false, exitCode: EXIT.OK };
}

// ---------------------------------------------------------------- gate

export async function gate({ base: baseSpec, head: headSpec, cwd = process.cwd(), trustDir = null, now = new Date(), requiredScope = null }) {
  const result = await check({ target: headSpec, contract: baseSpec, cwd, trustDir, now, requiredScope });
  const rows = [{ name: result.contract.propertyId, label: 'head vs base', required: true, view: result.base.view, post: result.base.post }];
  if (result.proposal) rows.push({ name: `${result.contract.propertyId} (proposal)`, label: 'head proposal', required: false,
    view: result.proposal.claim.view, post: result.proposal.claim.post, relation: result.proposal.comparison.semantic });
  const aggregate = combineDecisions(rows);
  return { version: OUTPUT_VERSION, command: 'gate', aggregate, rows, check: result,
    implementation: { correspondence: 'none', note: 'scheduler behavior unknown; this is a model-scope claim' },
    exitCode: DECISION_EXIT[aggregate.decision] };
}

// ---------------------------------------------------------------- approvals

export async function approve({ bundle: dir, reviewer, confirm, selfReview = false, expiresAt = null, entry = null, trustDir, cwd = process.cwd(), now = new Date() }) {
  if (!trustDir) throw inputError('INVALID_ARGUMENT', 'approve requires a trust store (--trust-dir or FVA_TRUST_DIR)', { path: 'trust-dir' });
  if (!reviewer) throw inputError('INVALID_ARGUMENT', 'approve requires --reviewer', { path: 'reviewer' });
  const absolute = path.resolve(cwd, dir);
  assertTrustOutside(trustDir, [absolute]);
  const bundle = await readBundle(absolute);
  if (!bundle.supported) throw inputError('UNSUPPORTED_VERSION', 'Bundle version is not supported', { path: 'manifest.json.version' });
  if (confirm !== bundle.contractSha256) {
    throw inputError('CONFIRMATION_MISMATCH', 'Type the full contract digest shown by inspect to approve it', { path: 'confirm', expected: 'the 64-digit contract digest' });
  }
  const approval = await recordApproval(trustDir, { repository: bundle.subject.repository, propertyId: bundle.contract.propertyId,
    entry: entry ?? bundle.subject.entry, contractSha256: bundle.contractSha256, policySha256: bundle.request.policySha256,
    scope: bundle.contract.scope, reviewer, selfReview, issuedAt: now.toISOString(), expiresAt });
  return { version: OUTPUT_VERSION, command: 'approve', approval, exitCode: EXIT.OK };
}

export async function revoke({ revocationId, trustDir }) {
  if (!trustDir) throw inputError('INVALID_ARGUMENT', 'revoke requires a trust store (--trust-dir or FVA_TRUST_DIR)', { path: 'trust-dir' });
  return { version: OUTPUT_VERSION, command: 'revoke', ...(await recordRevocation(trustDir, revocationId)), exitCode: EXIT.OK };
}

// ---------------------------------------------------------------- demo

/** Run the whole before-and-after story on built-in data. Writes nothing. */
export function demoQueue({ now = new Date(), runIdFactory = randomUUID } = {}) {
  const fixtureApproval = { status: 'approved', reasons: ['FIXTURE_APPROVAL'] };
  const baseTarget = builtinTarget('queue.base');
  const contract = buildContract(baseTarget.proposedInvariant);
  const contractSha256 = digestObject(contract);
  const viewOf = (claim, expected = contractSha256, approval = fixtureApproval) =>
    claimView(claim, { approval, expectedContractSha256: expected, origin: 'fixture', allowFixture: true });
  const base = runClaim(baseTarget, contract, baseTarget.proposedInvariant, { runId: runIdFactory(), now });
  const baseEval = viewOf(base);
  const edited = builtinTarget('queue.edited');
  const comparison = computeComparison({ contract, contractSha256, invariant: baseTarget.proposedInvariant, subject: base.subject,
    request: base.request, requestSha256: base.requestSha256, closure: baseTarget.closure, model: baseTarget.model }, edited, { review: 'approved' });
  const editedClaim = runClaim(edited, contract, baseTarget.proposedInvariant, { runId: runIdFactory(), now });
  const editedEval = viewOf(editedClaim);
  const weakened = builtinTarget('queue.weakened');
  const proposedContract = buildContract(weakened.proposedInvariant);
  const weakenedOld = runClaim(weakened, contract, baseTarget.proposedInvariant, { runId: runIdFactory(), now });
  const weakenedNew = runClaim(weakened, proposedContract, weakened.proposedInvariant, { runId: runIdFactory(), now });
  const contractComparison = compareContracts(contract, baseTarget.proposedInvariant, proposedContract, weakened.proposedInvariant);
  const restored = builtinTarget('queue.restored');
  const restoredClaim = runClaim(restored, contract, baseTarget.proposedInvariant, { runId: runIdFactory(), now });
  return {
    version: OUTPUT_VERSION, command: 'demo', scenario: 'queue', origin: 'fixture', writes: 'none',
    contract: contractSummary(contract, contractSha256, 'approved (fixture)'),
    steps: {
      base: claimSummary(base, baseEval.view, baseEval.details),
      compare: comparison,
      edited: claimSummary(editedClaim, editedEval.view, editedEval.details),
      weakened: {
        old: claimSummary(weakenedOld, viewOf(weakenedOld).view, viewOf(weakenedOld).details),
        proposed: claimSummary(weakenedNew, viewOf(weakenedNew, null, { status: 'pending', reasons: ['REVIEW_PENDING'] }).view, []),
        comparison: contractComparison, proposedPost: proposedContract.post,
      },
      restored: { ...claimSummary(restoredClaim, viewOf(restoredClaim).view, viewOf(restoredClaim).details),
        sameInputsAsBase: restoredClaim.requestSha256 === base.requestSha256, distinctRunId: restoredClaim.receipt.runId !== base.receipt.runId },
    },
    exitCode: EXIT.OK,
  };
}

// ---------------------------------------------------------------- doctor

async function onPath(command, env) {
  for (const dir of (env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, command);
    if (await access(candidate, constants.X_OK).then(() => true, () => false)) return candidate;
  }
  return null;
}

export const DOCTOR_TASKS = Object.freeze(['inspect', 'compare', 'check', 'demo', 'replay', 'export', 'gate', 'lean']);

/** Task-scoped readiness. Never runs subprocesses; a missing tool is an explained hold. */
export async function doctor({ task, env = process.env }) {
  if (!DOCTOR_TASKS.includes(task)) throw inputError('INVALID_ARGUMENT', `--task must be one of ${DOCTOR_TASKS.join(', ')}`, { path: 'task' });
  const checks = [];
  const major = Number(process.versions.node.split('.')[0]);
  checks.push({ name: 'node runtime', ok: major >= 22, observed: process.versions.node, expected: '>=22' });
  const vector = digestObject(BUILTINS['queue.base'].model);
  checks.push({ name: 'reader self-test (canonical digest)', ok: vector === 'e87b4ae4d7cfee27d1723aed63780e48d78b80058aab2883b2b08580a4e4864c' });
  let duplicateRejected = false;
  try { parseStrictJson('{"a":1,"a":2}'); } catch (error) { duplicateRejected = error.code === 'INVALID_JSON'; }
  checks.push({ name: 'reader self-test (duplicate keys rejected)', ok: duplicateRejected });
  if (['check', 'demo', 'replay', 'gate'].includes(task)) {
    const base = explore(BUILTINS['queue.base'].model, BUILTINS['queue.base'].invariant);
    const edited = explore(BUILTINS['queue.edited'].model, BUILTINS['queue.edited'].invariant);
    checks.push({ name: 'finite checker self-test', ok: base.result === 'established' && base.states.length === 6 && base.edgeCount === 10 &&
      edited.result === 'refuted' && edited.trace.actions.length === 6 });
  }
  if (task === 'lean') {
    for (const command of ['lean', 'lake']) {
      const found = await onPath(command, env);
      checks.push({ name: `${command} on PATH`, ok: Boolean(found), observed: found ? 'found' : 'missing',
        remedy: found ? null : `${command} is needed only for Lean proof verification; inspect, compare, check and demo work without it. Install elan, then run node formal/src/cli.mjs doctor for version pins.` });
    }
  }
  const ready = checks.every(item => item.ok);
  const missing = checks.filter(item => !item.ok).map(item => item.name);
  return { version: OUTPUT_VERSION, command: 'doctor', task, status: ready ? 'READY' : 'NOT_READY', checks, missing,
    scope: task === 'lean' ? 'PATH lookup only; versions and pins are checked by the legacy doctor' : 'runtime and reader only; no subprocess, network or Lean',
    reasons: ready ? [] : ['CHECKER_MISSING'], exitCode: ready ? EXIT.OK : EXIT.HOLD };
}
