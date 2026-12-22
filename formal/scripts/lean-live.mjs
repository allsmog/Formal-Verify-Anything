#!/usr/bin/env node
// Live Lean proof search experiment. Run from the repository root:
//   node formal/scripts/lean-live.mjs [--out FILE] [--budget N] [--timeout-ms N]
//     [--deadline-ms N] [--runner lake|lean] [--lake PATH] [--lean PATH]
//     [--phases arms,retrieval,reuse] [--project-root DIR] [--expect-lean 4.24.0]
import { access, mkdir, mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  DEFAULT_BUDGET, DEFAULT_DEADLINE_MS, DEFAULT_TIMEOUT_MS, PHASES, createLeanExecutor, formatSummary, runLiveExperiment, writeEvidence,
} from '../src/experiments/live-lean.mjs';

const exists = async file => { try { await access(file); return true; } catch { return false; } };
const integer = (value, name) => {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) throw new RangeError(`--${name} must be a positive integer`);
  return n;
};

async function main() {
  const { values } = parseArgs({
    options: {
      out: { type: 'string' }, scratch: { type: 'string' }, 'project-root': { type: 'string' },
      budget: { type: 'string' }, 'timeout-ms': { type: 'string' }, 'deadline-ms': { type: 'string' },
      runner: { type: 'string', default: 'lake' }, lake: { type: 'string', default: 'lake' }, lean: { type: 'string', default: 'lean' },
      phases: { type: 'string', default: PHASES.join(',') }, 'expect-lean': { type: 'string' }, help: { type: 'boolean' },
    },
  });
  if (values.help) {
    console.log('Usage: node formal/scripts/lean-live.mjs [--out FILE] [--budget N] [--timeout-ms N] [--deadline-ms N] [--runner lake|lean] [--phases arms,retrieval,reuse]');
    return 0;
  }
  const scriptRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const projectRoot = path.resolve(values['project-root'] ?? ((await exists(path.join(process.cwd(), 'lean-toolchain'))) ? process.cwd() : scriptRoot));
  if (!(await exists(path.join(projectRoot, 'lean-toolchain')))) throw new Error('Project root has no lean-toolchain; pass --project-root');
  const scratchDir = path.resolve(values.scratch ?? await mkdtemp(path.join(os.tmpdir(), 'fva-lean-live-')));
  const out = path.resolve(values.out ?? path.join(scratchDir, 'evidence.json'));
  const budget = integer(values.budget ?? DEFAULT_BUDGET, 'budget');
  const timeoutMs = integer(values['timeout-ms'] ?? DEFAULT_TIMEOUT_MS, 'timeout-ms');
  const deadlineMs = integer(values['deadline-ms'] ?? DEFAULT_DEADLINE_MS, 'deadline-ms');
  const phases = values.phases.split(',').map(item => item.trim()).filter(Boolean);
  await mkdir(scratchDir, { recursive: true });

  const executor = createLeanExecutor({ projectRoot, scratchDir, runner: values.runner, lake: values.lake, lean: values.lean, timeoutMs });
  const evidence = await runLiveExperiment({ executor, projectRoot, budget, deadlineMs, phases,
    options: { runner: values.runner, timeoutMs } });
  evidence.scratchDir = scratchDir;
  await writeEvidence(out, evidence);
  console.log(formatSummary(evidence));
  console.log(`evidence: ${out}`);
  console.log(`sources: ${scratchDir}`);
  if (evidence.status === 'lean_unavailable') {
    console.error(`Lean could not be started: ${evidence.identity.versionCheck.spawnError ?? evidence.identity.versionCheck.stderr}`);
    return 2;
  }
  const expected = values['expect-lean'];
  if (expected && !evidence.identity.leanVersion.includes(expected)) {
    console.error(`Expected Lean ${expected}, found: ${evidence.identity.leanVersion}`);
    return 3;
  }
  return 0;
}

main().then(code => { process.exitCode = code; }, error => {
  console.error(error?.message ?? error);
  process.exitCode = 1;
});
