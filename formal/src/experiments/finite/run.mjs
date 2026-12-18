#!/usr/bin/env node
// Runnable local pilot for FVA-051, FVA-053, FVA-054 and FVA-055.
//
//   node formal/src/experiments/finite/run.mjs            print a JSON summary
//   node formal/src/experiments/finite/run.mjs --out DIR  also write TLA+ exports
//
// Offline and deterministic. No native TLC, Quint, cvc5 or Carcara is invoked.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkLiveness, checkSafety } from './retry.mjs';
import { exportTla, verifyExportSurvival } from './tla-export.mjs';
import { checkClaim } from './expr.mjs';
import { compareContracts } from './contract-diff.mjs';
import { build, contract, exprCorpus, liveness, queueContracts, retryModel, safety } from './fixtures.mjs';

const WF_DELIVER = [{ action: 'deliver', kind: 'weak' }];

export function retryCases() {
  return [
    { name: 'durable-at-most-once', kind: 'safety', model: retryModel(), property: safety(1) },
    { name: 'volatile-at-most-once', kind: 'safety', model: retryModel({ dedup: 'volatile' }), property: safety(1) },
    { name: 'volatile-filtered-at-most-three', kind: 'safety', model: retryModel({ dedup: 'volatile', filter: { maxApplied: 2 } }), property: safety(3) },
    { name: 'durable-progress-no-fairness', kind: 'liveness', model: retryModel(), property: liveness(1) },
    { name: 'durable-progress-wf-deliver', kind: 'liveness', model: retryModel({ fairness: WF_DELIVER }), property: liveness(1) },
  ];
}

function summarizeRetry(entry) {
  const check = entry.kind === 'safety' ? checkSafety : checkLiveness;
  const outcome = check(entry.model, entry.property);
  const exported = exportTla(entry.model, entry.property);
  const survival = verifyExportSurvival(entry.model, entry.property, exported);
  const evidence = outcome.evidence;
  return {
    name: entry.name, property: outcome.property, result: outcome.result, basis: outcome.basis, cause: outcome.cause,
    coverage: outcome.coverage ?? null, scope: outcome.scope ?? null, counts: outcome.counts,
    trace: evidence?.actions ?? null,
    lasso: evidence?.cycle ? { prefix: evidence.prefix.actions, cycle: evidence.cycle.actions } : null,
    checks: outcome.checks.map(check => `${check.engine}:${check.outcome}`),
    export: { survived: survival.ok, problems: survival.problems, tlaSha256: exported.manifest.tlaSha256, cfgSha256: exported.manifest.cfgSha256 },
    exported,
  };
}

export function runPilot() {
  const retry = retryCases().map(summarizeRetry);
  const claims = Object.entries(exprCorpus()).map(([name, { expected, claim }]) => {
    const outcome = checkClaim(claim);
    return { name, expected, status: outcome.status, matchesExpectation: outcome.status === expected,
      certificate: outcome.certificate.status, witness: outcome.witness ?? null, code: outcome.code ?? null,
      obligations: outcome.obligations.map(o => ({ prover: o.prover, checker: o.checker, boxModel: o.boxModel })),
      oracle: outcome.oracle && { tested: outcome.oracle.tested, violations: outcome.oracle.violations, translatorMismatches: outcome.oracle.translatorMismatches } };
  });
  const { v, c, cmp } = build;
  const base = contract();
  const queue = queueContracts();
  const diffs = [
    ['narrowed-domain', base, contract({ vars: [{ name: 'x', lo: 0, hi: 5 }] })],
    ['hidden-exception', base, contract({ errors: [{ code: 'OVERFLOW', when: cmp('ge', v('x'), c(8)) }] })],
    ['queue-capacity-six', queue.base, queue.proposal],
  ].map(([name, before, after]) => {
    const outcome = compareContracts(before, after);
    return { name, status: outcome.status, decision: outcome.decision, autoApprove: outcome.autoApprove,
      findings: outcome.findings.map(f => ({ kind: f.kind, severity: f.severity, count: f.count, example: f.example })) };
  });
  return {
    version: 'fva.pilot.finite-summary/1',
    native: { tlc: 'not-run', quint: 'not-run', cvc5: 'not-run', carcara: 'not-run' },
    retry: retry.map(({ exported, ...rest }) => rest),
    claims, diffs, exports: retry.map(entry => ({ name: entry.name, ...entry.exported })),
  };
}

function main(argv) {
  if (argv.length && (argv.length !== 2 || argv[0] !== '--out')) return 64;
  const outIndex = argv.indexOf('--out');
  const summary = runPilot();
  const { exports, ...printable } = summary;
  if (outIndex >= 0) {
    const dir = argv[outIndex + 1];
    if (!dir || dir.startsWith('--')) {
      process.stderr.write('usage: run.mjs [--out DIR]\n');
      return 64;
    }
    // Exclusive creation keeps an old export or a linked destination intact.
    mkdirSync(resolve(dir), { mode: 0o700 });
    for (const entry of exports) {
      const target = join(resolve(dir), entry.name);
      mkdirSync(target, { mode: 0o700 });
      writeFileSync(join(target, `${entry.manifest.moduleName}.tla`), entry.tla, {flag:'wx',mode:0o600});
      writeFileSync(join(target, `${entry.manifest.moduleName}.cfg`), entry.cfg, {flag:'wx',mode:0o600});
      writeFileSync(join(target, 'manifest.json'), `${JSON.stringify(entry.manifest, null, 2)}\n`, {flag:'wx',mode:0o600});
    }
    printable.exportedTo = resolve(dir);
  }
  process.stdout.write(`${JSON.stringify(printable, null, 2)}\n`);
  return printable.claims.every(entry => entry.matchesExpectation) ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}
