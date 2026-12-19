import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { leanControls } from '../scripts/bench-claims.mjs';
import { loadHoldout } from '../../benchmarks/v2/suite.mjs';

// Exercise the benchmark's accounting independently of the hosted real prover.
function compilerFixture() {
  const calls = [];
  const compile = async (_root, file) => {
    const lines = (await readFile(file, 'utf8')).split('\n');
    const diagnostics = [], audits = [];
    const imports = lines.filter(line => line.startsWith('import ')).map(line => line.slice(7));
    const bound = lines.filter(line => line.startsWith('#fva_bind '));
    calls.push({ imports, bound, directory: dirname(file) });
    for (const [index, line] of lines.entries()) {
      if (line.startsWith('#fva_audit ')) {
        audits.push({ declaration: line.split(' ')[1], kernel_checked: true, passed: true, axioms: [] });
      }
      if (!line.startsWith('#fva_bind ')) continue;
      const id = line.split(' ')[1];
      diagnostics.push(id === 'fva_renamed' ? { severity: 'information', message: 'FVA_BOUND:' + id } :
        { severity: 'error', start: { line: index + 1 },
          message: 'FVA_BIND_REJECTED: elaborated proposition differs from the approved signature' });
    }
    return { exitCode: diagnostics.some(d => d.severity === 'error') ? 1 : 0, diagnostics, audits, stderr: '', unparsed: [] };
  };
  return { calls, compile };
}

test('isolated controls use fresh directories and exact per-problem imports', async () => {
  const { calls, compile } = compilerFixture();
  const isolated = await leanControls({ isolated: true, compile });
  assert.equal(isolated.processes, 28);
  assert.equal(new Set(calls.map(c => c.directory)).size, 28);
  assert.equal(isolated.rejected.length, 26);
  assert.deepEqual(isolated.audited, ['fva_control', 'fva_renamed']);
  for (const p of (await loadHoldout()).problems) {
    const c = calls.find(row => row.bound.includes('#fva_bind ' + p.id));
    assert.equal(c.bound.length, 1);
    assert.deepEqual(c.imports, [...p.imports, 'FormalVerify.Bridge']);
  }
  const batch = await leanControls({ compile });
  assert.equal(batch.processes, 1);
  assert.deepEqual(batch.rejected, isolated.rejected);
});

test('unrelated compiler errors and timeouts never count as statement rejections', async () => {
  for (const change of [{ timedOut: true }, { diagnostics: [{ severity: 'error', message: 'unknown constant' }] }]) {
    const fixture = compilerFixture();
    const compile = async (...args) => ({ ...await fixture.compile(...args), ...change });
    await assert.rejects(leanControls({ compile }), { code: 'ERR_ASSERTION' });
  }
});
