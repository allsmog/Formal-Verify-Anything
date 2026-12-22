#!/usr/bin/env node
// FVA-018 to 021 guarded native worker for the pinned Anneal scalar fixture.
//
//   node workers/anneal-linux/run.mjs --preflight [--config <file>] [--variant]
//   node workers/anneal-linux/run.mjs --execute [--run-id <id>] [--variant]
//
// --preflight never creates a process and is safe on any host, including macOS.
// --execute reads only the administrator-provisioned configuration at CONFIG_PATH,
// repeats the full preflight on this host and refuses unless every precondition holds.
// It then runs the reviewed verify and inspect argv for the scalar fixture through the
// locked sandbox launcher, rechecks the inputs, retains outputs by digest and records
// the journal. The result is never a pass and never a qualification.
//
// Exit codes: 0 base run recorded with finding native-run-completed (or preflight ready),
// 1 any other finding or an unfinished run, 2 refused, 3 variant rejected but the cause
// still needs attribution by the edit control, 64 usage error.

import { randomUUID } from 'node:crypto';
import { mkdir, open, readdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  LIMITS, decodeUtf8Strict, parseStrictJson, safeText, sha256Hex,
} from '../../formal/src/providers/anneal/json.mjs';
import { inspectAnneal } from '../../formal/src/providers/anneal/read.mjs';
import { createJournal } from '../supervisor/controls.mjs';
import { CONFIG_PATH } from './native-config.mjs';
import {
  buildStageCommand, childEnvironment, diagnose, runStage, summarizeStage, terminalKind,
} from './native-exec.mjs';
import {
  PREFLIGHT_KIND, checkExecutables, collectPreflight, hashInputs, hashLocalFile, inputsDigest, isIssuedPreflight,
} from './native-preflight.mjs';
import { classifyBaseRun } from '../anneal/scalar/outcome.mjs';

import { LOCK_NAME, RUN_KIND } from './record.mjs';
import { isMain } from '../../formal/src/main.mjs';
export { LOCK_NAME, RUN_KIND };
const RUN_ID = /^[a-z0-9][a-z0-9-]{7,63}$/;
const EXIT = Object.freeze({ completed: 0, nonPass: 1, refused: 2, unattributed: 3, usage: 64 });

export function parseArgs(argv) {
  const opts = { mode: null, configPath: null, runId: null, variant: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--preflight' || a === '--execute') {
      if (opts.mode) return { error: 'choose one of --preflight or --execute' };
      opts.mode = a.slice(2);
    } else if (a === '--variant') opts.variant = true;
    else if (a === '--config' || a === '--run-id') {
      const v = argv[i + 1];
      if (typeof v !== 'string' || v.startsWith('--')) return { error: `${a} needs a value` };
      if (a === '--config') opts.configPath = v; else opts.runId = v;
      i += 1;
    } else return { error: `unknown argument ${safeText(a, 64)}` };
  }
  if (!opts.mode) return { error: 'choose one of --preflight or --execute' };
  if (opts.mode === 'execute' && opts.configPath !== null) return { error: '--config is accepted only with --preflight' };
  if (opts.mode === 'preflight' && opts.runId !== null) return { error: '--run-id is accepted only with --execute' };
  if (opts.runId !== null && !RUN_ID.test(opts.runId)) return { error: 'run id must match [a-z0-9][a-z0-9-]{7,63}' };
  return { opts };
}

// Zero is reserved for the one finding a base run is meant to reach. A recorded journal
// only says the run was written down.
export function exitFor({ state, variant, finding }) {
  if (state !== 'recorded') return EXIT.nonPass;
  if (!variant && finding === 'native-run-completed') return EXIT.completed;
  if (variant && finding === 'variant-rejected-needs-attribution') return EXIT.unattributed;
  return EXIT.nonPass;
}

// Public view of a preflight report. The configuration body is summarized, not echoed.
export function publicPreflight(report) {
  const { config, ...rest } = report;
  return rest;
}

async function walkOutputs(root) {
  const files = [];
  const problems = [];
  let total = 0;
  async function visit(abs, rel, depth) {
    if (depth > LIMITS.jsonDepth) { problems.push('tree-too-deep'); return; }
    let entries;
    try { entries = await readdir(abs, { withFileTypes: true }); } catch { problems.push('unreadable-directory'); return; }
    entries.sort((x, y) => (x.name < y.name ? -1 : 1));
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (files.length + problems.length > LIMITS.objects) { problems.push('too-many-files'); return; }
      if (e.isSymbolicLink()) problems.push(`symlink:${safeText(r, 256)}`);
      else if (e.isDirectory()) await visit(path.join(abs, e.name), r, depth + 1);
      else if (!e.isFile()) problems.push(`special-file:${safeText(r, 256)}`);
      else {
        const h = await hashLocalFile(path.join(abs, e.name), LIMITS.objectBytes);
        if (!h.ok) { problems.push(`${h.code}:${safeText(r, 256)}`); continue; }
        total += h.bytes;
        if (total > LIMITS.totalBytes) { problems.push('oversize'); return; }
        files.push({ path: r, sha256: h.sha256, bytes: h.bytes });
      }
    }
  }
  await visit(root, '', 0);
  return { files, problems };
}

function parseNativeInspect(stdout) {
  try {
    const value = parseStrictJson(decodeUtf8Strict(stdout));
    return { parsed: value !== null && typeof value === 'object' && !Array.isArray(value) };
  } catch { return { parsed: false }; }
}

// Execute one supervised run. Refuses before any process or directory is created unless
// the preflight came from collectPreflight on this host and reported ready.
export async function executeRun({
  preflight, runId = `r-${randomUUID()}`, signal, spawnImpl, killGroup, adminUid,
}) {
  if (!isIssuedPreflight(preflight) || preflight.kind !== PREFLIGHT_KIND || preflight.ready !== true || !preflight.config) {
    return { exit: EXIT.refused, record: { kind: RUN_KIND, status: 'refused', reasons: (preflight?.problems ?? [{ code: 'no-preflight' }]).map((p) => p.code) } };
  }
  if (!RUN_ID.test(runId)) return { exit: EXIT.refused, record: { kind: RUN_KIND, status: 'refused', reasons: ['bad-run-id'] } };
  const { config, variant } = preflight;
  const journal = createJournal(runId);
  const runDir = path.join(config.outRoot, runId);
  const outDir = path.join(runDir, 'out');
  const logDir = path.join(runDir, 'logs');
  const inputDir = variant ? config.inputRoots.variant : config.inputRoots.base;
  const lockPath = path.join(config.outRoot, LOCK_NAME);

  let lock;
  try {
    lock = await open(lockPath, 'wx', 0o600);
    await lock.writeFile(`${runId}\n`);
  } catch (error) {
    if (lock) {
      await lock.close().catch(() => {});
      await unlink(lockPath).catch(() => {});
    }
    return { exit: EXIT.refused, record: { kind: RUN_KIND, status: 'refused', reasons: [error?.code === 'EEXIST' ? 'worker-busy-or-stale-lock' : 'lock-unavailable'] } };
  }
  const stages = [];
  let terminal = null;
  try {
    await mkdir(runDir, { mode: 0o700 });
    await mkdir(outDir, { mode: 0o700 });
    await mkdir(logDir, { mode: 0o700 });
    journal.advance('authorized', { actor: 'supervisor', inputsSha256: preflight.inputsSha256 });
    journal.advance('running', { actor: 'supervisor' });

    const env = childEnvironment();
    const deadline = Date.now() + config.budget.wallSeconds * 1000;
    for (const stage of ['verify', 'inspect']) {
      const cmd = buildStageCommand(config, stage, { inputDir, outDir });
      if (!cmd.ok) { terminal = 'refused'; break; }
      const remaining = deadline - Date.now();
      if (remaining <= 0) { terminal = 'timed_out'; break; }
      const result = await runStage({
        file: cmd.file, args: cmd.args, cwd: runDir, env, wallMs: remaining, signal, spawnImpl, killGroup,
      });
      await writeFile(path.join(logDir, `${stage}.stdout`), result.stdout, { flag: 'wx', mode: 0o600 });
      await writeFile(path.join(logDir, `${stage}.stderr`), result.stderr, { flag: 'wx', mode: 0o600 });
      const summary = summarizeStage(stage, result);
      summary.nativeInspect = stage === 'inspect' ? parseNativeInspect(result.stdout) : undefined;
      stages.push(summary);
      terminal = terminalKind(result);
      if (terminal) break;
    }

    const owner = adminUid === undefined ? {} : { adminUid };
    const after = await hashInputs(inputDir, owner);
    const executablesUnchanged = (await checkExecutables(config, owner)).length === 0;
    const inputsUnchanged = after.problems.length === 0 && after.inputs.length > 0 && inputsDigest(after.inputs) === preflight.inputsSha256;
    if (!terminal && !(inputsUnchanged && executablesUnchanged)) terminal = 'inspection_failed';

    const retained = await walkOutputs(outDir);
    const receiptEntry = retained.files.find((f) => f.path === 'receipt.json');
    const receipt = receiptEntry ? await inspectAnneal(path.join(outDir, 'receipt.json')) : null;
    const inspectStage = stages.find((s) => s.stage === 'inspect');
    const diagnosis = diagnose({
      variant, stages, receipt, inputs: after.inputs, inputsUnchanged, executablesUnchanged, nativeInspectParsed: inspectStage?.nativeInspect?.parsed === true,
    });

    if (terminal) journal.fail(terminal, { actor: 'supervisor' });
    else {
      journal.advance('collected', { actor: 'supervisor' });
      journal.advance('checked', { actor: 'supervisor' });
      journal.advance('recorded', { actor: 'supervisor' });
    }
    const artifactsSha256 = sha256Hex(Buffer.from(JSON.stringify(retained.files.map((f) => [f.path, f.sha256, f.bytes]))));
    const record = {
      kind: RUN_KIND,
      status: journal.state,
      runId,
      workerId: config.workerId,
      variant,
      configSha256: preflight.configSha256,
      inputsSha256: preflight.inputsSha256,
      inputsUnchanged,
      host: preflight.host,
      journal: journal.entries,
      stages,
      receipt: receipt ? { sha256: receipt.input.sha256, decision: receipt.decision, blockers: receipt.blockers } : null,
      artifacts: retained.files,
      artifactProblems: retained.problems,
      artifactsSha256,
      diagnosis,
      outcome: variant ? null : classifyBaseRun({
        journalState: journal.state,
        // Only executable digests are rechecked here. Image, compiler build IDs and
        // system libraries are not self-reported by this slice, so provisioning stays open.
        provisioning: { ok: false },
        supervisorManifest: { signed: false },
        retainedAudit: null,
        nativeInspect: { exitCode: inspectStage?.exitCode ?? null, policyViolations: null },
      }),
      qualification: 'none',
      promotable: false,
    };
    await writeFile(path.join(runDir, 'record.json'), `${JSON.stringify(record, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    return { exit: exitFor({ state: journal.state, variant, finding: diagnosis.finding }), record };
  } catch (error) {
    if (!journal.terminal) journal.fail('infrastructure_failed', { actor: 'supervisor' });
    return {
      exit: EXIT.nonPass,
      record: { kind: RUN_KIND, status: journal.state, runId, journal: journal.entries, stages, error: safeText(error?.code ?? error?.message), promotable: false },
    };
  } finally {
    await lock.close();
    await unlink(lockPath).catch(() => {});
  }
}

export async function main(argv, { stdout = process.stdout, stderr = process.stderr, spawnImpl, killGroup, host } = {}) {
  const parsed = parseArgs(argv);
  if (parsed.error) { stderr.write(`usage error: ${parsed.error}\n`); return EXIT.usage; }
  const { opts } = parsed;
  if (opts.mode === 'preflight') {
    const report = await collectPreflight({ configPath: opts.configPath ?? CONFIG_PATH, variant: opts.variant, host });
    stdout.write(`${JSON.stringify(publicPreflight(report), null, 2)}\n`);
    return report.ready ? EXIT.completed : EXIT.refused;
  }
  const preflight = await collectPreflight({ configPath: CONFIG_PATH, variant: opts.variant, host });
  if (!preflight.ready) {
    stdout.write(`${JSON.stringify({ kind: RUN_KIND, status: 'refused', preflight: publicPreflight(preflight) }, null, 2)}\n`);
    return EXIT.refused;
  }
  const controller = new AbortController();
  const onSignal = () => controller.abort();
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  try {
    const { exit, record } = await executeRun({ preflight, runId: opts.runId ?? undefined, signal: controller.signal, spawnImpl, killGroup });
    stdout.write(`${JSON.stringify(record, null, 2)}\n`);
    return exit;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}

if (isMain(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
