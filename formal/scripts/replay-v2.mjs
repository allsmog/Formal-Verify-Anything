#!/usr/bin/env node
// Recheck every archived v2 success through the portable bundle and trusted
// replay path (FVA-032). Inputs are only the repository's pinned holdout,
// execution profiles, report and retained proof files. No proposer, model,
// network client or prior compiled artifact is used. Every recorded success is
// attempted and every non-pass keeps an explicit reason.
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadHoldout } from '../../benchmarks/v2/suite.mjs';
import { GuardError } from '../src/guard.mjs';
import { LeanProviderError, sha256Hex } from '../src/providers/lean.mjs';
import { BundleError, exportLeanBundle } from '../src/receipts/lean-bundle.mjs';
import { REPLAY_LIMITATIONS, replayLeanBundle } from '../src/receipts/lean-replay.mjs';
import { isMain } from '../src/main.mjs';

export const PROJECT_ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const V2_REPORT_FILE = 'benchmarks/v2/results.json';
export const V2_RUN_ID = '2026-11-25T17-54-58-148Z-paired-24-b529a43c';
export const V2_EXPECTED_SUCCESSES = 28;
export const V2_HEARTBEATS = 200_000;
export const V2_SUMMARY_SCHEMA = 'fva.v2-replay-summary/1';
const STATUSES = ['VERIFIED', 'REJECTED', 'REFUSED', 'UNAVAILABLE'];

function artifactPath(projectRoot, filename, requiredPrefix) {
  if (typeof filename !== 'string' || path.isAbsolute(filename)) return null;
  const absolute = path.resolve(projectRoot, filename);
  const relative = path.relative(projectRoot, absolute).split(path.sep).join('/');
  return relative === filename && relative.startsWith(requiredPrefix) && !relative.includes('..') ? absolute : null;
}

const summarizeCheck = (check, keepOutput) => ({
  index: check.index, kind: check.kind, accepted: check.accepted, reason: check.reason, exitCode: check.exitCode,
  timedOut: check.timedOut, elapsedMs: check.elapsedMs, axioms: check.audit?.axioms ?? null,
  ...(keepOutput ? { stdout: check.stdout, stderr: check.stderr } : {}),
});

async function replayRow(row, context) {
  const { projectRoot, runId, problems, compile, lake, timeoutMs, scratchParent, budgetMs } = context;
  const entry = { method: row.method, id: row.id, proofFile: row.proofFile ?? null };
  const done = (status, reason, extra = {}) => ({ ...entry, status, reason, ...extra });
  const file = artifactPath(projectRoot, row.proofFile, `benchmarks/v2/runs/${runId}/${row.method}/${row.id}/`);
  if (!file) return done('REFUSED', 'artifact_path_rejected');
  let source;
  try { source = await readFile(file, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return done('UNAVAILABLE', 'artifact_missing');
    throw error;
  }
  const sourceSha256 = sha256Hex(source);
  if (sourceSha256 !== row.verification?.sourceHash) return done('REJECTED', 'artifact_hash_mismatch', { sourceSha256 });
  const problem = problems.get(row.id);
  if (!problem) return done('REFUSED', 'unapproved_theorem', { sourceSha256 });
  const work = await mkdtemp(path.join(scratchParent, 'fva-v2-replay-'));
  try {
    let exported;
    try {
      exported = await exportLeanBundle(path.join(work, 'bundle'), {
        problem, source, heartbeats: V2_HEARTBEATS, projectRoot,
        producerClaims: { runId, method: row.method, recordedStatus: row.status, recordedSourceSha256: row.verification.sourceHash,
          recordedAxioms: row.verification.audit?.axioms ?? null },
      });
    } catch (error) {
      if (error instanceof GuardError) return done('REFUSED', 'guard_rejected', { sourceSha256, message: error.message });
      if (error instanceof BundleError || error instanceof LeanProviderError)
        return done(error.code === 'dependency_unavailable' ? 'UNAVAILABLE' : 'REFUSED', error.code, { sourceSha256, message: error.message });
      throw error;
    }
    // The digest is computed by this process from repository bytes and handed
    // to replay directly; the bundle's own contents never supply it.
    const replay = await replayLeanBundle({
      bundleDir: exported.bundleDir, trustedManifestSha256: exported.manifestSha256, trustedProblems: problems,
      heartbeats: V2_HEARTBEATS, projectRoot, compile, replay: context.replay, lake, timeoutMs, scratchParent, budgetMs,
    });
    const status = replay.status === 'REFUSED' && replay.reason === 'dependency_unavailable' ? 'UNAVAILABLE' : replay.status;
    // The axiom list comes from the separate replay, not from the process that ran the proof.
    const kernel = replay.replay;
    const fresh = kernel?.accepted ? kernel.axioms : null;
    const recorded = row.verification.audit?.axioms ?? null;
    return done(status, replay.reason, {
      sourceSha256, manifestSha256: exported.manifestSha256,
      checks: (replay.checks ?? []).map(check => summarizeCheck(check, status !== 'VERIFIED')),
      kernelReplay: kernel ? (({ accepted, reason, detail, axioms, declarations, isolation, elapsedMs }) => ({ accepted, reason, detail, axioms, declarations, isolation, elapsedMs }))(kernel) : null,
      recordedAxiomsAgree: fresh === null ? null : JSON.stringify([...fresh].sort()) === JSON.stringify([...(recorded ?? [])].sort()),
      ...(replay.differences ? { differences: replay.differences } : {}),
      ...(replay.missing ? { missing: replay.missing } : {}),
      ...(replay.message ? { message: replay.message } : {}),
    });
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/**
 * Attempt every archived v2 success. `only` restricts to `method/id` keys for
 * targeted debugging; such a run is reported as PARTIAL, never VERIFIED.
 */
export async function replayV2Successes({
  projectRoot = PROJECT_ROOT, reportFile = V2_REPORT_FILE, only = null, compile, replay: replayKernel, lake, timeoutMs = 30_000,
  scratchParent = os.tmpdir(), budgetMs, onResult = () => {},
} = {}) {
  const root = path.resolve(projectRoot);
  const reportBytes = await readFile(path.resolve(root, reportFile));
  const report = JSON.parse(reportBytes);
  if (report?.schemaVersion !== 2 || report.runId !== V2_RUN_ID) throw new Error(`Expected the pinned v2 run ${V2_RUN_ID}`);
  if (report.sharedBudget?.heartbeats !== V2_HEARTBEATS) throw new Error('The pinned v2 heartbeat budget changed');
  if (!Array.isArray(report.results)) throw new Error('The v2 report has no result rows');
  const frozen = await loadHoldout(root);
  const problems = new Map(frozen.problems.map(problem => [problem.id, problem]));
  const successes = report.results.filter(row => row?.status === 'SOLVED');
  const selected = only ? successes.filter(row => only.includes(`${row.method}/${row.id}`)) : successes;
  const results = [];
  for (const row of selected) {
    const result = await replayRow(row, { projectRoot: root, runId: report.runId, problems, compile, replay: replayKernel, lake, timeoutMs, scratchParent, budgetMs });
    results.push(result);
    onResult(result);
  }
  const counts = Object.fromEntries(STATUSES.map(status => [status, results.filter(result => result.status === status).length]));
  const complete = !only && successes.length === V2_EXPECTED_SUCCESSES && results.length === V2_EXPECTED_SUCCESSES;
  const allVerified = results.length > 0 && counts.VERIFIED === results.length;
  return {
    schema: V2_SUMMARY_SCHEMA, runId: report.runId, reportFile, reportSha256: sha256Hex(reportBytes),
    inputHashes: frozen.inputHashes, heartbeats: V2_HEARTBEATS,
    expectedSuccesses: V2_EXPECTED_SUCCESSES, recordedSuccesses: successes.length, attempted: results.length,
    counts, complete,
    status: !complete ? (only ? 'PARTIAL' : 'INCOMPLETE') : allVerified ? 'VERIFIED' : 'FAILED',
    scope: 'Each archived SOLVED proof is exported to a deterministic bundle, inspected, bound to the frozen holdout statement and local pins, compiled in two fresh processes and decided by a separate kernel replay. Failed theorems are not retried or rescored.',
    limitations: [...REPLAY_LIMITATIONS],
    results,
  };
}

export function parseReplayV2Args(args) {
  const options = { only: null };
  const names = { '--report': 'reportFile', '--output': 'outputFile', '--lake': 'lake', '--timeout-ms': 'timeoutMs', '--only': 'only' };
  for (let index = 0; index < args.length; index++) {
    if (['--help', '-h'].includes(args[index])) return { help: true };
    const name = names[args[index]];
    const value = args[index + 1];
    if (!name || value === undefined || value.startsWith('--')) throw new Error(`Invalid option: ${args[index]}`);
    index++;
    if (name === 'only') options.only = [...(options.only ?? []), value];
    else if (name === 'timeoutMs') {
      options.timeoutMs = Number(value);
      if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1) throw new Error('Timeout must be a positive integer');
    } else options[name] = value;
  }
  return options;
}

if (isMain(import.meta.url)) {
  try {
    const { outputFile, help, ...options } = parseReplayV2Args(process.argv.slice(2));
    if (help) {
      process.stdout.write('Usage: node formal/scripts/replay-v2.mjs [--output PATH] [--only METHOD/ID]... [--lake PATH] [--timeout-ms N]\n' +
        'Attempts all 28 archived v2 successes with two fresh Lean checks each. Exit 0 only when every one is VERIFIED.\n');
    } else {
      const summary = await replayV2Successes({ ...options,
        onResult: result => process.stderr.write(`${result.method}/${result.id}: ${result.status}${result.reason ? ` (${result.reason})` : ''}\n`) });
      const text = `${JSON.stringify(summary, null, 2)}\n`;
      if (outputFile) await writeFile(path.resolve(outputFile), text, { flag: 'wx' });
      else process.stdout.write(text);
      process.stderr.write(`${summary.status}: attempted ${summary.attempted}/${summary.expectedSuccesses}, ` +
        `${STATUSES.map(status => `${summary.counts[status]} ${status}`).join(', ')}\n`);
      if (summary.status !== 'VERIFIED') process.exitCode = 1;
    }
  } catch (error) {
    process.stderr.write(`${error?.message ?? error}\n`);
    process.exitCode = 1;
  }
}
