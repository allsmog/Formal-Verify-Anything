import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  acceptedArgv, expectedPanicChecks, generateHarness, harnessPath, renderRust, validateSpec,
} from '../src/providers/kani/harness.mjs';
import { DECODE_LIMITS, decodeKaniOutput } from '../src/providers/kani/decode.mjs';
import { runHarness } from '../src/providers/kani/evaluate.mjs';
import { compileHarness, runFiniteOracle } from '../src/providers/kani/oracle.mjs';
import { assessKaniRun as assessRun, compareSettings } from '../src/providers/kani/replay.mjs';
import { decodeBitVectorAssignment, decodePlaybackValues, validateObservation } from '../src/providers/kani/witness.mjs';
import { ANNEAL_INPUT_KIND, compareCommonDomain } from '../src/providers/kani/compare.mjs';
import { fromLeBytes, toLeBytes } from '../src/providers/kani/types.mjs';
import {
  builtinSpec, overflowCheck, playbackFor, standardChecks, syntheticKaniOutput, unwindCheck, withSettings,
} from '../../workers/kani/fixtures.mjs';
import { compareRecordedBuilds, recordHarness } from '../../workers/kani/record.mjs';
import { runClampPilot } from '../../workers/kani/pilot.mjs';

const v = (name) => ({ var: name });
const lit = (value, type) => ({ lit: value, type });
const op = (o, ...args) => ({ op: o, args });
const arith = (o, mode, a, b) => ({ op: o, mode, args: [a, b] });
const cast = (to, a) => ({ op: 'cast', to, args: [a] });

// This file assesses SYNTHETIC output, which needs the explicit test option.
const assessKaniRun = (input) => assessRun(input, { synthetic: true });

const gen = (id) => generateHarness(builtinSpec(id));
const libOf = (g) => g.files.find((f) => f.path === 'src/lib.rs').text;

function kaniRun(id, { values = null, property = 'SUCCESS', cover = 'SATISFIED', extra = [], exitCode, ...over } = {}) {
  const spec = builtinSpec(id);
  const g = generateHarness(spec);
  const output = syntheticKaniOutput({
    harness: harnessPath(g.spec),
    checks: standardChecks(spec, { property, cover, extra }),
    playback: values ? playbackFor(g.typed.params, values) : null,
    ...over,
  });
  const failed = /VERIFICATION:- FAILED/.test(output);
  const argv = [...acceptedArgv(g.spec)[0]];
  return { spec, g, output, run: { specSha256: g.specSha256, argv, settings: structuredClone(g.spec.settings), exitCode: exitCode ?? (failed ? 1 : 0), output } };
}
const decodeOf = (r, harness = harnessPath(r.g.spec)) => decodeKaniOutput(r.output, { harness });

// ---------------------------------------------------------------- FVA-040

test('harness generation is byte-reproducible and records widths, unwind and settings', () => {
  const a = gen('midpoint-wrapping');
  const b = gen('midpoint-wrapping');
  assert.deepEqual(a.files, b.files);
  assert.equal(a.specSha256, b.specSha256);
  const lib = libOf(a);
  for (const needle of [
    'pub fn midpoint(a: u8, b: u8) -> u8 {', 'a.wrapping_add(b)', '#[cfg(kani)]', '#[kani::proof]', '#[kani::unwind(1)]',
    'let a: u8 = kani::any();', 'let b: u8 = kani::any();', 'kani::assume((a <= b));', `kani::cover!(true, "fva:reachable:${a.subjectSha256}");`,
    'let result: u8 = midpoint(a, b);', `assert!((result == ((((a as u16) + (b as u16)) / 2u16) as u8)), "fva:property:${a.subjectSha256}");`,
  ]) assert.ok(lib.includes(needle), needle);
  const manifest = a.files.find((f) => f.path === 'Cargo.toml').text;
  assert.ok(manifest.includes('overflow-checks = true'));
  assert.ok(manifest.includes(`spec sha256 ${a.specSha256}`));

  const rec = recordHarness(builtinSpec('midpoint-wrapping'));
  assert.equal(rec.unwind, 1);
  assert.deepEqual(rec.inputs, [
    { name: 'a', type: 'u8', bits: 8, signed: false, min: '0', max: '255' },
    { name: 'b', type: 'u8', bits: 8, signed: false, min: '0', max: '255' },
  ]);
  assert.deepEqual(rec.assumptions, ['(a <= b)']);
  assert.equal(rec.settings.rustToolchain, 'nightly-2024-10-03');
  assert.equal(rec.execution.performed, false);
  assert.equal(rec.plan.reviewed, false);
  assert.equal(rec.harness, 'fva_kani::check_midpoint');
  assert.ok(rec.plan.argv.includes('fva_kani::check_midpoint'));
  assert.equal(rec.files.length, 2);
  assert.ok(rec.files.every((f) => /^[0-9a-f]{64}$/.test(f.sha256) && !('text' in f)));

  const signed = recordHarness(builtinSpec('clamp-i8-cap100'));
  assert.deepEqual(signed.inputs, [{ name: 'x', type: 'i8', bits: 8, signed: true, min: '-128', max: '127' }]);
  assert.deepEqual(recordHarness(withSettings(builtinSpec('clamp-u8-cap100'), { overflow: 'wrap' })).plan.blockers.map((x) => x.code), ['overflow-flag-unmapped']);
});

test('key order does not change the digest; any semantic setting does', () => {
  const spec = builtinSpec('midpoint-wrapping');
  const reordered = { settings: Object.fromEntries(Object.entries(spec.settings).reverse()), harness: spec.harness, function: spec.function, id: spec.id, kind: spec.kind };
  assert.equal(generateHarness(reordered).specSha256, generateHarness(spec).specSha256);
  for (const patch of [{ overflow: 'wrap' }, { optLevel: '1' }, { target: 'aarch64-unknown-linux-gnu' }, { features: ['alt'] }, { kaniVersion: '0.57.0' }]) {
    assert.notEqual(generateHarness(withSettings(spec, patch)).specSha256, generateHarness(spec).specSha256, JSON.stringify(patch));
  }
});

test('literal rendering keeps signed widths exact', () => {
  assert.equal(renderRust({ lit: '-128', type: 'i8' }), 'i8::MIN');
  assert.equal(renderRust({ lit: '-5', type: 'i16' }), '(-5i16)');
  assert.equal(renderRust({ lit: '255', type: 'u8' }), '255u8');
  assert.equal(renderRust(arith('sub', 'saturating', v('x'), lit('1', 'i8'))), 'x.saturating_sub(1i8)');
});

test('spec validation fails closed on anything outside the fragment', () => {
  const base = () => builtinSpec('midpoint-wrapping');
  const code = (mutate) => { const s = base(); mutate(s); const r = validateSpec(s); return r.ok ? 'ok' : r.error.code; };
  assert.equal(code(() => {}), 'ok');
  assert.equal(code((s) => { s.function.body = op('shl', v('a'), v('b')); }), 'unsupported-operator');
  assert.equal(code((s) => { s.function.body = arith('add', 'plain', v('a'), lit('1', 'u16')); }), 'type-mismatch');
  assert.equal(code((s) => { s.function.body = arith('add', 'checked', v('a'), v('b')); }), 'unsupported-mode');
  assert.equal(code((s) => { s.function.params[0].type = 'usize'; }), 'unsupported-type');
  assert.equal(code((s) => { s.function.params[0].name = 'result'; }), 'invalid-identifier');
  assert.equal(code((s) => { s.function.params[0].name = 'fn'; }), 'invalid-identifier');
  assert.equal(code((s) => { s.function.params[1].name = 'a'; }), 'duplicate-identifier');
  assert.equal(code((s) => { s.function.body = op('div', v('a'), lit('256', 'u8')); }), 'invalid-literal');
  assert.equal(code((s) => { s.function.body = op('div', v('a'), lit('02', 'u8')); }), 'invalid-literal');
  assert.equal(code((s) => { s.function.body = { ...op('div', v('a'), v('b')), note: 'x' }; }), 'unknown-field');
  assert.equal(code((s) => { s.function.body = v('result'); }), 'unbound-variable');
  assert.equal(code((s) => { s.harness.unwind = 0; }), 'invalid-unwind');
  assert.equal(code((s) => { s.harness.property = v('a'); }), 'type-mismatch');
  assert.equal(code((s) => { s.settings.rustToolchain = 'nightly'; }), 'unpinned-setting');
  assert.equal(code((s) => { s.settings.kaniVersion = 'latest'; }), 'unpinned-setting');
  assert.equal(code((s) => { s.settings.features = ['b', 'a']; }), 'unpinned-setting');
  assert.equal(code((s) => { delete s.settings.target; }), 'missing-field');
  assert.equal(code((s) => { s.settings.extra = '1'; }), 'unknown-field');
  let deep = v('a');
  for (let i = 0; i < 40; i += 1) deep = op('min', deep, v('b'));
  assert.equal(code((s) => { s.function.body = deep; }), 'too-deep');
  assert.throws(() => generateHarness({ kind: 'other' }), TypeError);
});

// ---------------------------------------------------------------- FVA-049

test('changed build with fixed source is stale; the clamp pilot stops at a documented Anneal blocker', () => {
  const base = builtinSpec('clamp-u8-cap100');
  assert.equal(compareRecordedBuilds(base, structuredClone(base)).status, 'same');
  const stale = compareRecordedBuilds(base, withSettings(base, { optLevel: '1' }));
  assert.deepEqual(stale, { status: 'stale', changedSettings: ['optLevel'], oldEvidenceApplies: false, sourceUnchanged: true });
  const edited = structuredClone(base);
  edited.function.body.args[1].lit = '99';
  assert.equal(compareRecordedBuilds(base, edited).status, 'different-subject');

  const pilot = runClampPilot();
  assert.equal(pilot.changedBuild.status, 'stale');
  assert.equal(pilot.changedBuild.sourceUnchanged, true);
  assert.deepEqual(pilot.changedBuild.changedSettings, ['target']);
  assert.equal(pilot.supportedInputs.exact, 'x: u8 in [0, 255]');
  assert.equal(pilot.supportedInputs.points, '256');
  assert.equal(pilot.supportedInputs.failures, 0);
  assert.equal(pilot.expansion, 'stopped');
  assert.deepEqual(pilot.blockers.map((b) => b.stage), ['anneal']);
  assert.equal(pilot.promotable, false);

  const supported = {
    kind: ANNEAL_INPUT_KIND, subjectSpecSha256: pilot.subject.specSha256, status: 'supported', outcome: 'verified',
    supportedInputs: 'x: u8, all values', semantics: 'synthetic test record', qualification: 'unqualified synthetic test record',
  };
  const compared = runClampPilot({ anneal: supported });
  assert.equal(compared.expansion, 'compared');
  assert.equal(compared.comparison.agreement.annealVsOracle, 'agree-on-domain');
  assert.equal(compared.promotable, false);
});

// ---------------------------------------------------------------- FVA-041

test('decoder: bounded success only with property SUCCESS, satisfied reachability and a consistent summary', () => {
  const r = kaniRun('midpoint-widened');
  const d = decodeOf(r);
  assert.equal(d.outcome, 'bounded-success', d.reasons.join());
  assert.equal(d.harness, 'fva_kani::check_midpoint');
  const a = assessKaniRun({ spec: r.spec, run: r.run });
  assert.equal(a.status, 'bounded-result');
  assert.match(a.claim, /unwind bound 1/);
  assert.equal(a.promotable, false);
  assert.equal(assessKaniRun({ spec: r.spec, run: { ...r.run, exitCode: 1 } }).status, 'unknown', 'exit code contradicts success');
});

test('assessment refuses synthetic output unless the caller opts in', () => {
  const r = kaniRun('midpoint-widened');
  const strict = assessRun({ spec: r.spec, run: r.run });
  assert.equal(strict.status, 'unknown');
  assert.deepEqual(strict.reasons, ['dialect-not-native']);
  assert.equal(strict.claim, null);
  assert.equal(strict.synthetic, false);
  assert.equal(assessKaniRun({ spec: r.spec, run: r.run }).synthetic, true);
});

test('expected panic checks come from the typed fragment', () => {
  const of = (id, overflow = 'panic') => {
    const g = generateHarness(withSettings(builtinSpec(id), { overflow }));
    return expectedPanicChecks(g.spec, g.typed).map((e) => [e.scope, e.kind, e.count]);
  };
  assert.deepEqual(of('midpoint-plain'), [['midpoint', 'add-overflow', 1], ['fva_kani::check_midpoint', 'add-overflow', 1]]);
  assert.deepEqual(of('midpoint-wrapping'), [['fva_kani::check_midpoint', 'add-overflow', 1]]);
  assert.deepEqual(of('midpoint-plain', 'wrap'), []);
  assert.deepEqual(of('clamp-i8-cap100'), []);
  const g = generateHarness(OPS[1]);
  assert.deepEqual(expectedPanicChecks(g.spec, g.typed).map((e) => [e.scope, e.kind, e.count]), [
    ['subject', 'div-zero', 1], ['subject', 'div-overflow', 1],
    ['fva_kani::check_subject', 'rem-zero', 1], ['fva_kani::check_subject', 'rem-overflow', 1],
  ]);
});

test('a property that never reads the result is not a result about the function', () => {
  const spec = builtinSpec('midpoint-widened');
  spec.harness.property = lit('true', 'bool');
  const g = generateHarness(spec);
  const output = syntheticKaniOutput({ harness: harnessPath(g.spec), checks: standardChecks(spec) });
  const a = assessKaniRun({ spec, run: { specSha256: g.specSha256, argv: acceptedArgv(g.spec)[0], settings: g.spec.settings, exitCode: 0, output } });
  assert.equal(a.status, 'unknown');
  assert.deepEqual(a.reasons, ['property-ignores-result']);
});

test('decoder: a failed unwind assertion prevents a successful claim', () => {
  const h = 'fva_kani::check_midpoint';
  const r = kaniRun('midpoint-widened', { extra: [unwindCheck(h, 'FAILURE')] });
  const d = decodeOf(r);
  assert.equal(d.outcome, 'unwind-failure');
  assert.equal(d.unwindFailed, true);
  assert.equal(d.property, 'SUCCESS');
  const a = assessKaniRun({ spec: r.spec, run: r.run });
  assert.equal(a.status, 'blocked-unwind');
  assert.equal(a.claim, null);

  const forged = kaniRun('midpoint-widened', { extra: [unwindCheck(h, 'FAILURE')], verdict: 'SUCCESSFUL', exitCode: 0 });
  const f = decodeOf(forged);
  assert.equal(f.outcome, 'unknown');
  assert.ok(f.reasons.includes('verdict-contradicts-failed-checks'));
  assert.notEqual(assessKaniRun({ spec: forged.spec, run: forged.run }).status, 'bounded-result');

  const undetermined = kaniRun('midpoint-widened', { extra: [unwindCheck(h, 'UNDETERMINED')] });
  assert.equal(decodeOf(undetermined).outcome, 'unknown');
});

test('decoder: truthful unknowns and vacuity', () => {
  const ok = kaniRun('midpoint-widened');
  const reasons = (text, harness) => {
    const d = decodeKaniOutput(text, { harness: harness ?? 'fva_kani::check_midpoint' });
    return { outcome: d.outcome, reasons: d.reasons };
  };
  const cases = [
    [ok.output.replace(/VERIFICATION:- SUCCESSFUL[\s\S]*$/, ''), 'verdict-missing'],
    [ok.output.replace(' ** 0 of 3 failed', ' ** 1 of 3 failed'), 'failure-count-mismatch'],
    [ok.output.replace('\t - Status: SATISFIED', '\t - Status: SATISFIED\n\t - Status: SUCCESS'), 'duplicate-status-1'],
    [ok.output.replace('\t - Status: SUCCESS', '\t - Status: PASSED'), 'unknown-status-2'],
    [ok.output.replace('RESULTS:\n', 'RESULTS:\nall good\n'), 'unrecognized-results-line'],
    [ok.output.replace('Check 2:', 'Check 3:'), 'check-numbering'],
    [ok.output.replace(/"fva:property:[0-9a-f]+"/, '"other"'), 'property-check-missing'],
    [ok.output.replace('Checking harness', 'Checking harness fva_kani::extra...\nChecking harness'), 'multiple-harnesses'],
    [ok.output.replace('RESULTS:', 'RESULTS:\x1b]0;title\x07'), 'control-characters'],
    [ok.output.replace('VERIFICATION:- SUCCESSFUL', 'VERIFICATION:- SUCCESSFUL\nVERIFICATION:- SUCCESSFUL'), 'multiple-verdicts'],
    [ok.output.replace('SUMMARY:', 'SUMMARY:\nRESULTS:'), 'results-block-missing-or-repeated'],
    ['x'.repeat(DECODE_LIMITS.bytes + 1), 'output-too-large'],
  ];
  for (const [text, code] of cases) {
    const r = reasons(text);
    assert.equal(r.outcome, 'unknown', code);
    assert.ok(r.reasons.includes(code), `${code}: ${r.reasons.join()}`);
  }
  assert.ok(reasons(ok.output, 'fva_kani::other').reasons.includes('harness-mismatch'));
  assert.ok(decodeKaniOutput(new Uint8Array([0x52, 0xff, 0xfe]), { harness: 'fva_kani::x' }).reasons.includes('malformed-utf8'));
  assert.equal(decodeKaniOutput(ok.output.replace('Status: SUCCESS', 'Status: \x1b[32mSUCCESS\x1b[0m'), { harness: 'fva_kani::check_midpoint' }).outcome,
    'bounded-success', 'colour codes alone are not a reason for unknown');

  const unsat = kaniRun('midpoint-widened', { cover: 'UNSATISFIABLE', property: 'UNREACHABLE' });
  const u = decodeOf(unsat);
  assert.equal(u.outcome, 'vacuous');
  assert.ok(u.reasons.includes('reachability-unsatisfiable'));
  assert.equal(assessKaniRun({ spec: unsat.spec, run: unsat.run }).status, 'vacuous');
  const unreachable = decodeOf(kaniRun('midpoint-widened', { property: 'UNREACHABLE' }));
  assert.equal(unreachable.outcome, 'vacuous');
  assert.ok(unreachable.reasons.includes('property-unreachable'));
  const und = decodeOf(kaniRun('midpoint-widened', { property: 'UNDETERMINED' }));
  assert.equal(und.outcome, 'unknown');
  assert.ok(und.reasons.includes('undetermined-check'));
});

test('assessment refuses mismatched settings before reading the output', () => {
  const r = kaniRun('midpoint-wrapping', { property: 'FAILURE', values: [1n, 255n] });
  const wrap = assessKaniRun({ spec: r.spec, run: { ...r.run, settings: { ...r.run.settings, overflow: 'wrap' } } });
  assert.equal(wrap.status, 'settings-mismatch');
  assert.deepEqual(wrap.reasons, ['setting-differs:overflow']);
  assert.equal(wrap.decoded, null);
  assert.equal(assessKaniRun({ spec: r.spec, run: { ...r.run, settings: undefined } }).status, 'settings-mismatch');
  const odd = compareSettings(r.g.spec.settings, { ...r.run.settings, optLevel: 1.5, extra: true });
  assert.deepEqual(odd.differences, [{ field: 'optLevel', kind: 'differs' }, { field: 'extra', kind: 'extra' }]);
});

// ---------------------------------------------------------------- FVA-042

test('replay reproduces the midpoint counterexample under matching settings without executing code', () => {
  const r = kaniRun('midpoint-wrapping', { property: 'FAILURE', values: [1n, 255n] });
  const a = assessKaniRun({ spec: r.spec, run: r.run });
  assert.equal(a.status, 'counterexample-replayed', a.reasons.join());
  assert.equal(a.replay.executedImports, false);
  assert.equal(a.replay.method, 'isolated-fragment-evaluation');
  assert.deepEqual(a.replay.observations.map((o) => [o.name, o.value, o.bytes]), [['a', '1', [1]], ['b', '255', [255]]]);
  assert.deepEqual(a.replay.observed, { outcome: 'assert-failed', result: '0', sides: ['0', '128'] });
  assert.match(a.claim, /compiled binary was not executed/);

  const holds = assessKaniRun({ spec: r.spec, run: kaniRun('midpoint-wrapping', { property: 'FAILURE', values: [0n, 0n] }).run });
  assert.equal(holds.status, 'counterexample-not-reproduced');
  assert.ok(holds.reasons.includes('property-holds'));
  const outside = assessKaniRun({ spec: r.spec, run: kaniRun('midpoint-wrapping', { property: 'FAILURE', values: [255n, 1n] }).run });
  assert.equal(outside.status, 'counterexample-not-reproduced');
  assert.ok(outside.reasons.includes('assumption-violated:0'));
  const noPlayback = assessKaniRun({ spec: r.spec, run: kaniRun('midpoint-wrapping', { property: 'FAILURE' }).run });
  assert.equal(noPlayback.status, 'counterexample-not-reproduced');
  assert.ok(noPlayback.reasons.includes('playback-absent'));
});

test('replay requires the failure kind that Kani reported', () => {
  const ovf = overflowCheck('midpoint', 'add-overflow', 'FAILURE');
  const r = kaniRun('midpoint-plain', { extra: [ovf], values: [1n, 255n] });
  const a = assessKaniRun({ spec: r.spec, run: r.run });
  assert.equal(a.status, 'counterexample-replayed', a.reasons.join());
  assert.deepEqual(a.replay.observed, { outcome: 'panic', stage: 'function', panic: 'add-overflow' });

  const wrongKind = kaniRun('midpoint-plain', { property: 'FAILURE', values: [1n, 255n] });
  const w = assessKaniRun({ spec: wrongKind.spec, run: wrongKind.run });
  assert.equal(w.status, 'counterexample-not-reproduced');
  assert.ok(w.reasons.includes('failure-kind-not-reported-by-kani'));
});

// ---------------------------------------------------------------- FVA-052

test('a misinterpreted signed width cannot become a witness', () => {
  const g = gen('clamp-i8-cap99');
  const params = g.typed.params;
  const pb = (values) => ({ status: 'decoded', values, reasons: [] });

  const good = decodePlaybackValues(params, pb([{ bytes: [100], comment: '100' }]));
  assert.equal(good.ok, true);
  const w = validateObservation(g.typed, good, 'panic');
  assert.equal(w.status, 'witness');
  assert.deepEqual(w.observed.sides, ['99', '100']);

  assert.deepEqual(decodePlaybackValues(params, pb([{ bytes: [255], comment: '255' }])).reasons, ['interpretation-mismatch:x']);
  assert.deepEqual(decodePlaybackValues(params, pb([{ bytes: [228], comment: '-28' }])).observations.map((o) => o.value), ['-28']);
  assert.deepEqual(decodePlaybackValues(params, pb([{ bytes: [100, 0], comment: '100' }])).reasons, ['width-mismatch:x']);
  assert.deepEqual(decodePlaybackValues(params, pb([{ bytes: [100], comment: '100u8' }])).reasons, ['unrecognized-value-comment:x']);
  assert.deepEqual(decodePlaybackValues(params, pb([])).reasons, ['value-count-mismatch']);
  assert.deepEqual(decodePlaybackValues(params, { status: 'unknown', values: [], reasons: [] }).reasons, ['playback-unknown']);

  const bv = (x) => decodeBitVectorAssignment(params, { x });
  assert.equal(bv('#x64').observations[0].value, '100');
  assert.equal(bv('#x80').observations[0].value, '-128');
  assert.equal(bv('#b11111111').observations[0].value, '-1');
  assert.equal(bv('(_ bv228 8)').observations[0].value, '-28');
  assert.deepEqual(bv('#x0064').reasons, ['width-mismatch:x']);
  assert.deepEqual(bv('(_ bv100 16)').reasons, ['width-mismatch:x']);
  assert.deepEqual(bv('(_ bv256 8)').reasons, ['value-exceeds-width:x']);
  assert.deepEqual(bv('228').reasons, ['unsized-value:x']);
  assert.deepEqual(bv('-28').reasons, ['unsized-value:x']);
  assert.deepEqual(decodeBitVectorAssignment(params, { x: '#x64', y: '#x01' }).reasons, ['unexpected-variable:y']);
  assert.deepEqual(decodeBitVectorAssignment(params, {}).reasons, ['missing-value:x']);

  // -28 as i8 clamps to 0 and satisfies the property: rejected, never a witness.
  const neg = validateObservation(g.typed, bv('#xe4'), 'panic');
  assert.equal(neg.status, 'rejected');
  assert.deepEqual(neg.reasons, ['property-holds']);
  assert.equal(validateObservation(g.typed, bv('#x0064'), 'panic').status, 'rejected');

  const u = gen('midpoint-wrapping');
  assert.equal(validateObservation(u.typed, decodeBitVectorAssignment(u.typed.params, { a: '#x01', b: '#xff' }), 'panic').status, 'witness');
  assert.equal(validateObservation(u.typed, decodeBitVectorAssignment(u.typed.params, { a: '#xff', b: '#x01' }), 'panic').status, 'rejected');

  for (const [type, value] of [['i8', -128n], ['i16', -2n], ['u32', 4294967295n], ['i128', -(1n << 127n)], ['u64', 1n << 63n]]) {
    assert.equal(fromLeBytes(type, toLeBytes(type, value)).value, value, type);
  }
  assert.equal(fromLeBytes('bool', [2]).ok, false);
});

// ---------------------------------------------------------------- FVA-050

test('finite oracle reproduces the design regression targets', () => {
  const run = (id) => { const g = gen(id); return runFiniteOracle(g.typed, g.spec.settings.overflow); };
  const wrapped = run('midpoint-wrapping');
  assert.equal(wrapped.domain.points, '65536');
  assert.equal(wrapped.tested, 32896);
  assert.equal(wrapped.excluded, 65536 - 32896);
  assert.equal(wrapped.failures, 16384);
  assert.deepEqual(wrapped.first, { inputs: { a: '1', b: '255' }, outcome: 'assert-failed', stage: 'property', result: '0', sides: ['0', '128'] });
  const widened = run('midpoint-widened');
  assert.equal(widened.tested, 32896);
  assert.equal(widened.failures, 0);
  assert.equal(widened.verdict, 'no-failure-on-domain');
  const plain = run('midpoint-plain');
  assert.deepEqual(plain.kinds, { 'add-overflow': 16384 });
  assert.equal(run('clamp-i8-cap100').failures, 0);
  const cap99 = run('clamp-i8-cap99');
  assert.equal(cap99.tested, 256);
  assert.equal(cap99.failures, 28);
  assert.deepEqual(cap99.first.inputs, { x: '100' });
  assert.deepEqual(cap99.first.sides, ['99', '100']);

  const g = gen('midpoint-wrapping');
  const big = runFiniteOracle({ ...g.typed, params: [{ name: 'a', type: 'u32' }, { name: 'b', type: 'u8' }] }, 'panic');
  assert.equal(big.status, 'refused');
  assert.match(big.reasons[0], /^domain-too-large/);
  const restricted = runFiniteOracle(g.typed, 'panic', { restrict: { a: { min: '0', max: '1' } } });
  assert.equal(restricted.domain.coverage, 'restricted');
  assert.equal(restricted.failures, 1);
  assert.deepEqual(runFiniteOracle(g.typed, 'panic', { restrict: { a: { min: '0', max: '300' } } }).reasons, ['range-outside-type:a']);
  assert.deepEqual(runFiniteOracle(g.typed, 'panic', { restrict: { z: { min: '0', max: '1' } } }).reasons, ['unknown-parameter:z']);
});

const opsSpec = (id, params, returns, body, property, assume = []) => ({
  kind: 'fva.kani.harness/1', id,
  function: { name: 'subject', params, returns, body },
  harness: { name: 'check_subject', assume, property, unwind: 1 },
  settings: builtinSpec('midpoint-wrapping').settings,
});
const I8 = [{ name: 'x', type: 'i8' }, { name: 'y', type: 'i8' }];
const OPS = [
  opsSpec('ops-arith', I8, 'i8', arith('add', 'plain', arith('mul', 'wrapping', v('x'), v('y')), arith('sub', 'saturating', v('x'), v('y'))),
    op('ge', v('result'), lit('-100', 'i8'))),
  opsSpec('ops-div', I8, 'i8', op('div', v('x'), v('y')), op('eq', v('result'), op('rem', v('x'), v('y')))),
  opsSpec('ops-cast', I8, 'i8', cast('i8', arith('add', 'plain', cast('i16', v('x')), cast('i16', v('y')))),
    op('or', op('not', op('and', op('gt', v('x'), lit('0', 'i8')), op('gt', v('y'), lit('0', 'i8')))), op('gt', v('result'), lit('0', 'i8')))),
  opsSpec('ops-mixed', [{ name: 'x', type: 'u8' }, { name: 'flag', type: 'bool' }], 'u8',
    op('if', v('flag'), arith('mul', 'saturating', v('x'), lit('3', 'u8')), op('max', arith('sub', 'plain', v('x'), lit('10', 'u8')), lit('5', 'u8'))),
    op('ne', v('result'), lit('7', 'u8')), [op('lt', v('x'), lit('200', 'u8'))]),
];

test('replay evaluator and finite oracle agree at every point (differential, both overflow modes)', () => {
  let points = 0;
  for (const spec of OPS) {
    const g = generateHarness(spec);
    for (const overflow of ['panic', 'wrap']) {
      const oracle = compileHarness(g.typed, overflow);
      const axes = g.typed.params.map((p) => (p.type === 'bool' ? [false, true] : Array.from({ length: 256 }, (_, i) => BigInt(p.type === 'i8' ? i - 128 : i))));
      const walk = (k, vals) => {
        if (k === axes.length) {
          const e = runHarness(g.typed, new Map(g.typed.params.map((p, i) => [p.name, vals[i]])), overflow);
          const o = oracle(vals);
          const eKind = e.outcome === 'panic' ? e.panic : e.outcome === 'assumption-violated' ? 'excluded' : e.outcome;
          assert.equal(eKind, o.outcome, `${spec.id} ${overflow} ${vals.join(',')}`);
          if (e.result !== undefined && o.result !== undefined) assert.equal(String(e.result), o.result);
          points += 1;
          return;
        }
        for (const x of axes[k]) walk(k + 1, [...vals, x]);
      };
      walk(0, []);
    }
  }
  assert.equal(points, 2 * (3 * 65536 + 512));
});

test('Rust division semantics: truncation, divide by zero and MIN / -1 regardless of overflow mode', () => {
  const g = generateHarness(OPS[1]);
  const at = (x, y, overflow = 'panic') => runHarness(g.typed, new Map([['x', x], ['y', y]]), overflow);
  assert.deepEqual(at(-7n, 2n), { outcome: 'assert-failed', result: -3n, sides: [-3n, -1n] });
  assert.deepEqual(at(5n, 0n), { outcome: 'panic', stage: 'function', panic: 'div-zero' });
  assert.deepEqual(at(-128n, -1n, 'wrap'), { outcome: 'panic', stage: 'function', panic: 'div-overflow' });
  // 100 * 1 (wrapping) + (100 - 1) (saturating) = 199, or -57 when wrapped.
  const sat = generateHarness(OPS[0]);
  assert.equal(runHarness(sat.typed, new Map([['x', 100n], ['y', 1n]]), 'panic').panic, 'add-overflow');
  assert.equal(runHarness(sat.typed, new Map([['x', 100n], ['y', 1n]]), 'wrap').outcome, 'pass');
});

test('common-domain comparison reports semantics, coverage, denominators and unsupported cases side by side', () => {
  const r = kaniRun('midpoint-wrapping', { property: 'FAILURE', values: [1n, 255n] });
  const kani = assessKaniRun({ spec: r.spec, run: r.run });
  const c = compareCommonDomain({ spec: r.spec, kani });
  assert.equal(c.agreement.kaniVsOracle, 'agree');
  assert.equal(c.agreement.annealVsOracle, 'not-run');
  assert.deepEqual(c.columns.oracle.denominators, { points: '65536', tested: 32896, excluded: 32640, passed: 16512, failures: 16384 });
  assert.deepEqual(c.columns.kani.witness, { a: '1', b: '255' });
  assert.ok(c.columns.kani.semantics.includes('overflow panic'));
  assert.ok(c.columns.oracle.semantics.includes('fva.kani.arith/1'));
  assert.deepEqual(c.unsupported.map((u) => u.engine), ['anneal']);
  assert.equal(c.qualification.kani, 'experimental-unqualified');
  assert.equal(c.promotable, false);

  // A bounded success contradicted by the oracle is a disagreement, not a pass.
  const forgedSuccess = kaniRun('midpoint-wrapping');
  assert.equal(compareCommonDomain({ spec: forgedSuccess.spec, kani: assessKaniRun({ spec: forgedSuccess.spec, run: forgedSuccess.run }) }).agreement.kaniVsOracle, 'disagree');
  const widened = kaniRun('midpoint-widened');
  assert.equal(compareCommonDomain({ spec: widened.spec, kani: assessKaniRun({ spec: widened.spec, run: widened.run }) }).agreement.kaniVsOracle, 'agree');

  const restricted = compareCommonDomain({ spec: r.spec, kani, restrict: { a: { min: '2', max: '255' } } });
  assert.equal(restricted.agreement.kaniVsOracle, 'witness-outside-domain');
  assert.ok(restricted.coverageNotes.some((n) => n.includes('restricted')));

  const other = kaniRun('midpoint-widened');
  assert.equal(compareCommonDomain({ spec: r.spec, kani: assessKaniRun({ spec: other.spec, run: other.run }) }).agreement.kaniVsOracle, 'different-subject');
  const unwind = kaniRun('midpoint-wrapping', { extra: [unwindCheck('fva_kani::check_midpoint', 'FAILURE')] });
  const blocked = compareCommonDomain({ spec: r.spec, kani: assessKaniRun({ spec: unwind.spec, run: unwind.run }) });
  assert.equal(blocked.agreement.kaniVsOracle, 'not-comparable');
  assert.ok(blocked.unsupported.some((u) => u.engine === 'kani' && u.status === 'blocked-unwind'));

  const rec = (o = {}) => ({
    kind: ANNEAL_INPUT_KIND, subjectSpecSha256: c.specSha256, status: 'supported', outcome: 'verified',
    supportedInputs: 'a, b: u8 with a <= b', semantics: 'synthetic test record', qualification: 'unqualified synthetic test record', ...o,
  });
  assert.equal(compareCommonDomain({ spec: r.spec, anneal: rec() }).agreement.annealVsOracle, 'disagree');
  assert.equal(compareCommonDomain({ spec: r.spec, anneal: rec({ outcome: 'proof-failed' }) }).agreement.annealVsOracle, 'consistent-rejection');
  const blockedAnneal = compareCommonDomain({ spec: r.spec, anneal: rec({ status: 'unsupported', outcome: undefined, blocker: { stage: 'capture', message: 'input-dependent body <not captured>' } }) });
  assert.equal(blockedAnneal.agreement.annealVsOracle, 'unsupported');
  assert.equal(blockedAnneal.columns.anneal.blocker.message, 'input-dependent body \\u{3c}not captured\\u{3e}');
  assert.equal(compareCommonDomain({ spec: r.spec, anneal: rec({ status: 'blocked', outcome: undefined }) }).columns.anneal.status, 'invalid-record');
  assert.equal(compareCommonDomain({ spec: r.spec, anneal: rec({ subjectSpecSha256: 'a'.repeat(64) }) }).agreement.annealVsOracle, 'different-subject');
  assert.equal(compareCommonDomain({ spec: r.spec, anneal: rec({ promoted: true }) }).columns.anneal.status, 'invalid-record');
});

// ---------------------------------------------------------------- hygiene

test('kani modules contain no executor, network, dynamic code or environment access', async () => {
  const roots = [
    fileURLToPath(new URL('../src/providers/kani/', import.meta.url)),
    fileURLToPath(new URL('../../workers/kani/', import.meta.url)),
  ];
  const forbidden = [
    /child_process/, /\bspawn(Sync)?\s*\(/, /(?<!\.)\bexec(File)?(Sync)?\s*\(/, /\.exec(File|Sync|FileSync)\s*\(/, /\beval\s*\(/, /new\s+Function/, /\bimport\s*\(/, /\brequire\s*\(/,
    /\bfetch\s*\(/, /node:(net|http|https|http2|dgram|tls|vm|worker_threads|cluster|dns)/, /process\.env/,
    /\b(writeFile|appendFile|mkdir|unlink|rename|rmdir|rm|chmod|symlink|copyFile)(Sync)?\s*\(/,
  ];
  const pure = /from 'node:fs|from 'node:fs\/promises'|\bprocess\./;
  const scanned = new Set();
  for (const root of roots) {
    for (const rel of await readdir(root, { recursive: true })) {
      if (!rel.endsWith('.mjs')) continue;
      const text = await readFile(path.join(root, rel), 'utf8');
      scanned.add(rel);
      for (const re of forbidden) assert.ok(!re.test(text), `${rel} matches ${re}`);
      if (root.includes(`${path.sep}providers${path.sep}kani`)) assert.ok(!pure.test(text), `${rel} must stay pure`);
    }
  }
  for (const file of ['compare','decode','evaluate','harness','oracle','replay','types','witness','cli','fixtures','pilot','record'])
    assert.ok(scanned.has(file + '.mjs'), 'missing module ' + file);
});
