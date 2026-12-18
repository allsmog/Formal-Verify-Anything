// Live Lean proof search experiment (FVA-043/044/045/061).
//
// Runs actual Lean (`lake env lean --json` by default) on the fixed theorems in
// live-lean-core.mjs. Every exploratory check, repair check and both fresh
// final checks are separate processes and are charged to the arm's budget.
// The admission rule is identical in every arm. Proposals come only from the
// fixed lists, the deterministic prefix and local dependency-scoped lookup;
// no external proposer or network service is involved.
import { spawn } from 'node:child_process';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  ADMISSION_POLICY, ALLOWED_AXIOMS, DETERMINISTIC_PREFIX, FALLBACK_TACTICS, FINAL_FRESH_CHECKS, LINT_REPAIR_POLICY, LIVE_SCHEMA,
  ReuseCache, THEOREMS, THEORY, assessCheck, baselineOrder, buildPreludeSource, buildSource, deterministicMatch, digest,
  guardTactic, lemmaProposals, parseLeanOutput, planLintRepair, prefixOrder, reportedAxioms, retrieveLemmas, sha256, visibleLemmas,
} from './live-lean-core.mjs';

export const DEFAULT_BUDGET = 8;
export const DEFAULT_TIMEOUT_MS = 20_000;
export const DEFAULT_DEADLINE_MS = 600_000;
export const PHASES = Object.freeze(['arms', 'retrieval', 'reuse']);
const OUTPUT_CAP = 4 * 1024 * 1024;
const MESSAGE_CAP = 2000;

/** Run one process with a hard timeout. The whole process group is killed on timeout. */
export function runProcess(command, args, { cwd, timeoutMs }) {
  return new Promise(resolve => {
    const started = performance.now();
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let timer = null;
    let child = null;
    const finish = result => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ ...result, stdout, stderr, timedOut, ms: performance.now() - started });
    };
    try {
      child = spawn(command, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], env: Object.fromEntries(['HOME','PATH','ELAN_HOME','LEAN_SYSROOT','TMPDIR','XDG_CACHE_HOME','MATHLIB_CACHE_DIR']
        .filter(k=>process.env[k]).map(k=>[k,process.env[k]])), detached: process.platform !== 'win32' });
    } catch (error) {
      finish({ exitCode: null, signal: null, spawnError: error.message });
      return;
    }
    timer = setTimeout(() => {
      timedOut = true;
      try {
        if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch { child.kill('SIGKILL'); }
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { if (stdout.length < OUTPUT_CAP) stdout += chunk; });
    child.stderr.on('data', chunk => { if (stderr.length < OUTPUT_CAP) stderr += chunk; });
    child.on('error', error => finish({ exitCode: null, signal: null, spawnError: error.message }));
    child.on('close', (exitCode, signal) => finish({ exitCode, signal, spawnError: null }));
  });
}

const safeLabel = label => label.replace(/[^A-Za-z0-9_.-]+/gu, '_').slice(0, 80);

/** Real executor: writes each source to the scratch directory and runs Lean on it in a fresh process. */
export function createLeanExecutor({ projectRoot, scratchDir, runner = 'lake', lake = 'lake', lean = 'lean', timeoutMs = DEFAULT_TIMEOUT_MS }) {
  if (!['lake', 'lean'].includes(runner)) throw new TypeError(`Unknown runner ${runner}`);
  const [command, prefix] = runner === 'lake' ? [lake, ['env', 'lean']] : [lean, []];
  let seq = 0;
  return {
    description: runner === 'lake' ? 'lake env lean --json' : 'lean --json',
    async check(source, label) {
      seq += 1;
      const file = path.join(scratchDir, `${String(seq).padStart(4, '0')}-${safeLabel(label)}.lean`);
      await writeFile(file, source, {encoding:'utf8', flag:'wx', mode:0o600});
      const result = await runProcess(command, [...prefix, '--json', file], { cwd: projectRoot, timeoutMs });
      return { ...result, file: path.basename(file) };
    },
    version: () => runProcess(command, [...prefix, '--version'], { cwd: projectRoot, timeoutMs }),
  };
}

async function readOptional(file) {
  try { return await readFile(file, 'utf8'); } catch { return null; }
}

/** Pinned identities read from the project and the toolchain actually invoked. */
export async function collectIdentity({ projectRoot, executor, options = {} }) {
  const toolchain = (await readOptional(path.join(projectRoot, 'lean-toolchain')))?.trim() ?? null;
  const manifest = await readOptional(path.join(projectRoot, 'lake-manifest.json'));
  const lakefile = (await readOptional(path.join(projectRoot, 'lakefile.toml'))) ?? (await readOptional(path.join(projectRoot, 'lakefile.lean')));
  const version = await executor.version();
  const leanVersion = version.exitCode === 0 && !version.timedOut ? version.stdout.trim() || null : null;
  const root = await realpath(projectRoot);
  const manifestSha256 = manifest === null ? null : sha256(manifest);
  const lakefileSha256 = lakefile === null ? null : sha256(lakefile);
  return {
    executor: executor.description ?? null,
    toolchain, leanVersion, manifestSha256, lakefileSha256,
    versionCheck: { exitCode: version.exitCode ?? null, timedOut: Boolean(version.timedOut), ms: version.ms ?? null,
      spawnError: version.spawnError ?? null, stderr: (version.stderr ?? '').slice(0, MESSAGE_CAP) },
    projectIdentity: digest({ root: sha256(root), toolchain, manifestSha256, lakefileSha256 }),
    importDigest: digest({ imports: ['Init'], toolchain, leanVersion, manifestSha256 }),
    options,
  };
}

const clip = d => ({ ...d, message: d.message.length > MESSAGE_CAP ? `${d.message.slice(0, MESSAGE_CAP)}...` : d.message });

function createContext({ executor, clock, deadlineAt }) {
  const attempts = [];
  return {
    attempts,
    clock,
    expired: () => clock() >= deadlineAt,
    async run({ phase, arm, job, kind, origin, tactic, source, name }) {
      const run = await executor.check(source, `${phase}-${arm}-${job}-${kind}`);
      const diagnostics = parseLeanOutput(run.stdout ?? '', run.stderr ?? '');
      const admission = assessCheck({ name, exitCode: run.exitCode, timedOut: run.timedOut, spawnError: run.spawnError, diagnostics });
      const record = {
        seq: attempts.length + 1, phase, arm, job, kind, origin, tactic: tactic ?? null,
        sourceFile: run.file ?? null, sourceSha256: sha256(source), exitCode: run.exitCode ?? null, signal: run.signal ?? null,
        timedOut: Boolean(run.timedOut), spawnError: run.spawnError ?? null, ms: run.ms ?? null,
        diagnostics: diagnostics.map(clip), stderr: (run.stderr ?? '').slice(0, MESSAGE_CAP), admission,
      };
      attempts.push(record);
      return { record, diagnostics, admission };
    },
    check({ phase, arm, job, tactic, origin, prelude, kind }) {
      return this.run({ phase, arm, job: job.id, kind, origin, tactic, source: buildSource({ job, tactic, prelude }), name: job.name });
    },
  };
}

/**
 * Search one job within `budget` Lean calls. Failed exploratory checks, repair
 * checks and both fresh final checks are charged. A candidate is solved only
 * when both final checks pass the fixed admission rule.
 */
export async function searchJob({ ctx, phase, arm, job, proposals, budget, prelude = [], repair = false }) {
  const started = ctx.clock();
  const summary = {
    phase, arm, job: job.id, solved: false, leanCalls: 0, failedCalls: 0, finalCalls: 0, guardRejections: 0,
    repairs: [], admittedTactic: null, admittedOrigin: null, premise: null, callsToSolve: null,
    stop: 'proposals_exhausted', ms: 0,
  };
  const charge = admitted => { summary.leanCalls += 1; if (!admitted) summary.failedCalls += 1; };
  const finalChecks = async (tactic, origin) => {
    if (budget - summary.leanCalls < FINAL_FRESH_CHECKS) return { admitted: false, reason: 'final_budget' };
    for (let i = 1; i <= FINAL_FRESH_CHECKS; i++) {
      const { admission } = await ctx.check({ phase, arm, job, tactic, origin, prelude, kind: `final${i}` });
      charge(admission.admitted);
      summary.finalCalls += 1;
      if (!admission.admitted) return { admitted: false, reason: admission.reason };
    }
    return { admitted: true, reason: null };
  };

  for (const proposal of proposals) {
    if (summary.leanCalls >= budget) { summary.stop = 'budget'; break; }
    if (ctx.expired()) { summary.stop = 'deadline'; break; }
    const guard = guardTactic(proposal.tactic);
    if (!guard.ok) { summary.guardRejections += 1; continue; }
    const explored = await ctx.check({ phase, arm, job, tactic: proposal.tactic, origin: proposal.origin, prelude, kind: 'explore' });
    charge(explored.admission.admitted);
    let candidate = explored.admission.admitted ? proposal.tactic : null;
    let origin = proposal.origin;
    if (!candidate && repair && explored.admission.reason === 'warning') {
      const plan = planLintRepair({ job, tactic: proposal.tactic, diagnostics: explored.diagnostics, prelude });
      const entry = { proposal: proposal.tactic, status: plan.status, reason: plan.reason, edits: plan.edits ?? [] };
      summary.repairs.push(entry);
      if (plan.status === 'PLANNED') {
        entry.repairedTactic = plan.tactic;
        entry.supersedesSourceSha256 = plan.supersedes;
        entry.sourceSha256 = plan.sourceSha256;
        entry.statementSha256 = plan.statementSha256;
        if (summary.leanCalls >= budget) entry.checked = 'budget';
        else {
          const checked = await ctx.check({ phase, arm, job, tactic: plan.tactic, origin: 'repair', prelude, kind: 'repair' });
          charge(checked.admission.admitted);
          entry.checked = checked.admission.admitted ? 'admitted' : checked.admission.reason;
          if (checked.admission.admitted) { candidate = plan.tactic; origin = 'repair'; }
        }
      }
    }
    if (!candidate) continue;
    const final = await finalChecks(candidate, origin);
    if (final.admitted) {
      Object.assign(summary, { solved: true, admittedTactic: candidate, admittedOrigin: origin, premise: proposal.premise ?? null,
        callsToSolve: summary.leanCalls, stop: 'solved' });
      break;
    }
    summary.finalRejected = final.reason;
    if (final.reason === 'final_budget') { summary.stop = 'budget'; break; }
  }
  summary.ms = ctx.clock() - started;
  return summary;
}

/** Totals per phase and arm. Budgets are matched, so solved counts compare at equal call limits. */
export function summarizeArms(results) {
  const groups = new Map();
  for (const r of results) {
    const key = `${r.phase}/${r.arm}`;
    const g = groups.get(key) ?? { phase: r.phase, arm: r.arm, jobs: 0, solved: 0, leanCalls: 0, failedCalls: 0, finalCalls: 0,
      guardRejections: 0, repairsPlanned: 0, repairsAdmitted: 0, ms: 0 };
    g.jobs += 1;
    g.solved += r.solved ? 1 : 0;
    g.leanCalls += r.leanCalls;
    g.failedCalls += r.failedCalls;
    g.finalCalls += r.finalCalls;
    g.guardRejections += r.guardRejections;
    g.repairsPlanned += r.repairs.filter(x => x.status === 'PLANNED').length;
    g.repairsAdmitted += r.repairs.filter(x => x.checked === 'admitted').length;
    g.ms += r.ms;
    groups.set(key, g);
  }
  return [...groups.values()];
}

const rotate = (list, n) => list.map((_, i) => list[(i + n) % list.length]);

async function armsPhase({ ctx, theorems, budget, prefix }) {
  const arms = [
    { arm: 'baseline', order: job => baselineOrder(job.proposals), repair: false },
    { arm: 'prefix', order: job => prefixOrder(job.proposals, prefix), repair: false },
    { arm: 'baseline_lint_repair', order: job => baselineOrder(job.proposals), repair: true },
  ];
  const results = [];
  for (const [index, job] of theorems.entries()) {
    // Rotate arm order per job so warm file-system caches do not always favour one arm.
    for (const def of rotate(arms, index)) {
      if (ctx.expired()) break;
      results.push(await searchJob({ ctx, phase: 'arms', arm: def.arm, job, proposals: def.order(job), budget, repair: def.repair }));
    }
  }
  return { prefix: [...prefix], results, summary: summarizeArms(results) };
}

async function retrievalPhase({ ctx, theory, budget, k, clock }) {
  const lemmas = theory.filter(entry => entry.kind === 'lemma');
  const prelude = await ctx.run({ phase: 'retrieval', arm: 'prelude', job: 'prelude', kind: 'prelude', origin: 'fixture',
    source: buildPreludeSource(lemmas), name: lemmas[0]?.name ?? '' });
  const preludeErrors = prelude.diagnostics.filter(d => d.severity === 'error' || d.severity === 'warning').length;
  const lemmaAxioms = Object.fromEntries(lemmas.map(lemma => [lemma.name, reportedAxioms(prelude.diagnostics, lemma.name)]));
  const preludeOk = !prelude.record.timedOut && !prelude.record.spawnError && preludeErrors === 0 &&
    Object.values(lemmaAxioms).every(axioms => axioms !== null && axioms.every(a => ALLOWED_AXIOMS.includes(a)));
  const lookups = [];
  const results = [];
  for (const target of theory.filter(entry => entry.kind === 'target')) {
    if (ctx.expired()) break;
    const visible = visibleLemmas(theory, target.name);
    const visibleNames = new Set(visible.map(lemma => lemma.name));
    const future = lemmas.filter(lemma => !visibleNames.has(lemma.name)).map(lemma => lemma.name);
    let t = clock();
    const matched = deterministicMatch(target, visible);
    const matchMs = clock() - t;
    t = clock();
    const retrieved = retrieveLemmas(target, visible, k);
    const retrievalMs = clock() - t;
    const premises = [...matched, ...retrieved.map(item => item.name)];
    const futureLeak = premises.filter(name => !visibleNames.has(name));
    if (futureLeak.length) throw new Error(`Retrieval proposed a declaration not visible before ${target.name}: ${futureLeak.join(', ')}`);
    lookups.push({ target: target.id, visible: [...visibleNames], futureExcluded: future, deterministicMatch: matched, matchMs,
      retrieved, retrievalMs });
    const fallback = FALLBACK_TACTICS.map(tactic => ({ tactic, origin: 'fallback' }));
    const arms = [
      { arm: 'tactics_only', proposals: fallback },
      { arm: 'deterministic_match', proposals: [...lemmaProposals(matched, 'match'), ...fallback] },
      { arm: 'retrieval', proposals: [...lemmaProposals(retrieved.map(item => item.name), 'retrieval'), ...fallback] },
    ];
    for (const def of arms)
      results.push(await searchJob({ ctx, phase: 'retrieval', arm: def.arm, job: target, proposals: def.proposals, budget, prelude: visible }));
  }
  const solvedBy = arm => new Set(results.filter(r => r.arm === arm && r.solved).map(r => r.job));
  const retrievalSolved = solvedBy('retrieval');
  const hits = results.filter(r => r.arm === 'retrieval' && r.premise !== null).length;
  return {
    k, prelude: { ok: preludeOk, seq: prelude.record.seq, lemmaAxioms }, lookups, results, summary: summarizeArms(results),
    premiseHits: hits, retrievalOnlySolved: [...retrievalSolved].filter(id => !solvedBy('tactics_only').has(id)),
  };
}

async function reusePhase({ ctx, identity, armResults, theorems, clock }) {
  const cache = new ReuseCache(identity.projectIdentity);
  const otherProject = digest({ syntheticOtherProject: identity.projectIdentity });
  const records = [];
  for (const result of armResults.filter(r => r.arm === 'baseline' && r.solved)) {
    if (ctx.expired()) break;
    const job = theorems.find(item => item.id === result.job);
    const source = buildSource({ job, tactic: result.admittedTactic });
    const partition = { projectIdentity: identity.projectIdentity, jobId: job.id, toolchain: identity.toolchain,
      importDigest: identity.importDigest, options: identity.options, sourceSha256: sha256(source) };
    const compute = async () => {
      const { record, admission } = await ctx.check({ phase: 'reuse', arm: 'reuse', job, tactic: result.admittedTactic, origin: 'reuse', kind: 'explore' });
      return { completed: !record.timedOut && !record.spawnError, admitted: admission.admitted, reason: admission.reason, seq: record.seq, leanMs: record.ms };
    };
    const t0 = clock();
    const cold = await cache.lookup(partition, compute, clock);
    const coldMs = clock() - t0;
    const t1 = clock();
    const warm = await cache.lookup(partition, compute, clock);
    const warmMs = clock() - t1;
    let crossProject = 'served';
    try { cache.peek({ ...partition, projectIdentity: otherProject }); } catch { crossProject = 'refused'; }
    const otherCache = new ReuseCache(otherProject);
    const otherProjectHit = otherCache.peek({ ...partition, projectIdentity: otherProject });
    records.push({ job: job.id, sourceSha256: partition.sourceSha256, cold: { reused: cold.reused, ms: coldMs, leanSeq: cold.seq ?? null },
      warm: { reused: warm.reused, ms: warmMs }, crossProject, otherProjectHit });
  }
  return {
    note: 'Cached exploratory results are a performance hint only. Admission always used fresh final checks.',
    partitionFields: ['projectIdentity', 'jobId', 'toolchain', 'importDigest', 'options', 'sourceSha256'],
    records, log: cache.log,
    coldMsTotal: records.reduce((sum, r) => sum + r.cold.ms, 0),
    warmMsTotal: records.reduce((sum, r) => sum + r.warm.ms, 0),
  };
}

/** Run the selected phases and return the full evidence object. */
export async function runLiveExperiment({
  executor, projectRoot, theorems = THEOREMS, theory = THEORY, budget = DEFAULT_BUDGET, deadlineMs = DEFAULT_DEADLINE_MS,
  phases = PHASES, prefix = DETERMINISTIC_PREFIX, retrievalK = 2, clock = () => performance.now(), identity = null, options = {},
}) {
  if (!Number.isSafeInteger(budget) || budget < FINAL_FRESH_CHECKS + 1) throw new RangeError(`Budget must be an integer of at least ${FINAL_FRESH_CHECKS + 1}`);
  const unknown = phases.filter(phase => !PHASES.includes(phase));
  if (unknown.length) throw new RangeError(`Unknown phases: ${unknown.join(', ')}`);
  const started = clock();
  const ctx = createContext({ executor, clock, deadlineAt: started + deadlineMs });
  const pinned = identity ?? await collectIdentity({ projectRoot, executor, options });
  const evidence = {
    schema: LIVE_SCHEMA, startedAt: new Date().toISOString(), status: 'running',
    policy: { admission: ADMISSION_POLICY, lintRepair: LINT_REPAIR_POLICY, allowedAxioms: [...ALLOWED_AXIOMS],
      finalFreshChecks: FINAL_FRESH_CHECKS, budgetPerJob: budget, deadlineMs, externalProposers: false },
    identity: pinned, phases: [...phases], arms: null, retrieval: null, reuse: null, attempts: ctx.attempts,
  };
  if (pinned.leanVersion === null) {
    evidence.status = 'lean_unavailable';
    return evidence;
  }
  if (phases.includes('arms')) evidence.arms = await armsPhase({ ctx, theorems, budget, prefix });
  if (phases.includes('retrieval')) evidence.retrieval = await retrievalPhase({ ctx, theory, budget, k: retrievalK, clock });
  if (phases.includes('reuse')) evidence.reuse = await reusePhase({ ctx, identity: pinned, armResults: evidence.arms?.results ?? [], theorems, clock });
  evidence.totalLeanCalls = ctx.attempts.length;
  evidence.elapsedMs = clock() - started;
  evidence.status = ctx.expired() ? 'deadline_reached' : 'completed';
  evidence.finishedAt = new Date().toISOString();
  return evidence;
}

export async function writeEvidence(file, evidence) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(evidence, null, 2)}\n`, {encoding:'utf8', flag:'wx', mode:0o600});
}

/** Short human-readable table of the arm summaries. */
export function formatSummary(evidence) {
  const lines = [`status: ${evidence.status}`, `lean: ${evidence.identity?.leanVersion ?? 'unavailable'}`, `toolchain: ${evidence.identity?.toolchain ?? 'unknown'}`];
  const rows = [...(evidence.arms?.summary ?? []), ...(evidence.retrieval?.summary ?? [])];
  if (rows.length) lines.push('phase/arm                         solved  calls  failed  final  repairs  ms');
  for (const row of rows)
    lines.push(`${`${row.phase}/${row.arm}`.padEnd(34)}${`${row.solved}/${row.jobs}`.padEnd(8)}${String(row.leanCalls).padEnd(7)}${String(row.failedCalls).padEnd(8)}${String(row.finalCalls).padEnd(7)}${`${row.repairsAdmitted}/${row.repairsPlanned}`.padEnd(9)}${Math.round(row.ms)}`);
  if (evidence.retrieval) lines.push(`retrieval prelude ok: ${evidence.retrieval.prelude.ok}; premise hits: ${evidence.retrieval.premiseHits}`);
  if (evidence.reuse) lines.push(`reuse: ${evidence.reuse.records.length} jobs, cold ${Math.round(evidence.reuse.coldMsTotal)} ms, warm ${evidence.reuse.warmMsTotal.toFixed(2)} ms`);
  lines.push(`lean calls: ${evidence.totalLeanCalls ?? 0}`);
  return lines.join('\n');
}
