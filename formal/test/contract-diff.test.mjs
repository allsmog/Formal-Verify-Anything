import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { builtinSpec } from '../../workers/kani/fixtures.mjs';
import { compareContracts } from '../src/review/contract-diff.mjs';
import { runReviewCli } from '../src/review/cli.mjs';
import { finiteControls } from '../scripts/bench-claims.mjs';

test('claim controls distinguish repairs, hidden failures and relaxed postconditions', () => {
  const rows = finiteControls();
  const witness = rows.find(row => row.name === 'narrowing').witnesses.hiddenFailures;
  assert.deepEqual(witness.inputs, { a: '1', b: '255' });
  assert.deepEqual(witness.before.sides, ['0', '128']);
  assert.equal(witness.after.outcome, 'excluded');
  assert.ok(rows.find(row => row.name === 'vacuous').reasons.includes('empty_domain'));
});

test('equal domain sizes can mask different inputs, even when every output passes', () => {
  const old = builtinSpec('midpoint-widened');
  const next = structuredClone(old);
  next.harness.assume[0].args.reverse();
  const { counts, reasons, exitCode } = compareContracts(old, next);
  assert.equal(counts.baselineAdmitted, counts.candidateAdmitted);
  assert.equal(counts.removed, 32640);
  assert.equal(counts.added, 32640);
  assert.equal(counts.candidateFailures, 0);
  assert.ok(reasons.includes('domain_narrowed'));
  assert.equal(exitCode, 2);
});

test('an assumption panic cannot count as an exclusion or a pass', () => {
  const old = builtinSpec('midpoint-plain');
  const next = structuredClone(old);
  next.harness.assume.push({ op: 'le', args: [next.function.body.args[0], { lit: '255', type: 'u8' }] });
  const result = compareContracts(old, next);
  assert.ok(result.reasons.includes('assumption_panic'));
  assert.equal(result.counts.assumptionPanics, 16384);
  assert.equal(result.counts.hiddenFailures, 0);
  assert.equal(result.counts.removed, 0);
});

test('incompatible or oversized harnesses are held before enumeration', () => {
  const a = builtinSpec('midpoint-widened');
  const b = structuredClone(a);
  b.settings.optLevel = '1';
  assert.deepEqual(compareContracts(a, b).reasons, ['settings_changed']);
  assert.deepEqual(compareContracts(a, builtinSpec('clamp-i8-cap99')).reasons, ['signature_changed']);
  a.function.params.push({ name: 'extra', type: 'u64' });
  assert.deepEqual(compareContracts(a, a).reasons, ['domain_too_large']);
  assert.throws(() => compareContracts(a, {}), { code: 'INVALID_HARNESS' });
});

test('CLI uses bounded strict JSON and never approves a changed property', async t => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'contract-test-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const a = builtinSpec('clamp-i8-cap100');
  const b = structuredClone(a);
  b.harness.property.args.reverse();
  const save = (file, text) => writeFile(path.join(cwd, file), text);
  await save('a', JSON.stringify(a));
  await save('b', JSON.stringify(b));
  async function run(target, expected) {
    let text = '';
    const output = part => { text += part; };
    const code = await runReviewCli(['contract-diff', 'a', '--against', target, '--json'], { cwd, stdout: output, stderr: output });
    assert.equal(code, expected, text);
    return JSON.parse(text);
  }
  assert.equal((await run('a', 0)).status, 'UNCHANGED');
  assert.deepEqual((await run('b', 2)).reasons, ['property_changed']);
  await save('b', '{"id":"a","id":"b"}');
  await run('b', 64);
});
