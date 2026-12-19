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
import { replayV2Successes, V2_REPORT_FILE, V2_RUN_ID, V2_EXPECTED_SUCCESSES, V2_HEARTBEATS } from './replay-v2.mjs';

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

// A mutation must reach the type comparison. A syntax error, timeout, missing
// marker or unrelated elaboration failure cannot count as a correct rejection.
function controlCases(problems) {
  return [
    { id: 'fva_control', candidate: 'theorem fva_control : True := by trivial', positive: true },
    { id: 'fva_renamed', statement: 'theorem fva_renamed (x : Nat) : x = x',
      candidate: 'theorem fva_renamed (y : Nat) : y = y := by rfl', positive: true },
    { id: 'fva_weak', statement: 'theorem fva_weak (n : Nat) : n > 0',
      candidate: 'theorem fva_weak (n : Nat) : n ≥ 0 := by exact Nat.zero_le n' },
    { id: 'fva_sort', statement: 'theorem fva_sort (n : Nat) : n = n',
      candidate: 'theorem fva_sort (n : Int) : n = n := by rfl' },
    ...problems.map(p => ({ id: p.id, statement: p.statement, imports: p.imports, opens: p.opens,
      candidate: 'theorem ' + p.id + ' : True := by trivial' })),
  ];
}

async function runControls(cases, compile) {
  const imports = [...new Set(cases.flatMap(p => p.imports ?? ['Init']))];
  const lines = [...imports.map(x => 'import ' + x), 'import FormalVerify.Bridge'];
  const expected = new Map();
  const markers = [], audited = [];
  for (const { id, statement, candidate, opens = [], positive } of cases) {
    lines.push('section', ...opens.map(x => 'open ' + x), 'set_option maxHeartbeats ' + V2_HEARTBEATS);
    if (statement) {
      if (positive) markers.push('FVA_BOUND:' + id);
      else expected.set(lines.length + 1, id);
      lines.push('#fva_bind ' + id, ...statement.replace(/^theorem/u, 'axiom').split('\n'));
    }
    lines.push(candidate);
    if (positive) {
      audited.push(id);
      lines.push('#fva_audit ' + id);
    }
    lines.push('end');
  }
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'fva-bind-bench-'));
  try {
    const file = path.join(tmp, 'Controls.lean');
    await writeFile(file, lines.join('\n') + '\n', { flag: 'wx', mode: 0o444 });
    const out = await compile(root, file, { timeoutMs: 300000 });
    assert.ok(!out.timedOut && !out.signal && !out.truncated && !out.launchError && !out.stderr && !out.unparsed.length &&
      out.exitCode === (expected.size ? 1 : 0), JSON.stringify({ case: cases[0].id, stderr: out.stderr,
        timeout: out.timedOut, exit: out.exitCode, launch: out.launchError, diagnostics: out.diagnostics.slice(0, 3) }));
    const rejected = [];
    for (const d of out.diagnostics.filter(d => d.severity === 'error')) {
      assert.equal(d.message, 'FVA_BIND_REJECTED: elaborated proposition differs from the approved signature', JSON.stringify(d));
      assert.ok(expected.has(d.start.line), JSON.stringify(d));
      rejected.push(expected.get(d.start.line));
      expected.delete(d.start.line);
    }
    assert.equal(expected.size, 0, JSON.stringify([...expected.values()]));
    assert.deepEqual(out.diagnostics.filter(d => d.message.startsWith('FVA_BOUND:')).map(d => d.message), markers);
    assert.equal(out.audits.length, audited.length);
    for (const name of audited) {
      assert.ok(out.audits.some(a => a.declaration === name && a.passed && a.kernel_checked && a.axioms.length === 0));
    }
    return { rejected, audited, elapsedMs: out.elapsedMs };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

export async function leanControls({ isolated = false, compile = compileLeanFresh } = {}) {
  const { problems, inputHashes } = await loadHoldout(root);
  const cases = controlCases(problems);
  const groups = isolated ? cases.map(c => [c]) : [cases];
  const results = [];
  for (const group of groups) results.push(await runControls(group, compile));
  return { rejected: results.flatMap(r => r.rejected), audited: results.flatMap(r => r.audited),
    holdout: problems.length, inputHashes, processes: results.length,
    imports: isolated ? 'per-case execution profiles' : 'union of v2 execution profiles',
    elapsedMs: results.reduce((sum, r) => sum + r.elapsedMs, 0) };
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
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length && !['--finite-only', '--isolated'].includes(args[0]))) {
    throw new Error('Usage: node formal/scripts/bench-claims.mjs [--finite-only | --isolated]');
  }
  const isolated = args.includes('--isolated');
  const finite = finiteControls();
  const lean = args.includes('--finite-only') ? null : await leanControls({ isolated });
  let positive = null;
  if (isolated) {
    console.error(`Controls: ${finite.length} finite, ${lean.rejected.length} rejected, ${lean.audited.length} accepted in ${lean.processes} fresh processes.`);
    positive = await replayV2Successes({ timeoutMs: 300000,
      onResult: row => console.error(`${row.method}/${row.id}: ${row.status} ${row.reason ?? ''}`.trim()) });
    if (positive.status !== 'VERIFIED') process.exitCode = 1;
  } else if (lean) positive = await positiveControls();
  console.log(JSON.stringify({ finite, lean, positive }, null, 2));
}
