#!/usr/bin/env node
// Measure the filing gate against labelled cases. Each case directory holds
// finding.json, label.json ({ verdict, expect: { tier, fileableAs } }) and fva/ (an
// FVA root with its sealed ledger). Without --cases it generates the public synthetic
// cases. Point --cases at a private directory (for example real vendor verdicts kept
// out of the repository) to measure against those.
//
// Reported: how many cases match their expected tier and readiness, and how the gate
// treats each vendor verdict. Exit 1 on any mismatch, so a gate change cannot regress
// a labelled case unnoticed.
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gateFindingV2 } from '../src/claims.mjs';
import { openLedger } from '../src/ledger.mjs';
import { buildSyntheticCases } from '../bench/gate/synthetic.mjs';

const args = process.argv.slice(2);
const casesArg = args.includes('--cases') ? path.resolve(args[args.indexOf('--cases') + 1]) : null;
let temp = null;
let dirs;
if (casesArg) {
  dirs = [];
  for (const name of (await readdir(casesArg)).sort()) {
    const dir = path.join(casesArg, name);
    if ((await stat(dir)).isDirectory()) dirs.push(dir);
  }
} else {
  temp = await mkdtemp(path.join(os.tmpdir(), 'fva-bench-gate-'));
  dirs = await buildSyntheticCases(temp);
}

const rows = [];
const byVerdict = {};
try {
  for (const dir of dirs) {
    const finding = JSON.parse(await readFile(path.join(dir, 'finding.json'), 'utf8'));
    const label = JSON.parse(await readFile(path.join(dir, 'label.json'), 'utf8'));
    const result = await gateFindingV2(finding, await openLedger(path.join(dir, 'fva')));
    const ok = result.tier === label.expect.tier && result.fileableAs === label.expect.fileableAs;
    rows.push({ case: path.basename(dir), verdict: label.verdict, expected: label.expect, actual: { tier: result.tier, fileableAs: result.fileableAs }, ok,
      ...(ok ? {} : { reasons: result.reasons, readiness: result.readiness, problems: result.problems }) });
    const v = (byVerdict[label.verdict] ??= { cases: 0, fileableAsVulnerability: 0, held: 0 });
    v.cases++;
    if (result.fileableAs === 'vulnerability') v.fileableAsVulnerability++; else v.held++;
  }
} finally { if (temp) await rm(temp, { recursive: true, force: true }); }

const mismatches = rows.filter(r => !r.ok);
console.log(JSON.stringify({ split: casesArg ? 'cases' : 'synthetic', cases: rows.length, matched: rows.length - mismatches.length,
  byVerdict, rows }, null, 2));
process.exitCode = mismatches.length ? 1 : 0;
