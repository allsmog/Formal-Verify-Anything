import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { main } from '../../workers/kani/cli.mjs';
import { acceptedArgv, generateHarness, harnessPath } from '../src/providers/kani/harness.mjs';
import { builtinSpec, playbackFor, standardChecks, syntheticKaniOutput, withSettings } from '../../workers/kani/fixtures.mjs';

async function scratch(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fva-kani-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const parse = (r) => {
  assert.equal(r.code, 0, r.err);
  return JSON.parse(r.out);
};

test('cli lists fixtures, records a harness and emits byte-identical generated files', async () => {
  assert.ok(parse(await main(['fixtures'])).includes('midpoint-wrapping'));
  const rec = parse(await main(['record', 'builtin:midpoint-wrapping']));
  assert.equal(rec.kind, 'fva.kani.harness-record/1');
  assert.equal(rec.execution.performed, false);
  const g = generateHarness(builtinSpec('midpoint-wrapping'));
  for (const file of ['src/lib.rs', 'Cargo.toml']) {
    const r = await main(['emit', 'builtin:midpoint-wrapping', file]);
    assert.equal(r.code, 0);
    assert.equal(r.out, g.files.find((f) => f.path === file).text);
  }
});

test('cli decodes, assesses, checks witnesses and compares from local files', async (t) => {
  const dir = await scratch(t);
  const spec = withSettings(builtinSpec('midpoint-wrapping'), { kaniVersion: '0.68.0' });
  const g = generateHarness(spec);
  const specPath = path.join(dir, 'spec.json');
  const outPath = path.join(dir, 'kani.txt');
  const runPath = path.join(dir, 'run.json');
  const modelPath = path.join(dir, 'model.json');
  await writeFile(specPath, JSON.stringify(spec));
  // Derived from the native capture by adding the subject digest. Not a new capture.
  const capture = await readFile(new URL('./fixtures/kani-native/midpoint-wrapping.txt', import.meta.url), 'utf8');
  await writeFile(outPath, capture.replaceAll(/fva:(property|reachable)/g, `$&:${g.subjectSha256}`));
  const run = { specSha256: g.specSha256, argv: acceptedArgv(g.spec)[1], settings: g.spec.settings, exitCode: 1 };
  await writeFile(runPath, JSON.stringify(run));
  await writeFile(modelPath, JSON.stringify({ a: '#x01', b: '#xff' }));

  assert.equal(parse(await main(['decode', specPath, outPath])).outcome, 'failure-reported');
  const a = parse(await main(['assess', specPath, runPath, outPath]));
  assert.equal(a.status, 'counterexample-replayed');
  assert.equal(a.promotable, false);
  assert.equal(parse(await main(['witness', specPath, modelPath])).status, 'witness');
  const c = parse(await main(['compare', specPath, '--run', runPath, '--output', outPath]));
  assert.equal(c.agreement.kaniVsOracle, 'agree');

  // Synthetic output is readable, but no command assesses it as a result.
  await writeFile(outPath, syntheticKaniOutput({
    harness: harnessPath(g.spec), checks: standardChecks(spec, { property: 'FAILURE' }), playback: playbackFor(g.typed.params, [1n, 255n]),
  }));
  assert.equal(parse(await main(['decode', specPath, outPath])).outcome, 'failure-reported');
  assert.deepEqual(parse(await main(['assess', specPath, runPath, outPath])).reasons, ['dialect-not-native']);
  assert.equal(parse(await main(['compare', specPath, '--run', runPath, '--output', outPath])).agreement.kaniVsOracle, 'not-comparable');

  const o = parse(await main(['oracle', 'builtin:midpoint-wrapping', '--range', 'a=0:1']));
  assert.equal(o.failures, 1);
  assert.equal(o.domain.coverage, 'restricted');
});

test('cli pilot and demo run offline and never claim promotion', async () => {
  const p = parse(await main(['pilot']));
  assert.equal(p.expansion, 'stopped');
  assert.equal(p.changedBuild.status, 'stale');
  const d = parse(await main(['demo']));
  assert.match(d.note, /SYNTHETIC/);
  assert.equal(d.assessment.status, 'counterexample-replayed');
  assert.equal(d.comparison.promotable, false);
});

test('cli refuses bad input with exit code 2', async (t) => {
  const dir = await scratch(t);
  const bad = path.join(dir, 'bad.json');
  await writeFile(bad, '{"kind":"fva.kani.harness/1","kind":"x"}');
  const link = path.join(dir, 'link.json');
  await symlink(bad, link);
  const cases = [
    ['nope'],
    ['record'],
    ['record', 'builtin:missing'],
    ['record', path.join(dir, 'absent.json')],
    ['record', bad],
    ['record', link],
    ['record', dir],
    ['emit', 'builtin:midpoint-wrapping', '../etc/passwd'],
    ['oracle', 'builtin:midpoint-wrapping', '--range', 'a=0'],
    ['compare', 'builtin:midpoint-wrapping', '--run', bad],
    ['oracle', 'builtin:midpoint-wrapping', '--shell', 'x'],
  ];
  for (const argv of cases) {
    const r = await main(argv);
    assert.equal(r.code, 2, argv.join(' '));
    assert.equal(r.out, '');
    assert.match(r.err, /^fva-kani: /);
  }
});
