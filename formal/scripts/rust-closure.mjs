#!/usr/bin/env node
// Live example for compiler-derived Rust closure capture (FVA-005, FVA-034).
// Compiles only the bundled demo crate in examples/rust-closure/demo, in a
// temporary staging copy, with the installed rustc. No network access.
//
//   node formal/scripts/rust-closure.mjs capture   print the closure record
//   node formal/scripts/rust-closure.mjs demo      run every scenario and print decisions
//
// Set FVA_RUSTC to choose a specific rustc binary.

import { fileURLToPath } from 'node:url';
import {
  stageDemoCrate, applyDemoVariant, disposeStage, captureRustClosure, recheckRustClosure,
  compareWithConservative, rustcIdentity,
} from '../src/review/rust-closure.mjs';
import { snapshotDirectory } from '../src/review/scope.mjs';
import { rm } from 'node:fs/promises';
import path from 'node:path';

const BASE_ENV = Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== 'FVA_DEMO_PROFILE'));

async function scenario(name, mutate, { env = BASE_ENV } = {}) {
  const baseline = await stageDemoCrate();
  const edited = await stageDemoCrate();
  try {
    const record = await captureRustClosure(baseline, { env: BASE_ENV });
    const base = (await snapshotDirectory(baseline.root)).closure;
    await mutate(edited);
    const head = (await snapshotDirectory(edited.root)).closure;
    const toolchain = await rustcIdentity({ env });
    const recheck = await recheckRustClosure(record, edited.root, { env, toolchain });
    let shadow = null;
    try { shadow = await captureRustClosure(edited, { env }); } catch { shadow = null; }
    const result = compareWithConservative({ base, head, record, recheck, shadow: shadow ?? undefined });
    return { scenario: name, conservative: result.conservative, reduced: result.reduced, decision: result.decision, reasons: result.reasons };
  } finally {
    await disposeStage(baseline);
    await disposeStage(edited);
  }
}

export async function runDemo() {
  return [
    await scenario('unchanged', async () => {}),
    await scenario('docs-only', stage => applyDemoVariant(stage, 'docs-only')),
    await scenario('hidden-definition', stage => applyDemoVariant(stage, 'hidden-definition')),
    await scenario('hidden-doc-comment', stage => applyDemoVariant(stage, 'hidden-doc-comment')),
    await scenario('data-table', stage => applyDemoVariant(stage, 'data-table')),
    await scenario('missing-input', stage => rm(path.join(stage.root, 'data/table.txt'))),
    await scenario('env-dependency', async () => {}, { env: { ...BASE_ENV, FVA_DEMO_PROFILE: 'release-demo' } }),
  ];
}

async function main(argv) {
  const command = argv[0] ?? 'demo';
  if (command === 'capture') {
    const stage = await stageDemoCrate();
    try { process.stdout.write(`${JSON.stringify(await captureRustClosure(stage, { env: BASE_ENV }), null, 2)}\n`); }
    finally { await disposeStage(stage); }
    return 0;
  }
  if (command === 'demo') {
    process.stdout.write(`${JSON.stringify(await runDemo(), null, 2)}\n`);
    return 0;
  }
  process.stderr.write('usage: rust-closure.mjs [capture|demo]\n');
  return 64;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }, error => {
    process.stderr.write(`${error.code ?? 'ERROR'}: ${error.message}\n`);
    process.exitCode = error.exit ?? 70;
  });
}
