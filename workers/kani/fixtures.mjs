// Built-in harness specs and SYNTHETIC Kani output for offline tests and the demo.
// The settings below are example values for fixtures. They are not a reviewed
// provisioning lock and have not been checked against each other or against a
// real installation. The output builder produces text shaped after Kani's
// documented regular output; it is not captured from any Kani run.

import {
  COVER_MESSAGE, PROPERTY_MESSAGE, boundMessage, expectedPanicChecks, harnessPath, subjectDigest, validateSpec,
} from '../../formal/src/providers/kani/harness.mjs';
import { PANIC_MESSAGES, toLeBytes } from '../../formal/src/providers/kani/types.mjs';

export const EXAMPLE_SETTINGS = Object.freeze({
  kaniVersion: '0.56.0',
  rustToolchain: 'nightly-2024-10-03',
  target: 'x86_64-unknown-linux-gnu',
  edition: '2021',
  features: Object.freeze([]),
  overflow: 'panic',
  panicStrategy: 'unwind',
  optLevel: '0',
});

const v = (name) => ({ var: name });
const lit = (value, type) => ({ lit: value, type });
const op = (o, ...args) => ({ op: o, args });
const arith = (o, mode, a, b) => ({ op: o, mode, args: [a, b] });
const cast = (to, a) => ({ op: 'cast', to, args: [a] });

const settings = () => ({ ...EXAMPLE_SETTINGS, features: [] });
const widenedMidpoint = () => cast('u8', op('div', arith('add', 'plain', cast('u16', v('a')), cast('u16', v('b'))), lit('2', 'u16')));

function midpoint(id, body) {
  return {
    kind: 'fva.kani.harness/1',
    id,
    function: { name: 'midpoint', params: [{ name: 'a', type: 'u8' }, { name: 'b', type: 'u8' }], returns: 'u8', body },
    harness: { name: 'check_midpoint', assume: [op('le', v('a'), v('b'))], property: op('eq', v('result'), widenedMidpoint()), unwind: 1 },
    settings: settings(),
  };
}

function signedClamp(id, cap) {
  return {
    kind: 'fva.kani.harness/1',
    id,
    function: { name: 'clamp', params: [{ name: 'x', type: 'i8' }], returns: 'i8', body: op('min', op('max', v('x'), lit('0', 'i8')), lit(cap, 'i8')) },
    harness: {
      name: 'check_clamp',
      assume: [],
      property: op('eq', v('result'), op('if', op('lt', v('x'), lit('0', 'i8')), lit('0', 'i8'),
        op('if', op('gt', v('x'), lit('100', 'i8')), lit('100', 'i8'), v('x')))),
      unwind: 1,
    },
    settings: settings(),
  };
}

const unsignedClamp = () => ({
  kind: 'fva.kani.harness/1',
  id: 'clamp-u8-cap100',
  function: { name: 'clamp', params: [{ name: 'x', type: 'u8' }], returns: 'u8', body: op('min', v('x'), lit('100', 'u8')) },
  harness: {
    name: 'check_clamp',
    assume: [],
    property: op('eq', v('result'), op('if', op('gt', v('x'), lit('100', 'u8')), lit('100', 'u8'), v('x'))),
    unwind: 1,
  },
  settings: settings(),
});

const BUILDERS = Object.freeze({
  'midpoint-wrapping': () => midpoint('midpoint-wrapping', op('div', arith('add', 'wrapping', v('a'), v('b')), lit('2', 'u8'))),
  'midpoint-widened': () => midpoint('midpoint-widened', widenedMidpoint()),
  'midpoint-plain': () => midpoint('midpoint-plain', op('div', arith('add', 'plain', v('a'), v('b')), lit('2', 'u8'))),
  'clamp-i8-cap100': () => signedClamp('clamp-i8-cap100', '100'),
  'clamp-i8-cap99': () => signedClamp('clamp-i8-cap99', '99'),
  'clamp-u8-cap100': unsignedClamp,
});

export const FIXTURE_IDS = Object.freeze(Object.keys(BUILDERS));

/** A fresh, mutable copy of a built-in spec. */
export function builtinSpec(id) {
  if (!Object.hasOwn(BUILDERS, id)) throw new RangeError(`unknown fixture ${String(id).slice(0, 64)}`);
  return BUILDERS[id]();
}

export function withSettings(spec, patch) {
  return { ...structuredClone(spec), settings: { ...structuredClone(spec.settings), ...patch } };
}

/**
 * Typical checks for a generated harness: reachability cover, the panic checks the
 * compiler emits, property, and any extra checks such as unwinding assertions. An
 * extra check replaces one passing check of the same scope and description.
 */
export function standardChecks(spec, { property = 'SUCCESS', cover = 'SATISFIED', extra = [] } = {}) {
  const v = validateSpec(spec);
  const h = harnessPath(v.spec);
  const subject = subjectDigest(v.spec);
  const numbers = new Map();
  const next = (scope) => { numbers.set(scope, (numbers.get(scope) ?? 0) + 1); return numbers.get(scope); };
  const panics = expectedPanicChecks(v.spec, v.typed).flatMap((e) => {
    const given = extra.filter((x) => x.description === e.description && x.name.startsWith(`${e.scope}.`)).length;
    return Array.from({ length: Math.max(0, e.count - given) }, () => (
      { name: `${e.scope}.assertion.${next(e.scope)}`, status: 'SUCCESS', description: e.description }));
  });
  return [
    { name: `${h}.cover.1`, status: cover, description: boundMessage(COVER_MESSAGE, subject) },
    ...panics,
    ...extra,
    { name: `${h}.assertion.${next(h)}`, status: property, description: boundMessage(PROPERTY_MESSAGE, subject) },
  ];
}

export const overflowCheck = (fn, kind, status) => ({ name: `${fn}.arithmetic_overflow.1`, status, description: PANIC_MESSAGES[kind] });
export const unwindCheck = (h, status) => ({ name: `${h}.unwind.0`, status, description: 'unwinding assertion loop 0' });

/** Playback values from typed inputs, with an interpretation comment like Kani's. */
export function playbackFor(params, values) {
  return params.map((p, i) => ({ bytes: toLeBytes(p.type, values[i]), comment: String(values[i]) }));
}

/** Render SYNTHETIC output text. Fields may be overridden to build negative cases. */
export function syntheticKaniOutput({ harness, checks, verdict, failedLine, playback = null, completion = true }) {
  const failed = checks.filter((c) => c.status === 'FAILURE').length;
  const coverChecks = checks.filter((c) => c.status === 'SATISFIED' || c.status === 'UNSATISFIABLE' || /\.cover\.\d+$/.test(c.name));
  const nonCover = checks.length - coverChecks.length;
  const unreachable = checks.filter((c) => c.status === 'UNREACHABLE' && !coverChecks.includes(c)).length;
  const undetermined = checks.filter((c) => c.status === 'UNDETERMINED').length;
  const detail = [unreachable ? `${unreachable} unreachable` : null, undetermined ? `${undetermined} undetermined` : null].filter(Boolean).join(', ');
  const finalVerdict = verdict ?? (failed ? 'FAILED' : 'SUCCESSFUL');
  const short = harness.split('::').at(-1);
  const lines = [
    'SYNTHETIC FIXTURE: shaped after Kani regular output, not captured from a Kani run',
    `Checking harness ${harness}...`,
    '',
    'RESULTS:',
  ];
  checks.forEach((c, i) => {
    lines.push(`Check ${i + 1}: ${c.name}`, `\t - Status: ${c.status}`, `\t - Description: "${c.description}"`,
      `\t - Location: src/lib.rs:${20 + i}:9 in function ${harness}`, '');
  });
  lines.push('', 'SUMMARY:', failedLine ?? ` ** ${failed} of ${nonCover} failed${detail ? ` (${detail})` : ''}`);
  if (coverChecks.length) {
    lines.push(` ** ${coverChecks.filter((c) => c.status === 'SATISFIED').length} of ${coverChecks.length} cover properties satisfied`);
  }
  lines.push('', `VERIFICATION:- ${finalVerdict}`, 'Verification Time: 0.1s', '');
  if (playback) {
    lines.push(`Concrete playback unit test for \`${harness}\`:`, '```', '#[test]', `fn kani_concrete_playback_${short}_1() {`,
      '    let concrete_vals: Vec<Vec<u8>> = vec![');
    for (const val of playback) {
      if (val.comment !== null && val.comment !== undefined) lines.push(`        // ${val.comment}`);
      lines.push(`        vec![${val.bytes.join(', ')}],`);
    }
    lines.push('    ];', `    kani::concrete_playback_run(concrete_vals, ${short});`, '}', '```', '');
  }
  if (completion) {
    lines.push(finalVerdict === 'SUCCESSFUL'
      ? 'Complete - 1 successfully verified harnesses, 0 failures, 1 total.'
      : 'Complete - 0 successfully verified harnesses, 1 failures, 1 total.');
  }
  return `${lines.join('\n')}\n`;
}
