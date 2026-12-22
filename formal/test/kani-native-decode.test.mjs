// FVA-041/042 regression tests against captured native Kani 0.68.0 regular output
// (formal/test/fixtures/kani-native/*.txt, run with -Z concrete-playback
// --concrete-playback print; paths normalized, trailing whitespace stripped).
// The fixtures are read only; every tampered variant is derived in memory.
// The captures predate the subject digest in the check messages. They still decode, but
// assessment refuses them as unbound. The assessment tests therefore use a DERIVED text:
// the capture with the digest added to the two messages. It is not a new Kani capture.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { decodeKaniOutput, DIALECTS } from '../src/providers/kani/decode.mjs';
import { acceptedArgv, generateHarness } from '../src/providers/kani/harness.mjs';
import { assessKaniRun } from '../src/providers/kani/replay.mjs';
import { builtinSpec, withSettings } from '../../workers/kani/fixtures.mjs';

// Settings inferred from the transcripts (banner and toolchain path). The other
// settings keep the fixture defaults; they are test inputs, not a provisioning lock.
const NATIVE_SETTINGS = Object.freeze({ kaniVersion: '0.68.0', rustToolchain: 'nightly-2026-08-21', target: 'aarch64-apple-darwin' });

const read = (id) => readFileSync(new URL(`./fixtures/kani-native/${id}.txt`, import.meta.url), 'utf8');
const specOf = (id) => withSettings(builtinSpec(id), NATIVE_SETTINGS);
const harnessOf = (id) => (id.startsWith('clamp') ? 'fva_kani::check_clamp' : 'fva_kani::check_midpoint');
const decode = (id, text = read(id), extra = {}) => decodeKaniOutput(text, { harness: harnessOf(id), ...extra });
/** Derived text: the capture as it would read with the subject digest of `spec` in both messages. */
const bind = (text, spec) => text.replaceAll(/fva:(property|reachable)/g, `$&:${generateHarness(spec).subjectSha256}`);
const runOf = (spec, output, over = {}) => {
  const g = generateHarness(spec);
  const failed = /^VERIFICATION:- FAILED$/m.test(output);
  return { specSha256: g.specSha256, argv: acceptedArgv(g.spec)[1], settings: structuredClone(spec.settings), exitCode: failed ? 1 : 0, output, ...over };
};
const assess = (id, output = read(id), exitCode) => {
  const spec = specOf(id);
  return assessKaniRun({ spec, run: runOf(spec, bind(output, spec), exitCode === undefined ? {} : { exitCode }) });
};
const replaceOnce = (text, from, to) => {
  assert.ok(text.includes(from), `fixture lacks ${JSON.stringify(from)}`);
  return text.replace(from, to);
};
const expectUnknown = (d, code) => {
  assert.equal(d.outcome, 'unknown', `${code}: outcome ${d.outcome}`);
  assert.ok(d.reasons.includes(code), `${code} not in ${d.reasons.join()}`);
};

const SUCCESS = ['midpoint-widened', 'clamp-i8-cap100'];
const FAILURES = ['midpoint-wrapping', 'midpoint-plain', 'clamp-i8-cap99'];
const ALL = [...SUCCESS, ...FAILURES];

// ------------------------------------------------------------ genuine transcripts

test('native: successful transcripts decode as bounded success and assess as bounded results', () => {
  for (const id of SUCCESS) {
    const d = decode(id, read(id), { kaniVersion: '0.68.0' });
    assert.equal(d.outcome, 'bounded-success', `${id}: ${d.reasons.join()}`);
    assert.equal(d.dialect, DIALECTS.native);
    assert.deepEqual(d.toolVersion, { kani: '0.68.0', flavor: 'standalone' });
    assert.equal(d.harness, harnessOf(id));
    assert.equal(d.verdict, 'SUCCESSFUL');
    assert.equal(d.property, 'SUCCESS');
    assert.equal(d.cover, 'SATISFIED');
    assert.deepEqual(d.summary.complete, { verified: 1, failures: 0, total: 1 });
    // The cover playback is a reachability witness only, never a counterexample.
    assert.equal(d.playback.status, 'absent');
    assert.equal(d.coverPlaybacks.length, 1);
    assert.equal(d.coverPlaybacks[0].description, 'fva:reachable');

    const a = assess(id);
    assert.equal(a.status, 'bounded-result', `${id}: ${a.reasons.join()}`);
    assert.equal(a.promotable, false);
    assert.equal(a.replay, null);
    assert.equal(assess(id, read(id), 1).status, 'unknown', `${id}: exit code 1 contradicts success`);
  }
  // Byte input decodes identically.
  assert.equal(decodeKaniOutput(new TextEncoder().encode(read('clamp-i8-cap100')), { harness: 'fva_kani::check_clamp' }).outcome, 'bounded-success');
});

test('native: failing transcripts are replayed from the assertion playback, not the cover playback', () => {
  const expected = {
    'midpoint-wrapping': { check: 7, category: 'fva-property', values: [['a', '255'], ['b', '255']], observed: { outcome: 'assert-failed' } },
    'midpoint-plain': { check: 6, category: 'arithmetic', values: [['a', '255'], ['b', '255']], observed: { outcome: 'panic', stage: 'function', panic: 'add-overflow' } },
    'clamp-i8-cap99': { check: 2, category: 'fva-property', values: [['x', '127']], observed: { outcome: 'assert-failed' } },
  };
  for (const id of FAILURES) {
    const e = expected[id];
    const d = decode(id);
    assert.equal(d.outcome, 'failure-reported', `${id}: ${d.reasons.join()}`);
    assert.equal(d.verdict, 'FAILED');
    assert.deepEqual(d.failures.map((f) => [f.number, f.category]), [[e.check, e.category]]);
    assert.equal(d.playback.status, 'decoded');
    assert.notEqual(d.playback.source.propertyClass, 'cover');
    assert.deepEqual(d.playback.source.checks, [e.check]);
    assert.equal(d.coverPlaybacks.length, 1, 'cover playback kept apart');

    const a = assess(id);
    assert.equal(a.status, 'counterexample-replayed', `${id}: ${a.reasons.join()}`);
    assert.deepEqual(a.replay.matchedChecks, [e.check]);
    assert.deepEqual(a.replay.observations.map((o) => [o.name, o.value]), e.values);
    for (const [k, v] of Object.entries(e.observed)) assert.equal(a.replay.observed[k], v, `${id}: observed.${k}`);
    assert.equal(a.replay.executedImports, false);
    assert.equal(a.promotable, false);
    assert.equal(assess(id, read(id), 0).status, 'unknown', `${id}: exit code 0 contradicts failure`);
  }
  assert.equal(decode('midpoint-plain').failures[0].panic, 'add-overflow');
});

test('native: the cover witness alone never becomes a counterexample', () => {
  // Drop the assertion playback block; only the cover block (inputs 0, 0) remains.
  const text = read('midpoint-wrapping');
  const start = text.indexOf('Concrete playback unit test', text.indexOf('Check for `cover`'));
  const end = text.indexOf('```\n', text.indexOf('concrete_playback_run', start)) + 4;
  const stripped = text.slice(0, start) + text.slice(end);
  const d = decode('midpoint-wrapping', stripped);
  assert.equal(d.outcome, 'failure-reported', d.reasons.join());
  assert.equal(d.playback.status, 'absent');
  assert.equal(d.coverPlaybacks.length, 1);
  const a = assess('midpoint-wrapping', stripped);
  assert.equal(a.status, 'counterexample-not-reproduced');
  assert.ok(a.reasons.includes('playback-absent'), a.reasons.join());

  // Relabelling the cover block as an assertion cannot make it a counterexample.
  const relabelled = replaceOnce(read('midpoint-widened'), '/// Check for `cover`: "fva:reachable"', '/// Check for `assertion`: "fva:reachable"');
  expectUnknown(decode('midpoint-widened', relabelled), 'playback-check-not-failed');
  // Relabelling the counterexample as a cover duplicates the cover block.
  const asCover = replaceOnce(read('clamp-i8-cap99'), '/// Check for `assertion`: ""fva:property""', '/// Check for `cover`: "fva:reachable"');
  expectUnknown(decode('clamp-i8-cap99', asCover), 'duplicate-playback-block');
  // A playback naming a different failing class is not tied to the failure.
  const wrongClass = replaceOnce(read('midpoint-plain'), '/// Check for `assertion`: "attempt to add with overflow"',
    '/// Check for `arithmetic_overflow`: "attempt to add with overflow"');
  expectUnknown(decode('midpoint-plain', wrongClass), 'playback-check-not-failed');
});

// ------------------------------------------------------------ binding to the spec

test('native: an untouched capture decodes as history but is never assessed as a result', () => {
  for (const id of ALL) {
    const spec = specOf(id);
    const a = assessKaniRun({ spec, run: runOf(spec, read(id)) });
    assert.notEqual(a.decoded.outcome, 'unknown', id);
    assert.equal(a.decoded.subjectSha256, null);
    assert.equal(a.status, 'unknown', id);
    assert.deepEqual(a.reasons, ['transcript-not-bound-to-spec'], id);
    assert.equal(a.claim, null);
  }
});

test('native: a transcript of another spec with the same harness name is refused', () => {
  // The wrapping body is wrong. The widened body passed under the same harness path.
  const wrong = specOf('midpoint-wrapping');
  const passing = bind(read('midpoint-widened'), specOf('midpoint-widened'));
  const a = assessKaniRun({ spec: wrong, run: runOf(wrong, passing) });
  assert.equal(a.status, 'unknown');
  assert.ok(a.reasons.includes('transcript-subject-mismatch'), a.reasons.join());

  // The same subject under other settings needs its own run.
  const spec = specOf('midpoint-widened');
  const other = generateHarness(withSettings(spec, { optLevel: '1' }));
  assert.deepEqual(assessKaniRun({ spec, run: runOf(spec, passing, { specSha256: other.specSha256 }) }).reasons, ['run-spec-digest-mismatch']);
  assert.deepEqual(assessKaniRun({ spec, run: runOf(spec, passing, { specSha256: undefined }) }).reasons, ['run-spec-digest-missing']);

  // Digests that disagree inside one transcript make it unreadable.
  const mixed = replaceOnce(passing, `"fva:reachable:${generateHarness(spec).subjectSha256}"\n\t - Location`, `"fva:reachable:${'0'.repeat(64)}"\n\t - Location`);
  assert.ok(assessKaniRun({ spec, run: runOf(spec, mixed) }).reasons.includes('subject-digest-inconsistent'));
});

test('native: a run with disabled checks, an unrecorded argv or missing panic checks is refused', () => {
  const spec = specOf('midpoint-plain');
  const text = bind(read('midpoint-widened'), spec);
  assert.equal(assessKaniRun({ spec, run: runOf(spec, text) }).status, 'bounded-result', 'control: every expected check present');
  const argv = acceptedArgv(spec)[1];
  assert.deepEqual(assessKaniRun({ spec, run: runOf(spec, text, { argv: undefined }) }).reasons, ['run-argv-missing']);
  for (const bad of [[...argv, '--no-default-checks'], [...argv, '--no-overflow-checks'], [], 'kani-driver lib.rs', [...argv].reverse()]) {
    assert.deepEqual(assessKaniRun({ spec, run: runOf(spec, text, { argv: bad }) }).reasons, ['run-argv-not-accepted'], JSON.stringify(bad));
  }
  // The body check is gone while the property still has one with the same description.
  const renamed = text.replace(/^(Check \d+: )midpoint\.assertion\.1$/m, '$1elsewhere.assertion.1');
  assert.notEqual(renamed, text);
  const a = assessKaniRun({ spec, run: runOf(spec, renamed) });
  assert.equal(a.status, 'unknown');
  assert.deepEqual(a.reasons, ['expected-check-missing:midpoint:add-overflow']);
});

// ------------------------------------------------------------ tampering

test('native: tampered transcripts decode as unknown with a specific reason', () => {
  const w = read('midpoint-widened');
  const p = read('midpoint-wrapping');
  const c = read('clamp-i8-cap99');
  const cases = [
    ['midpoint-widened', replaceOnce(w, 'Checking harness fva_kani::check_midpoint...', 'Checking harness fva_kani::check_other...'), 'harness-mismatch'],
    ['midpoint-widened', replaceOnce(w, 'Checking harness fva_kani::check_midpoint...', 'Checking harness check_midpoint...'), 'harness-mismatch'],
    ['midpoint-widened', replaceOnce(w, '\t - Status: SATISFIED', '\t - Status: PASSED'), 'unknown-status-4'],
    ['midpoint-widened', replaceOnce(w, '\t - Status: SATISFIED', '\t - Status: SATISFIED\n\t - Status: SUCCESS'), 'duplicate-status-4'],
    ['midpoint-widened', replaceOnce(w, ' ** 0 of 7 failed', ' ** 0 of 8 failed'), 'check-count-mismatch'],
    ['midpoint-widened', replaceOnce(w, ' ** 1 of 1 cover properties satisfied\n', ''), 'cover-summary-missing'],
    ['midpoint-widened', replaceOnce(w, 'VERIFICATION:- SUCCESSFUL', 'VERIFICATION:- SUCCESSFUL\nVERIFICATION:- SUCCESSFUL'), 'multiple-verdicts'],
    ['midpoint-widened', replaceOnce(w, 'Verification Time: 0.02903654s\n', ''), 'verification-time-missing'],
    ['midpoint-widened', replaceOnce(w, 'Manual Harness Summary:\n', ''), 'harness-summary-missing'],
    ['midpoint-widened', `${w}Complete - 1 successfully verified harnesses, 0 failures, 1 total.\n`, 'content-after-completion'],
    ['midpoint-widened', replaceOnce(w, 'VERIFICATION:- SUCCESSFUL', 'all checks look fine\nVERIFICATION:- SUCCESSFUL'), 'unrecognized-summary-line'],
    ['midpoint-widened', replaceOnce(w, 'Manual Harness Summary:\n', 'Manual Harness Summary:\nVERIFICATION:- SUCCESSFUL\n'), 'summary-out-of-order:verdict'],
    ['midpoint-widened', replaceOnce(w, 'Kani Rust Verifier 0.68.0 (standalone)', 'Kani Rust Verifier 0.68.0 (standalone)\nKani Rust Verifier 0.68.0'), 'multiple-version-banners'],
    ['midpoint-widened', `note\n${w}`, 'version-banner-misplaced'],
    ['midpoint-widened', replaceOnce(w, '\t - Location: lib.rs:19:9 in function fva_kani::check_midpoint\n', ''), 'incomplete-check-4'],
    ['midpoint-widened', replaceOnce(w, 'Check 8: fva_kani::check_midpoint.assertion.3', 'Check 8: midpoint.assertion.3'), 'fva-check-outside-harness-8'],
    ['midpoint-widened', replaceOnce(w, 'Check 8: fva_kani::check_midpoint.assertion.3', 'Check 8: fva_kani::check_midpoint'), 'unrecognized-check-name-8'],
    ['midpoint-widened', replaceOnce(w, '\t - Status: SUCCESS\n\t - Description: ""fva:property""', '\t - Status: FAILURE\n\t - Description: ""fva:property""'), 'verdict-contradicts-failed-checks'],
    ['midpoint-widened', replaceOnce(w, 'Complete - 1 successfully verified harnesses, 0 failures, 1 total.', 'Complete - 0 successfully verified harnesses, 1 failures, 1 total.'), 'completion-verdict-contradiction'],
    ['midpoint-widened', replaceOnce(w, 'Manual Harness Summary:\n', 'Manual Harness Summary:\nVerification failed for - fva_kani::check_midpoint\n'), 'harness-summary-mismatch'],
    // Removing the banner cannot fall back to the documented shape: the native property description is not accepted there.
    ['midpoint-widened', replaceOnce(w, 'Kani Rust Verifier 0.68.0 (standalone)\n', ''), 'property-check-missing'],
    ['midpoint-wrapping', replaceOnce(p, 'Failed Checks: "fva:property"', 'Failed Checks: attempt to add with overflow'), 'failed-checks-list-mismatch'],
    ['midpoint-wrapping', replaceOnce(p, ' File: "lib.rs", line 21, in fva_kani::check_midpoint\n', ''), 'failed-check-location-missing'],
    ['midpoint-wrapping', replaceOnce(p, 'Verification failed for - fva_kani::check_midpoint', 'Verification failed for - fva_kani::check_other'), 'harness-summary-mismatch'],
    ['midpoint-wrapping', replaceOnce(p, 'Manual Harness Summary:', 'INFO: The concrete playback feature never generated unit tests because there were no failing harnesses.\nManual Harness Summary:'), 'info-contradicts-verdict'],
    ['midpoint-wrapping', replaceOnce(p, '        vec![255],', '        vec![256],'), 'invalid-playback-bytes'],
    ['midpoint-wrapping', replaceOnce(p, '        // 255\n        vec![255],', '        // 255\n        // 255\n        vec![255],'), 'playback-comment-without-value'],
    ['midpoint-wrapping', replaceOnce(p, '        vec![255],', '        vec![255],\n        evil(),'), 'unrecognized-playback-line'],
    ['midpoint-wrapping', p.replace('kani::concrete_playback_run(concrete_vals, check_midpoint);', 'kani::concrete_playback_run(concrete_vals, check_other);'), 'playback-harness-mismatch'],
    ['midpoint-wrapping', p.replace('fn kani_concrete_playback_check_midpoint_', 'fn kani_concrete_playback_check_other_'), 'playback-harness-mismatch'],
    ['midpoint-wrapping', replaceOnce(p, '/// Test generated for harness `fva_kani::check_midpoint`', '/// Test generated for harness `fva_kani::other`'), 'playback-harness-mismatch'],
    ['midpoint-wrapping', replaceOnce(p, '#[test]\n', ''), 'malformed-playback-block'],
    ['clamp-i8-cap99', replaceOnce(c, '\t - Status: FAILURE', '\t - Status: SUCCESS'), 'failure-count-mismatch'],
    ['clamp-i8-cap99', replaceOnce(c, 'Check 3: std::cmp', 'Check 4: std::cmp'), 'check-numbering'],
  ];
  for (const [id, text, code] of cases) {
    expectUnknown(decode(id, text), code);
    const a = assess(id, text);
    assert.ok(!['bounded-result', 'counterexample-replayed'].includes(a.status), `${code}: assessed ${a.status}`);
  }
  expectUnknown(decode('midpoint-widened', w, { kaniVersion: '0.67.0' }), 'kani-version-mismatch');
  expectUnknown(decodeKaniOutput(w, { harness: 'fva_kani::check_clamp' }), 'harness-mismatch');
});

test('native: a second failure playback makes the counterexample ambiguous', () => {
  // Two failing checks, each with its own playback: the decoder does not pick one.
  const p = read('midpoint-plain');
  const block = p.slice(p.indexOf('Concrete playback unit test', p.indexOf('Check for `cover`')), p.indexOf('INFO: To automatically'));
  let text = replaceOnce(p, '\t - Status: SUCCESS\n\t - Description: ""fva:property""', '\t - Status: FAILURE\n\t - Description: ""fva:property""');
  text = replaceOnce(text, ' ** 1 of 7 failed', ' ** 2 of 7 failed');
  text = replaceOnce(text, 'Failed Checks: attempt to add with overflow', 'Failed Checks: "fva:property"\n File: "lib.rs", line 21, in fva_kani::check_midpoint\nFailed Checks: attempt to add with overflow');
  text = replaceOnce(text, 'INFO: To automatically', `${block.replace('Check for `assertion`: "attempt to add with overflow"', 'Check for `assertion`: ""fva:property""')}INFO: To automatically`);
  const d = decode('midpoint-plain', text);
  assert.equal(d.outcome, 'failure-reported', d.reasons.join());
  assert.equal(d.playback.status, 'unknown');
  assert.deepEqual(d.playback.reasons, ['multiple-failure-playbacks']);
  assert.equal(assess('midpoint-plain', text).status, 'counterexample-not-reproduced');
});

// ------------------------------------------------------------ truncation

test('native: every truncated transcript is unknown and never assessed as a result', () => {
  for (const id of ALL) {
    const full = read(id);
    const lines = full.split('\n');
    const lastContent = lines.findLastIndex((l) => l.trim() !== '');
    // Every line-boundary prefix that drops content.
    for (let k = 0; k <= lastContent; k += 1) {
      const d = decode(id, lines.slice(0, k).join('\n'));
      assert.equal(d.outcome, 'unknown', `${id} cut to ${k} lines`);
    }
    // Every character-level prefix over the tail, where completion and playback live.
    const end = full.trimEnd().length;
    for (let n = Math.max(0, end - 1200); n < end; n += 1) {
      const d = decode(id, full.slice(0, n));
      assert.equal(d.outcome, 'unknown', `${id} cut to ${n} chars: ${d.reasons.join()}`);
    }
    // Trailing newline loss alone is not truncation.
    assert.notEqual(decode(id, full.trimEnd()).outcome, 'unknown', `${id} without final newline`);
    const cut = full.slice(0, full.indexOf('Manual Harness Summary:'));
    assert.ok(!['bounded-result', 'counterexample-replayed'].includes(assess(id, cut).status), `${id} assess after truncation`);
  }
});

test('native playback tolerates the single trailing blank emitted by Kani and rejects a substituted version', () => {
  const id='clamp-i8-cap99';
  const raw=read(id).replace(/^(\/\/\/ Test generated for harness .+)$/gm, '$1 ');
  assert.equal(assess(id,raw).status,'counterexample-replayed');
  assert.equal(assess(id,raw.replace('0.68.0 (standalone)','0.67.0 (standalone)')).status,'unknown');
});
