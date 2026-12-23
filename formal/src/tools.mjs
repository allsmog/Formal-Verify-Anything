import { access, cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile, chmod } from 'node:fs/promises';
import { constants } from 'node:fs';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { GuardError, renderStandalone, sha256, sourcePrefix, statementLinkage, validateProblem, boundFinalSource, validateStandalone, validateTactic } from './guard.mjs';
import { FINAL_VALIDATION_POLICY, UNAVAILABLE_REASONS, assessBoundFinal, compileLean, runProcess } from './compiler.mjs';
import { buildFreshness, replayProof, replayWarnings } from './kernel-replay.mjs';
import { assertModelImports, MODEL_DIRECTORY, writeModel } from './models.mjs';
import { cliCommand, missingPackages, PROJECT_ROOT, syncWorkspace } from './root.mjs';
import { detectIsolation, UNSANDBOXED_VARIABLE } from './sandbox.mjs';
import { refute } from './refute.mjs';
import { inspectStatement, statementWarnings, STATEMENT_MODULE } from './statement.mjs';

// The agent-facing operations behind the MCP server. Each one returns plain JSON.
// The agent proposes; Lean checks; only fva_verify can call a proof VERIFIED.
export { PROJECT_ROOT };
export const TOOL_VERSION = 3;
const DEFAULT_HEARTBEATS = 400000;
const CHECK_TIMEOUT_MS = 120000;
// Loading Mathlib alone can take minutes on a machine that is short of memory.
const FINAL_TIMEOUT_MS = 300000;
const LEAN = 'leanprover/lean4:v4.24.0';

const exists = file => access(file, constants.F_OK).then(() => true, () => false);
const heartbeatsFrom = value => {
  if (value === undefined) return DEFAULT_HEARTBEATS;
  if (!Number.isSafeInteger(value) || value < 1 || value > 4000000) throw new GuardError('heartbeats must be an integer from 1 to 4000000');
  return value;
};
const indent = body => body.split('\n').map(line => `  ${line}`).join('\n');
const proofText = proof => {
  if (proof === undefined || proof === null || proof === '') return '';
  if (typeof proof !== 'string') throw new GuardError('proof must be a string of tactic lines');
  return validateTactic(proof.replace(/\r\n/gu, '\n').replace(/^\s*by\s*\n/u, '').replace(/\s+$/u, ''));
};

async function scratchFile(root, name) {
  const directory = path.join(root, '.fva', 'mcp');
  await mkdir(directory, { recursive: true });
  return path.join(directory, `${name}-${randomUUID()}.lean`);
}

/** Map Lean positions back to lines of the agent's proof text. */
function locate(diagnostic, prefixLines) {
  const line = diagnostic.start?.line;
  return {
    severity: diagnostic.severity, category: diagnostic.category,
    proofLine: Number.isSafeInteger(line) && line > prefixLines ? line - prefixLines : null,
    column: Number.isSafeInteger(diagnostic.start?.column) ? Math.max(0, diagnostic.start.column - 2) : null,
    message: diagnostic.message.slice(0, 4000),
  };
}

export async function doctor({ root = PROJECT_ROOT } = {}) {
  await syncWorkspace(root);
  const checks = [];
  const lean = await runProcess('lean', ['--version'], { cwd: root, timeoutMs: 10000 });
  checks.push({ name: 'Lean 4.24.0', ok: lean.exitCode === 0 && /version 4\.24\.0/u.test(lean.stdout),
    observed: lean.stdout.trim() || lean.launchError,
    remedy: `Install elan, then run: elan toolchain install ${LEAN}` });
  const missing = await missingPackages(root);
  const mathlib = !missing.length && await exists(path.join(root, '.lake/packages/mathlib/.lake/build/lib/lean/Mathlib.olean'));
  const prepare = cliCommand('prepare');
  checks.push({ name: 'Mathlib build cache', ok: mathlib, observed: missing.length ? `not downloaded: ${missing.join(', ')}` : undefined,
    remedy: `${prepare}   (downloads about 6 GB into ${root}; ask the user first)` });
  const built = missing.length ? { ok: false, detail: 'not built yet' } : await buildFreshness(root, [STATEMENT_MODULE]);
  checks.push({ name: 'FVA Lean bridge', ok: built.ok, observed: built.detail || undefined, remedy: prepare });
  const isolation = detectIsolation();
  checks.push({ name: 'Lean sandbox', ok: isolation !== null || process.env[UNSANDBOXED_VARIABLE] === '1', observed: isolation ?? 'none',
    remedy: process.platform === 'linux' ? 'Install bubblewrap and allow unprivileged user namespaces' : `No sandbox works here; see formal/docs/kernel-replay.md` });
  let models = [];
  try {
    models = (await readdir(path.join(root, MODEL_DIRECTORY))).filter(x => x.endsWith('.lean')).map(x => x.slice(0, -5));
  } catch { models = []; }
  const ok = checks.every(check => check.ok);
  return { status: ok ? 'READY' : 'NOT_READY', root,
    cli: cliCommand(), checks: checks.map(c => c.ok ? { name: c.name, ok: true, observed: c.observed } : c),
    models: models.map(name => `FormalVerify.Models.${name}`) };
}

export async function writeModelTool({ name, source }, { root = PROJECT_ROOT } = {}) {
  const result = await writeModel(root, name, source);
  return { status: result.built ? 'BUILT' : 'BUILD_FAILED', module: result.module, path: result.path,
    sha256: result.sha256, messages: result.messages,
    next: result.built ? `Import ${result.module} in a problem, then call fva_check.`
      : 'Nothing was saved, and any earlier version of this model is unchanged. Fix the messages and write the model again.' };
}

export async function readModelTool({ name }, { root = PROJECT_ROOT } = {}) {
  if (typeof name !== 'string' || !/^[A-Z][A-Za-z0-9]*$/u.test(name)) throw new GuardError('A model name is one capitalized identifier, such as ConcurrencyQueue');
  const [model] = await assertModelImports(root, [`FormalVerify.Models.${name}`]);
  return { ...model, source: await readFile(path.join(root, model.path), 'utf8') };
}

/** Look for values that break a statement. See refute.mjs. */
export const refuteTool = (args, { root = PROJECT_ROOT } = {}) => refute(args, { root, scratchFile, proofText });

/** Split Lean's "unsolved goals" message into one pretty-printed goal for each case. */
function unsolvedGoals(message) {
  return message.replace(/^unsolved goals\n?/u, '').split(/\n\n(?=(?:case [^\n]+\n)?[^\n]*(?:⊢| : ))/u).map(x => x.trim()).filter(Boolean);
}

/** Elaborate the statement plus a partial or complete proof, and report the goals that remain. */
export async function check({ problem: input, proof, heartbeats }, { root = PROJECT_ROOT } = {}) {
  const problem = validateProblem(input);
  const models = await assertModelImports(root, problem.imports);
  const body = proofText(proof);
  const budget = heartbeatsFrom(heartbeats);
  const built = await buildFreshness(root, problem.imports);
  if (!built.ok) return { status: 'ERROR', id: problem.id, models: models.map(m => ({ module: m.module, sha256: m.sha256 })), goals: [],
    errors: [{ severity: 'error', category: built.reason, proofLine: null, column: null, message: built.detail }], warnings: [],
    next: built.reason === 'stale_build' ? 'Lean would load an outdated compiled file. Build it as the message says, or write the model again with fva_write_model.'
      : 'Lean could not start. Run fva_doctor and follow its remedies.',
    note: 'fva_check is exploration only. A proof counts only after fva_verify accepts it.' };
  const prefix = sourcePrefix(problem, budget);
  const prefixLines = prefix.split('\n').length - 1;
  // Lean reports the goals that a proof leaves open as one "unsolved goals" error at the
  // declaration. Its normal printer is easier for an agent to read than the bridge's full names.
  const source = prefix + indent(body || 'skip') + '\n';
  const file = await scratchFile(root, problem.id);
  let result;
  try {
    await writeFile(file, source, { flag: 'wx' });
    result = await compileLean(root, file, { timeoutMs: CHECK_TIMEOUT_MS });
  } finally { await rm(file, { force: true }); }
  const errors = result.diagnostics.filter(x => x.severity === 'error');
  const warnings = result.diagnostics.filter(x => x.severity === 'warning');
  const openGoals = errors.filter(x => x.category === 'unsolved_goals' && /^unsolved goals/u.test(x.message) &&
    (x.start?.line ?? 0) <= prefixLines);
  const otherErrors = errors.filter(x => !openGoals.includes(x));
  if (result.launchError) otherErrors.push({ severity: 'error', category: result.failureCode ?? 'environment', message: result.launchError, start: null });
  const status = result.timedOut ? 'TIMEOUT' : otherErrors.length ? 'ERROR' : openGoals.length ? 'OPEN'
    : result.exitCode === 0 ? 'CLOSED' : 'ERROR';
  return {
    status, id: problem.id, models: models.map(m => ({ module: m.module, sha256: m.sha256 })),
    goals: status === 'OPEN' ? openGoals.flatMap(x => unsolvedGoals(x.message)) : [],
    errors: otherErrors.map(x => locate(x, prefixLines)).slice(0, 20),
    warnings: warnings.map(x => locate(x, prefixLines)).slice(0, 20),
    next: status === 'CLOSED' ? 'No goals remain. Call fva_verify with the same problem and proof.'
      : status === 'OPEN' ? 'The proof so far is valid. Add tactics for the goals shown.'
      : status === 'TIMEOUT' ? 'Lean ran out of time. Split the proof or raise heartbeats.'
      : 'Read the errors. proofLine counts lines of your proof text from 1.',
    note: 'fva_check is exploration only. A proof counts only after fva_verify accepts it.',
  };
}

/** The final gate: two fresh compilations, then a separate kernel replay that decides. */
const ROLES = ['property', 'counterexample'];

export async function verify({ problem: input, proof, heartbeats, exportDir, role = 'property' }, { root = PROJECT_ROOT } = {}) {
  if (!ROLES.includes(role)) throw new GuardError('role must be "property" or "counterexample"');
  if (exportDir !== undefined && (typeof exportDir !== 'string' || !path.isAbsolute(exportDir))) throw new GuardError('exportDir must be an absolute path');
  const problem = validateProblem(input);
  const linkage = statementLinkage(input);
  const models = await assertModelImports(root, problem.imports);
  const body = proofText(proof);
  if (!body) throw new GuardError('fva_verify needs a complete proof');
  const budget = heartbeatsFrom(heartbeats);
  const source = renderStandalone(problem, body, budget);
  const guard = validateStandalone(problem, source, budget);
  const receiptDir = path.join(root, '.fva', 'receipts', `${problem.id}-${guard.sourceHash.slice(0, 12)}`);
  await rm(receiptDir, { recursive: true, force: true });
  await mkdir(receiptDir, { recursive: true });
  const proofFile = path.join(receiptDir, `${problem.id}.lean`);
  await writeFile(proofFile, source, { flag: 'wx' });
  await chmod(proofFile, 0o444);
  const checks = [];
  let replayed = null;
  for (const kind of ['final', 'recheck']) {
    // Each check compiles its own read-only copy in a fresh Lean process. The proof
    // runs in that process, so the replay of its export decides, not its messages.
    const copy = await scratchFile(root, `${problem.id}-${kind}`);
    const output = await mkdtemp(path.join(os.tmpdir(), 'fva-export-'));
    try {
      await writeFile(copy, boundFinalSource(problem, source, budget), { flag: 'wx', mode: 0o444 });
      const exportFile = path.join(output, 'proof.txt');
      const result = await compileLean(root, copy, { timeoutMs: FINAL_TIMEOUT_MS, exportFile });
      const assessment = assessBoundFinal(result, problem.id, { allowStyle: true });
      checks.push({ kind, exitCode: result.exitCode, accepted: assessment.accepted, reason: assessment.reason,
        audit: assessment.audit, permittedWarnings: assessment.permittedWarnings.map(x => x.message),
        errors: [...(result.launchError ? [result.launchError] : []),
          ...[...result.diagnostics.filter(x => x.severity === 'error'), ...assessment.rejectedWarnings].map(x => x.message.slice(0, 2000))].slice(0, 10) });
      if (kind === 'recheck' && assessment.accepted)
        replayed = await replayProof(root, { problem, heartbeats: budget, exportFile }, { timeoutMs: FINAL_TIMEOUT_MS });
    } finally { await rm(copy, { force: true }); await rm(output, { recursive: true, force: true }); }
    if (!checks.at(-1).accepted) break;
  }
  const modelsAfter = await assertModelImports(root, problem.imports);
  const modelsUnchanged = JSON.stringify(models.map(m => m.sha256)) === JSON.stringify(modelsAfter.map(m => m.sha256));
  const reason = checks.at(-1).accepted ? replayed?.reason ?? null : checks.at(-1).reason;
  const verified = checks.length === 2 && checks.every(c => c.accepted) && replayed?.accepted === true && modelsUnchanged;
  // Advice about the statement, asked only after the verdict. It cannot change the verdict.
  const statementCheck = verified && replayed.modelConstants.length ? await inspectStatement(root, problem, { scratchFile }) : null;
  const known = replayWarnings(replayed);
  const warnings = [...known, ...statementWarnings(statementCheck, known)];
  const receipt = {
    schemaVersion: 1, tool: 'fva_verify', toolVersion: TOOL_VERSION, status: verified ? 'VERIFIED' : UNAVAILABLE_REASONS.includes(reason) ? 'UNAVAILABLE' : 'REJECTED',
    ...(UNAVAILABLE_REASONS.includes(reason) ? { unavailable: `Lean did not judge this proof: ${checks.at(-1).errors[0] ?? replayed?.detail ?? reason}. This says nothing about the proof. ${reason === 'timeout'
      ? 'Import fewer modules, split the proof, or free some memory, then verify again.' : 'Run fva_doctor.'}` } : {}),
    id: problem.id, statement: problem.statement, statementHash: guard.statementHash, sourceHash: guard.sourceHash,
    // Explicit digest roles. sourceHash above is kept for older readers and is
    // the proof file digest. A proof about a model never names program bytes.
    proofSourceSha256: guard.proofSourceSha256, programSourceSha256: null, statementLinkage: linkage,
    imports: problem.imports, opens: problem.opens, heartbeats: budget, checks, replay: replayed, modelsUnchanged,
    // oleanSha256 is the compiled file the kernel check loaded, built from the source with this sha256.
    models: models.map(m => ({ module: m.module, path: m.path, sha256: m.sha256,
      oleanSha256: replayed?.artifacts.find(a => a.module === m.module)?.oleanSha256 ?? null, reviewed: false })),
    warnings, statementCheck,
    role,
    ...(role === 'counterexample' ? { evidence: 'model-only',
      evidenceNote: 'This proves a counterexample about the model. It is not a confirmed defect until the real code shows the same wrong decision with a harmless input. Record the finding with fva_record_finding.' } : {}),
    trust: 'The kernel checked this proof about the models listed. A person must still review that each model matches the real code.',
    verifiedAt: new Date().toISOString(),
  };
  // Seal a VERIFIED proof into the evidence ledger, so a finding can cite it by ID.
  if (verified) {
    try {
      const { makeEvidence } = await import('./evidence.mjs');
      const { openLedger } = await import('./ledger.mjs');
      const axioms = [...replayed.axioms].sort();
      const record = makeEvidence({ predicateType: 'fva.proof', producer: { tool: 'fva_verify', toolVersion: TOOL_VERSION },
        confidence: 'inferred', payload: { receiptId: path.basename(receiptDir), status: receipt.status, role, id: problem.id,
          statement: problem.statement, statementHash: guard.statementHash, sourceHash: guard.sourceHash,
          proofSourceSha256: guard.proofSourceSha256, programSourceSha256: null,
          models: receipt.models.map(m => ({ module: m.module, sha256: m.sha256, oleanSha256: m.oleanSha256 })), axioms,
          modelConstants: replayed.modelConstants, overrides: replayed.overrides,
          // Each true value rests on a proof that Lean found. null means that the check gave no answer.
          vacuous: replayed.vacuous || statementCheck?.contradiction === true, independent: statementCheck?.independent ?? null,
          validationPolicy: FINAL_VALIDATION_POLICY, isolation: replayed.isolation },
        coverage: { complete: true, scope: 'this theorem about the models listed' },
        limitations: [role === 'counterexample' ? 'A counterexample about the model, not yet about the real code.' : 'A property of the model.', ...warnings] });
      await (await openLedger(root, { create: true })).append(record);
      receipt.evidenceId = record.evidenceId;
    } catch (error) { receipt.ledgerError = error.message; }
  }
  await writeFile(path.join(receiptDir, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
  // The manifest lets anyone recheck the proof later with: node formal/src/cli.mjs verify problem.json <id>.lean
  await writeFile(path.join(receiptDir, 'problem.json'), JSON.stringify({ id: problem.id, statement: problem.statement,
    imports: problem.imports, opens: problem.opens, statementSha256: guard.statementHash }, null, 2) + '\n');
  let exported = null;
  if (exportDir !== undefined) {
    const destination = path.join(exportDir, problem.id);
    await mkdir(path.join(destination, 'models'), { recursive: true });
    await cp(receiptDir, destination, { recursive: true, force: true });
    for (const model of models) await cp(path.join(root, model.path), path.join(destination, 'models', path.basename(model.path)), { force: true });
    exported = destination;
  }
  return { ...receipt, proofFile: path.relative(root, proofFile), receiptFile: path.relative(root, path.join(receiptDir, 'receipt.json')), exported };
}

const SHA256_HEX = /^[0-9a-f]{64}$/u;
const digestField = (receipt, key) => {
  if (!Object.hasOwn(receipt, key)) return undefined;
  const value = receipt[key];
  if (typeof value !== 'string' || !SHA256_HEX.test(value)) throw new GuardError(`receipt ${key} must be 64 lowercase hex digits`);
  return value;
};

/**
 * Read the digest roles of a legacy or current proof receipt without running
 * anything. The legacy `sourceHash` is the digest of the generated Lean proof
 * file and maps to `proofSourceSha256` only. `programSourceSha256` names actual
 * application bytes; an fva_verify receipt is a proof about a model, so it can
 * carry neither a program digest nor an implementation claim. Every statement
 * digest spelling present must agree with the exact statement bytes.
 */
export function readProofDigests(receipt) {
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) throw new GuardError('receipt must be a JSON object');
  if (Object.hasOwn(receipt, 'tool') && receipt.tool !== 'fva_verify') throw new GuardError('not an fva_verify proof receipt');
  const legacy = digestField(receipt, 'sourceHash');
  const explicit = digestField(receipt, 'proofSourceSha256');
  if (legacy !== undefined && explicit !== undefined && legacy !== explicit)
    throw new GuardError('receipt sourceHash and proofSourceSha256 disagree');
  const proofSourceSha256 = explicit ?? legacy ?? null;
  if (Object.hasOwn(receipt, 'programSourceSha256') && receipt.programSourceSha256 !== null) {
    const program = digestField(receipt, 'programSourceSha256');
    if (program === proofSourceSha256) throw new GuardError('receipt names proof file bytes as program source bytes');
    throw new GuardError('a proof about a model cannot carry a program source digest');
  }
  if (Object.hasOwn(receipt, 'implementationClaim') && receipt.implementationClaim !== false)
    throw new GuardError('a proof about a model cannot claim the implementation');
  let statementSha256 = null;
  const statementKeys = ['statementHash', 'statementSha256'].filter(key => Object.hasOwn(receipt, key));
  for (const key of statementKeys) {
    const value = digestField(receipt, key);
    if (statementSha256 !== null && value !== statementSha256) throw new GuardError('receipt statement digests disagree');
    statementSha256 = value;
  }
  if (typeof receipt.statement === 'string' && statementSha256 !== null && sha256(receipt.statement) !== statementSha256)
    throw new GuardError('receipt statement digest does not match the statement bytes');
  return Object.freeze({
    proofSourceSha256, programSourceSha256: null, statementSha256,
    statementLinkage: statementSha256 === null ? 'unknown' : 'bound',
    scope: 'model', implementationClaim: false,
    legacyFieldsOnly: explicit === undefined && legacy !== undefined,
  });
}

/** Run the built-in bounded search. It needs no model account and solves easy goals. */
export async function solve({ problem: input, maxCompilerCalls = 48, timeoutMs = 240000 }, { root = PROJECT_ROOT } = {}) {
  const { solveTheorem } = await import('./engine.mjs');
  const { deterministicProposer, modelProposer } = await import('./proposers.mjs');
  const problem = validateProblem(input);
  await assertModelImports(root, problem.imports);
  // Ask which model definitions the goal needs. Without a model, or without an answer, the search is the plain one.
  const usesModel = problem.imports.some(name => name.startsWith('FormalVerify.'));
  const statementCheck = usesModel ? await inspectStatement(root, problem, { scratchFile }) : null;
  const definitions = statementCheck?.definitions ?? [];
  const proposer = definitions.length ? modelProposer(definitions) : deterministicProposer;
  const outputDir = path.join(root, '.fva', 'runs', `mcp-${problem.id}-${randomUUID()}`);
  const result = await solveTheorem(problem, { projectRoot: root, outputDir, proposer,
    maxCompilerCalls, theoremTimeoutMs: timeoutMs, heartbeats: DEFAULT_HEARTBEATS });
  let proof = null;
  if (result.status === 'SOLVED') {
    const text = await readFile(path.resolve(root, result.proofFile), 'utf8');
    const prefix = sourcePrefix(problem, DEFAULT_HEARTBEATS);
    proof = text.slice(prefix.length).replace(/\n\n#fva_audit [^\n]+\n$/u, '').split('\n').map(x => x.slice(2)).join('\n');
  }
  return { status: result.status, id: problem.id, failure: result.failure?.reason ?? result.failure ?? null, proof,
    compilerCalls: result.metrics.compilerCalls, policy: proposer.policy, warnings: statementWarnings(statementCheck), runDirectory: path.relative(root, outputDir),
    next: proof ? 'The search passed the final gate. Call fva_verify with this proof to record a receipt.'
      : 'The bounded search failed. That says nothing about truth. Write the proof yourself with fva_check.' };
}

/** Record a security finding and run the filing gate on it. Receipts are resolved against exportDir. */
export async function recordFinding({ finding, exportDir }, { root = PROJECT_ROOT } = {}) {
  if (typeof exportDir !== 'string' || !path.isAbsolute(exportDir)) throw new GuardError('exportDir must be an absolute path');
  if (finding?.schemaVersion === 2) return recordFindingV2({ finding, exportDir }, { root });
  const { gateFinding } = await import('./findings.mjs');
  const result = await gateFinding(finding, { baseDir: exportDir });
  const directory = path.join(exportDir, 'findings');
  await mkdir(directory, { recursive: true });
  const file = path.join(directory, `${result.finding.id}.json`);
  await writeFile(file, JSON.stringify({ ...result, gatedAt: new Date().toISOString(), toolVersion: TOOL_VERSION }, null, 2) + '\n');
  return { ...result, file: path.relative(exportDir, file),
    next: `Held as ${result.classification}. Fix what the reasons name, or report it as what it is (hardening, documentation, configuration note), not as a vulnerability.` };
}

/** Gate a version-2 finding against the ledger and store the result with copies of its evidence. */
async function recordFindingV2({ finding, exportDir }, { root }) {
  const { gateFindingV2 } = await import('./claims.mjs');
  const { openLedger } = await import('./ledger.mjs');
  const ledger = await openLedger(root, { create: true });
  const result = await gateFindingV2(finding, ledger);
  const cited = Object.values(result.claims).flatMap(c => c.evidence.map(e => e.id));
  await ledger.exportTo(exportDir, cited);
  const directory = path.join(exportDir, 'findings');
  await mkdir(directory, { recursive: true });
  const file = path.join(directory, `${result.id}.json`);
  await writeFile(file, JSON.stringify({ ...result, gatedAt: new Date().toISOString(), toolVersion: TOOL_VERSION }, null, 2) + '\n');
  return { ...result, file: path.relative(exportDir, file),
    next: result.fileableAs ? `Ready for a person to review as a ${result.fileableAs}. Show them every line of humanReview. They decide whether to report it.`
      : result.tier === 'NOT-ESTABLISHED' ? 'Not established yet. Add the evidence the reasons name.'
      : `A ${result.tier.toLowerCase()} finding that is not ready to report yet. Add what the readiness list names.` };
}

async function record(root, evidence) {
  const { openLedger } = await import('./ledger.mjs');
  await (await openLedger(root, { create: true })).append(evidence);
  return { status: 'RECORDED', evidenceId: evidence.evidenceId, predicateType: evidence.predicateType,
    confidence: evidence.confidence, payload: evidence.payload, coverage: evidence.coverage, limitations: evidence.limitations };
}

/** Cite lines of a real file, optionally linking a model definition to them. */
export async function citeSourceTool(args, { root = PROJECT_ROOT } = {}) {
  const { citeSource } = await import('./sources.mjs');
  return record(root, await citeSource(args, { fvaRoot: root }));
}

/** Search a declared corpus for prior reports and record what was covered. */
export async function searchPriorArtTool(args, { root = PROJECT_ROOT } = {}) {
  const { searchPriorArt } = await import('./sources.mjs');
  return record(root, await searchPriorArt(args));
}

/** Record a reviewer's verdict on one claim of a finding. A contradiction blocks the claim. */
export async function recordReview({ findingId, claim, stance, reason, citations = [], disputes, reviewer }, { root = PROJECT_ROOT } = {}) {
  const { CLAIMS } = await import('./claims.mjs');
  const { makeEvidence } = await import('./evidence.mjs');
  const { openLedger } = await import('./ledger.mjs');
  if (typeof findingId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(findingId)) throw new GuardError('findingId must name the finding');
  if (!CLAIMS.includes(claim)) throw new GuardError(`claim must be one of: ${CLAIMS.join(', ')}`);
  if (!['supports', 'contradicts'].includes(stance)) throw new GuardError('stance must be supports or contradicts');
  if (typeof reason !== 'string' || reason.trim().length < 10) throw new GuardError('reason must explain the verdict');
  if (typeof reviewer !== 'string' || !reviewer.trim()) throw new GuardError('reviewer must name the reviewing agent or person');
  if (!Array.isArray(citations) || (stance === 'contradicts' && !citations.length))
    throw new GuardError('a contradiction must cite at least one evidence record, for example a source citation');
  // The dispute follows the evidence, so the same evidence under another finding ID stays disputed.
  if (stance === 'contradicts' && !Array.isArray(disputes))
    throw new GuardError('a contradiction must list in disputes the evidence IDs that the finding cites for this claim ([] only if it cites none)');
  const ledger = await openLedger(root, { create: true });
  for (const [label, list] of [['citation', citations], ['disputed evidence', disputes ?? []]]) for (const id of list) {
    const got = await ledger.get(id);
    if (!got.ok) throw new GuardError(`${label} ${id}: ${got.reason}`);
  }
  return record(root, makeEvidence({ predicateType: 'fva.review', producer: { tool: 'fva_record_review', toolVersion: TOOL_VERSION },
    confidence: 'inferred', claimRef: `${findingId}#${claim}`, stance,
    payload: { reviewer: reviewer.trim(), reason: reason.trim(), citations, ...(disputes?.length ? { disputes } : {}) },
    limitations: ['A reviewer\'s judgement. It can block a claim; it can never satisfy one.'] }));
}

/** Read one sealed record, or verify the whole ledger. */
export async function ledgerTool({ evidenceId } = {}, { root = PROJECT_ROOT } = {}) {
  const { openLedger } = await import('./ledger.mjs');
  const ledger = await openLedger(root, { create: true });
  if (evidenceId === undefined) {
    const result = await ledger.verify();
    return { status: result.ok ? 'INTACT' : 'DAMAGED', ...result };
  }
  const got = await ledger.get(evidenceId);
  return got.ok ? { status: 'FOUND', record: got.record, seq: got.entry.seq } : { status: 'NOT_VALID', reason: got.reason };
}

export { sha256 };
