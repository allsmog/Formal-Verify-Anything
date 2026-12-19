#!/usr/bin/env node
// Run real Lean controls and deterministic finite mutations. No model, Kani
// installation or network access is required once the pinned project is built.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadHoldout } from '../../benchmarks/v2/suite.mjs';
import { builtinSpec } from '../../workers/kani/fixtures.mjs';
import { compareContracts } from '../src/review/contract-diff.mjs';
import { compileLeanFresh } from '../src/providers/lean.mjs';

import { assessBoundFinal } from '../src/compiler.mjs';
import { boundFinalSource, sha256, validateProblem } from '../src/guard.mjs';
import { V2_REPORT_FILE, V2_RUN_ID, V2_EXPECTED_SUCCESSES, V2_HEARTBEATS } from './replay-v2.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
export function finiteControls() {
  const baseline = builtinSpec('midpoint-widened');
  const narrowed = builtinSpec('midpoint-wrapping');
  const sum = narrowed.harness.property.args[1].args[0].args[0];
  narrowed.harness.assume.push({ op: 'le', args: [sum, { lit: '255', type: 'u16' }] });
  const relaxed = builtinSpec('midpoint-wrapping');
  relaxed.harness.property = { op: 'eq', args: [{ var: 'result' }, { var: 'result' }] };
  const empty = builtinSpec('midpoint-widened');
  empty.harness.assume.push({ op: 'lt', args: [{ var: 'b' }, { var: 'a' }] });
  const clamp = builtinSpec('clamp-i8-cap99');
  clamp.harness.assume.push({ op: 'lt', args: [{ var: 'x' }, { lit: '100', type: 'i8' }] });
  const rows = [];
  function check(name, a, b, expected, status = 'HOLD') {
    const result = compareContracts(a, b);
    assert.equal(result.status, status, name);
    for (const [key, value] of Object.entries(expected)) assert.equal(result.counts[key], value, name + '/' + key);
    rows.push({ name, ...result });
  }
  check('actual repair', builtinSpec('midpoint-wrapping'), baseline, { baselineFailures: 0, candidateFailures: 0 }, 'UNCHANGED');
  check('wrapping', baseline, builtinSpec('midpoint-wrapping'), { candidateFailures: 16384, hiddenFailures: 0 });
  check('overflow', baseline, builtinSpec('midpoint-plain'), { candidateFailures: 16384 });
  check('narrowing', baseline, narrowed, { baselineAdmitted: 32896, candidateAdmitted: 16512, hiddenFailures: 16384, candidateFailures: 0 });
  check('tautology', baseline, relaxed, { relaxedFailures: 16384, removed: 0, candidateFailures: 0 });
  check('vacuous', baseline, empty, { candidateAdmitted: 0, removed: 32896 });
  check('clamp', builtinSpec('clamp-i8-cap100'), clamp, { hiddenFailures: 28, candidateFailures: 0 });
  return rows;
}

export async function leanControls() {
  const { problems, inputHashes } = await loadHoldout(root);
  const imports = [...new Set(problems.flatMap(p => p.imports))];
  const lines = [...imports.map(x => 'import ' + x), 'import FormalVerify.Bridge',
    'theorem fva_control : True := by trivial', '#fva_audit fva_control',
    '#fva_bind fva_renamed', 'axiom fva_renamed (x : Nat) : x = x',
    'theorem fva_renamed (y : Nat) : y = y := by rfl', '#fva_audit fva_renamed'];
  const expected = new Map();
  function mutation(name, reference, candidate) {
    expected.set(lines.length + 1, name);
    lines.push('#fva_bind ' + name, ...reference.split('\n'), candidate);
  }
  mutation('fva_weak', 'axiom fva_weak (n : Nat) : n > 0', 'theorem fva_weak (n : Nat) : n ≥ 0 := by exact Nat.zero_le n');
  mutation('fva_sort', 'axiom fva_sort (n : Nat) : n = n', 'theorem fva_sort (n : Int) : n = n := by rfl');
  for (const p of problems) {
    lines.push('section', ...p.opens.map(x => 'open ' + x));
    mutation(p.id, p.statement.replace(/^theorem/u, 'axiom'), 'theorem ' + p.id + ' : True := by trivial');
    lines.push('end');
  }
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'fva-bind-bench-'));
  try {
    const file = path.join(tmp, 'Controls.lean');
    await writeFile(file, lines.join('\n') + '\n');
    const out = await compileLeanFresh(root, file, { timeoutMs: 180000 });
    assert.ok(!out.timedOut && !out.truncated && !out.launchError && !out.stderr && !out.unparsed.length && out.exitCode === 1,
      JSON.stringify({ stderr: out.stderr, timeout: out.timedOut, exit: out.exitCode, launch: out.launchError }));
    const errors = out.diagnostics.filter(d => d.severity === 'error');
    const rejected = [];
    for (const d of errors) {
      assert.equal(d.message, 'FVA_BIND_REJECTED: elaborated proposition differs from the approved signature', JSON.stringify(d));
      assert.ok(expected.has(d.start.line), JSON.stringify(d));
      rejected.push(expected.get(d.start.line));
      expected.delete(d.start.line);
    }
    assert.equal(expected.size, 0, JSON.stringify([...expected.values()]));
    assert.deepEqual(out.diagnostics.filter(d => d.message.startsWith('FVA_BOUND:')).map(d => d.message), ['FVA_BOUND:fva_renamed']);
    for (const name of ['fva_control', 'fva_renamed']) {
      assert.ok(out.audits.some(a => a.declaration === name && a.passed && a.kernel_checked && a.axioms.length === 0));
    }
    return { rejected, holdout: problems.length, inputHashes, imports: 'union of v2 execution profiles', elapsedMs: out.elapsedMs };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

// Smoke test only. Each method gets one process and a shared import set.
// Full per-proof admission remains the job of replay-v2.mjs.
export async function positiveControls() {
  const { problems } = await loadHoldout(root);
  const report = JSON.parse(await readFile(path.join(root, V2_REPORT_FILE), 'utf8'));
  assert.equal(report.runId, V2_RUN_ID);
  const rows = report.results.filter(row => row.status === 'SOLVED');
  assert.equal(rows.length, V2_EXPECTED_SUCCESSES);
  const checked = [];
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'fva-positive-'));
  try {
    for (const method of new Set(rows.map(row => row.method))) {
      const batch = rows.filter(row => row.method === method);
      const lines = [...new Set(problems.flatMap(p => p.imports).map(x => 'import ' + x)), 'import FormalVerify.Bridge'];
      for (const row of batch) {
        const p = validateProblem(problems.find(problem => problem.id === row.id));
        const dir = path.resolve(root, 'benchmarks/v2/runs', V2_RUN_ID, method, p.id);
        const file = path.resolve(root, row.proofFile);
        assert.ok(/^[-a-z0-9]+$/.test(method) && path.dirname(file) === dir && file.endsWith('.lean'));
        const source = await readFile(file, 'utf8');
        assert.equal(sha256(source), row.verification.sourceHash);
        const bound = boundFinalSource(p, source, V2_HEARTBEATS);
        lines.push('section', ...bound.split('\n').filter(line => !line.startsWith('import ')), 'end');
      }
      const file = path.join(tmp, 'Positives.lean');
      await writeFile(file, lines.join('\n') + '\n');
      const out = await compileLeanFresh(root, file, { timeoutMs: 240000 });
      assert.ok(!out.timedOut && !out.launchError && !out.truncated && !out.stderr && !out.unparsed.length && out.exitCode === 0,
        JSON.stringify({ timeout: out.timedOut, launch: out.launchError, stderr: out.stderr,
          errors: out.diagnostics.filter(d => d.severity === 'error').slice(0, 4) }));
      const markers = out.diagnostics.filter(d => d.message.startsWith('FVA_BOUND:'));
      assert.equal(markers.length, batch.length);
      assert.equal(out.audits.length, batch.length);
      for (const { id } of batch) {
        const diagnostics = out.diagnostics.filter(d => !d.message.startsWith('FVA_BOUND:') || d.message === 'FVA_BOUND:' + id);
        const result = assessBoundFinal({ ...out, diagnostics }, id);
        assert.ok(result.accepted, id + ' ' + result.reason + ' ' + JSON.stringify(result.rejectedWarnings.slice(0, 1)));
        checked.push({ method, id, axioms: result.audit.axioms });
      }
    }
    return { checked, distinct: new Set(checked.map(row => row.id)).size, scope: 'shared imports per method, smoke test only' };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const finite = finiteControls();
  const lean = process.argv.includes('--finite-only') ? null : await leanControls();
  const positive = lean ? await positiveControls() : null;
  console.log(JSON.stringify({ finite, lean, positive }, null, 2));
}
