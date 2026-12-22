#!/usr/bin/env node
// Offline CLI for the experimental Kani provider. Reads local files with a size
// cap, writes JSON (or one generated file) to stdout, and never runs Kani, Cargo,
// rustc or any other program. No network access.
//
//   node workers/kani/cli.mjs fixtures
//   node workers/kani/cli.mjs record   <spec>
//   node workers/kani/cli.mjs emit     <spec> Cargo.toml|src/lib.rs
//   node workers/kani/cli.mjs decode   <spec> <kani-output.txt>
//   node workers/kani/cli.mjs assess   <spec> <run.json> <kani-output.txt>
//   node workers/kani/cli.mjs witness  <spec> <model.json>
//   node workers/kani/cli.mjs oracle   <spec> [--range name=min:max]...
//   node workers/kani/cli.mjs compare  <spec> [--run run.json --output out.txt] [--anneal rec.json] [--range name=min:max]...
//   node workers/kani/cli.mjs pilot    [--anneal rec.json]
//   node workers/kani/cli.mjs demo
// <spec> is a JSON file path or builtin:<id>. run.json is
// {"specSha256": "...", "argv": [...], "settings": {...}, "exitCode": n}. The record
// command prints the first three. A run without them is assessed as unknown.

import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { parseStrictJson } from '../../formal/src/review/canonical.mjs';
import { compareCommonDomain } from '../../formal/src/providers/kani/compare.mjs';
import { decodeKaniOutput } from '../../formal/src/providers/kani/decode.mjs';
import { acceptedArgv, generateHarness, harnessPath, validateSpec } from '../../formal/src/providers/kani/harness.mjs';
import { runFiniteOracle } from '../../formal/src/providers/kani/oracle.mjs';
import { assessKaniRun } from '../../formal/src/providers/kani/replay.mjs';
import { decodeBitVectorAssignment, validateObservation } from '../../formal/src/providers/kani/witness.mjs';
import { FIXTURE_IDS, builtinSpec, playbackFor, standardChecks, syntheticKaniOutput } from './fixtures.mjs';
import { runClampPilot } from './pilot.mjs';
import { recordHarness } from './record.mjs';
import { isMain } from '../../formal/src/main.mjs';

const MAX_JSON_BYTES = 1024 * 1024;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

class UsageError extends Error {}

async function readBounded(file, max) {
  const fh = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new UsageError(`${file}: not a regular file`);
    if (st.size > max) throw new UsageError(`${file}: larger than ${max} bytes`);
    const buf = await fh.readFile();
    if (buf.length > max) throw new UsageError(`${file}: larger than ${max} bytes`);
    return buf;
  } finally {
    await fh.close();
  }
}

async function readJson(file) {
  try {
    return parseStrictJson(await readBounded(file, MAX_JSON_BYTES), { path: file });
  } catch (e) {
    if (e instanceof UsageError) throw e;
    throw new UsageError(`${file}: ${e.message}`);
  }
}

async function loadSpec(ref) {
  if (typeof ref !== 'string') throw new UsageError('a spec path or builtin:<id> is required');
  const spec = ref.startsWith('builtin:') ? (() => {
    try { return builtinSpec(ref.slice('builtin:'.length)); } catch (e) { throw new UsageError(e.message); }
  })() : await readJson(ref);
  const v = validateSpec(spec);
  if (!v.ok) throw new UsageError(`invalid spec: ${v.error.message} (${v.error.code})`);
  return spec;
}

function parseFlags(args, allowed) {
  const positional = [];
  const flags = { range: {} };
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (!a.startsWith('--')) { positional.push(a); continue; }
    const name = a.slice(2);
    if (!allowed.includes(name)) throw new UsageError(`unknown flag ${a}`);
    const value = args[i + 1];
    if (value === undefined) throw new UsageError(`${a} needs a value`);
    i += 1;
    if (name === 'range') {
      const m = /^([a-z][a-z0-9_]{0,31})=(-?\d{1,40}):(-?\d{1,40})$/.exec(value);
      if (!m) throw new UsageError('--range takes name=min:max');
      flags.range[m[1]] = { min: m[2], max: m[3] };
    } else flags[name] = value;
  }
  return { positional, flags };
}

const json = (value) => `${JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v instanceof Map ? Object.fromEntries(v) : v), 2)}\n`;

const runFields = (run) => ({ specSha256: run?.specSha256, argv: run?.argv, settings: run?.settings, exitCode: run?.exitCode });

function demo() {
  const spec = builtinSpec('midpoint-wrapping');
  const g = generateHarness(spec);
  const output = syntheticKaniOutput({
    harness: harnessPath(g.spec),
    checks: standardChecks(spec, { property: 'FAILURE' }),
    playback: playbackFor(g.typed.params, [1n, 255n]),
  });
  const run = { specSha256: g.specSha256, argv: acceptedArgv(g.spec)[0], settings: g.spec.settings, exitCode: 1, output };
  const kani = assessKaniRun({ spec, run }, { synthetic: true });
  return {
    note: 'Demo uses SYNTHETIC Kani output. No Kani run took place.',
    assessment: { status: kani.status, synthetic: kani.synthetic, claim: kani.claim, replay: kani.replay },
    comparison: compareCommonDomain({ spec, kani }),
  };
}

/** Run one command. Returns { code, out } so tests can call it without a process. */
export async function main(argv) {
  const [command, ...rest] = argv;
  try {
    switch (command) {
      case 'fixtures': return { code: 0, out: json(FIXTURE_IDS) };
      case 'record': return { code: 0, out: json(recordHarness(await loadSpec(rest[0]))) };
      case 'emit': {
        const g = generateHarness(await loadSpec(rest[0]));
        const file = g.files.find((f) => f.path === rest[1]);
        if (!file) throw new UsageError('emit takes Cargo.toml or src/lib.rs');
        return { code: 0, out: file.text };
      }
      case 'decode': {
        const spec = await loadSpec(rest[0]);
        if (!rest[1]) throw new UsageError('decode needs a Kani output file');
        const output = await readBounded(rest[1], MAX_OUTPUT_BYTES);
        return { code: 0, out: json(decodeKaniOutput(new Uint8Array(output), { harness: harnessPath(validateSpec(spec).spec) })) };
      }
      case 'assess': {
        const spec = await loadSpec(rest[0]);
        if (!rest[1] || !rest[2]) throw new UsageError('assess needs run.json and a Kani output file');
        const run = await readJson(rest[1]);
        const output = new Uint8Array(await readBounded(rest[2], MAX_OUTPUT_BYTES));
        return { code: 0, out: json(assessKaniRun({ spec, run: { ...runFields(run), output } })) };
      }
      case 'witness': {
        const g = generateHarness(await loadSpec(rest[0]));
        if (!rest[1]) throw new UsageError('witness needs a model file');
        const decoded = decodeBitVectorAssignment(g.typed.params, await readJson(rest[1]));
        return { code: 0, out: json(validateObservation(g.typed, decoded, g.spec.settings.overflow)) };
      }
      case 'oracle': {
        const { positional, flags } = parseFlags(rest, ['range']);
        const g = generateHarness(await loadSpec(positional[0]));
        return { code: 0, out: json(runFiniteOracle(g.typed, g.spec.settings.overflow, { restrict: flags.range })) };
      }
      case 'compare': {
        const { positional, flags } = parseFlags(rest, ['run', 'output', 'anneal', 'range']);
        const spec = await loadSpec(positional[0]);
        if (Boolean(flags.run) !== Boolean(flags.output)) throw new UsageError('--run and --output go together');
        let kani = null;
        if (flags.run) {
          const run = await readJson(flags.run);
          const output = new Uint8Array(await readBounded(flags.output, MAX_OUTPUT_BYTES));
          kani = assessKaniRun({ spec, run: { ...runFields(run), output } });
        }
        const anneal = flags.anneal ? await readJson(flags.anneal) : null;
        return { code: 0, out: json(compareCommonDomain({ spec, kani, anneal, restrict: flags.range })) };
      }
      case 'pilot': {
        const { flags } = parseFlags(rest, ['anneal']);
        return { code: 0, out: json(runClampPilot({ anneal: flags.anneal ? await readJson(flags.anneal) : null })) };
      }
      case 'demo': return { code: 0, out: json(demo()) };
      default:
        throw new UsageError('commands: fixtures, record, emit, decode, assess, witness, oracle, compare, pilot, demo');
    }
  } catch (e) {
    if (e instanceof UsageError || e?.code === 'ENOENT' || e?.code === 'ELOOP' || e?.code === 'EISDIR') {
      return { code: 2, out: '', err: `fva-kani: ${e.message}\n` };
    }
    throw e;
  }
}

if (isMain(import.meta.url)) {
  const r = await main(process.argv.slice(2));
  if (r.out) process.stdout.write(r.out);
  if (r.err) process.stderr.write(r.err);
  process.exitCode = r.code;
}
