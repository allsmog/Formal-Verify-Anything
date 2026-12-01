#!/usr/bin/env node
// This is an explicitly guided demonstration, not a general prover benchmark.
// Its fixed proof strategies were supplied during development and invoke no model.
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { solveTheorem } from '../../../formal/src/engine.mjs';
import { assessFinal } from '../../../formal/src/compiler.mjs';
import { sha256, validateProblem, validateStandalone } from '../../../formal/src/guard.mjs';
import { checkModelProvenance } from '../../../formal/src/provenance.mjs';

const projectRoot = fileURLToPath(new URL('../../../', import.meta.url));
const sqliRoot = path.join(projectRoot, 'examples/security/sqli');
const policy = 'guided-sqli-demo-v1';
const budget = Object.freeze({
  maxCompilerCalls: 16, maxSteps: 8, maxProposalRounds: 1, maxDepth: 2,
  callTimeoutMs: 30000, theoremTimeoutMs: 180000, heartbeats: 200000, maxModelTokens: 0,
});

function guidedProposer(problemId) {
  const proposer = context => {
    let proposal;
    if (problemId === 'sqli_vuln_allows_injection') {
      proposal = {
        kind: 'tactic',
        tactic: `refine ⟨.searchUsers, { username := .sqlBreakout, orderId := .benign, category := .benign, sortBy := .byName }, ?_⟩
simp [hasInjectedClause, appVuln, buildUserQueryVuln, queryStructure, partToToken]`,
      };
    } else if (context.budget.depth === 0) {
      proposal = { kind: 'tactic', tactic: 'cases ep' };
    } else if (context.goal.target.includes('searchUsers')) {
      proposal = {
        kind: 'tactic',
        tactic: 'simp [hasInjectedClause, appFixed, buildUserQueryFixed, queryStructure, partToToken]',
      };
    } else if (context.goal.target.includes('getOrderById')) {
      proposal = {
        kind: 'tactic',
        tactic: 'simp [hasInjectedClause, appFixed, getOrderByIdQuery, queryStructure, partToToken]',
      };
    } else {
      proposal = {
        kind: 'tactic',
        tactic: 'simp [hasInjectedClause, appFixed, listProductsQuery, queryStructure, partToToken]',
      };
    }
    return {
      proposals: [proposal],
      modelTokens: 0,
      policy,
      provider: 'static-guided-policy',
      metadata: { manualGuidance: true, benchmarkEligible: false },
    };
  };
  proposer.policy = policy;
  return proposer;
}

async function executionHashes() {
  const files = [
    'examples/security/sqli/run.mjs',
    'examples/security/sqli/sqli-vuln.json',
    'examples/security/sqli/sqli-fixed.json',
    'examples/security/sqli/sqli-vuln.provenance.json',
    'examples/security/sqli/sqli-fixed.provenance.json',
    'examples/security/sqli/app-vuln/store.mjs',
    'examples/security/sqli/app-fixed/store.mjs',
    'FormalVerify/Security/Sql.lean',
    '.lake/build/lib/lean/FormalVerify/Security/Sql.olean',
    'FormalVerify/Examples/SqliModel.lean',
    '.lake/build/lib/lean/FormalVerify/Examples/SqliModel.olean',
    'FormalVerify/Bridge.lean',
    '.lake/build/lib/lean/FormalVerify/Bridge.olean',
    'formal/src/engine.mjs',
    'formal/src/compiler.mjs',
    'formal/src/guard.mjs',
    'formal/src/provenance.mjs',
    'formal/src/support.mjs',
    'lean-toolchain',
    'lakefile.toml',
    'lake-manifest.json',
  ];
  return Object.fromEntries(await Promise.all(files.map(async file =>
    [file, sha256(await readFile(path.join(projectRoot, file)))])));
}

const relative = filename => filename
  ? path.relative(projectRoot, path.resolve(projectRoot, filename)).split(path.sep).join('/') : null;

async function verifyResult(problem, result) {
  if (result.status !== 'SOLVED') return;
  const source = await readFile(path.resolve(projectRoot, result.proofFile), 'utf8');
  const guard = validateStandalone(problem, source, budget.heartbeats);
  const checks = result.attempts.filter(attempt => ['final', 'recheck'].includes(attempt.kind));
  if (checks.length !== 2 || checks[0].kind !== 'final' || checks[1].kind !== 'recheck' ||
      !checks.every(check => check.backend === 'fresh-lean-cli' && assessFinal(check, problem.id).accepted) ||
      guard.sourceHash !== result.verification.sourceHash || result.metrics.modelTokens !== 0) {
    throw new Error(`The guided result lacks both fresh audited checks: ${problem.id}`);
  }
}

export async function runGuidedSqliDemo(outputDir) {
  const runId = `${new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-')}-sqli-demo`;
  const directory = path.resolve(outputDir ?? path.join(sqliRoot, 'runs', runId));
  await mkdir(directory, { recursive: false });
  const before = await executionHashes();

  const provenanceChecks = [];
  for (const provFile of ['sqli-vuln.provenance.json', 'sqli-fixed.provenance.json']) {
    const check = await checkModelProvenance(path.join(sqliRoot, provFile), { projectRoot });
    if (!check.ok) {
      throw new Error(`Provenance check failed for ${provFile}: ${check.errors.join('; ')}`);
    }
    provenanceChecks.push({
      provenanceFile: `examples/security/sqli/${provFile}`,
      status: check.status,
      modelFile: check.modelFile,
      modelSha256: check.modelSha256,
      checkedSourceFiles: check.checkedSourceFiles,
      checkedSinks: check.checkedSinks,
      checkedExclusions: check.checkedExclusions,
    });
  }

  const report = {
    schemaVersion: 1,
    runId,
    kind: 'guided-sqli-demo',
    policy,
    manualGuidance: true,
    benchmarkEligible: false,
    modelComparison: false,
    startedAt: new Date().toISOString(),
    scope: 'Fixed development-supplied proof strategies for two extracted SQL query-model properties (vulnerable counterexample and fixed no-injection claim). This is not autonomous discovery, a public benchmark score, an LLM evaluation, or verification of the JavaScript runtime or SQLite C parser.',
    compilerMode: 'process',
    budget,
    provenanceChecks,
    sourceAndArtifactHashes: before,
    results: [],
  };

  for (const filename of ['sqli-vuln.json', 'sqli-fixed.json']) {
    const problem = validateProblem(JSON.parse(await readFile(path.join(sqliRoot, filename), 'utf8')));
    if (problem.provenance.trustedModelSha256 !== before[problem.provenance.trustedModelPath]) {
      throw new Error(`The recorded trusted model differs from the source: ${problem.id}`);
    }
    if (problem.provenance.coreSqlModuleSha256 !== before[problem.provenance.coreSqlModulePath]) {
      throw new Error(`The recorded core SQL model differs from the source: ${problem.id}`);
    }
    if (problem.imports.some(module => module.includes('SqliProofs') || module.startsWith('MiniF2F'))) {
      throw new Error('The guided task must import definitions, not completed proofs.');
    }
    process.stdout.write(`Guided SQLi demonstration: ${problem.id}\n`);
    const theoremDir = path.join(directory, problem.id);
    const result = await solveTheorem(problem, {
      ...budget, projectRoot, outputDir: theoremDir, proposer: guidedProposer(problem.id),
    });
    await verifyResult(problem, result);
    report.results.push({
      id: result.id,
      status: result.status,
      failure: result.failure,
      statementHash: result.statementHash,
      metrics: result.metrics,
      proofFile: relative(result.proofFile),
      detailsFile: relative(path.join(theoremDir, 'result.json')),
      verification: result.verification,
      finalChecks: result.attempts.filter(attempt => ['final', 'recheck'].includes(attempt.kind)).map(attempt => ({
        kind: attempt.kind,
        exitCode: attempt.exitCode,
        backend: attempt.backend,
        evidenceId: attempt.evidenceId,
        ...assessFinal(attempt, result.id),
      })),
      retainedBranches: result.tree.branches.filter(branch => branch.status === 'RETAINED').map(branch => ({
        nodeId: branch.parent,
        proposal: branch.proposal,
        children: branch.children,
      })),
    });
    await writeFile(path.join(directory, 'progress.json'), JSON.stringify(report, null, 2) + '\n');
    process.stdout.write(`${result.id}: ${result.status}; calls=${result.metrics.compilerCalls}; depth=${result.metrics.maxDepth}; modelTokens=${result.metrics.modelTokens}\n`);
  }

  report.finishedAt = new Date().toISOString();
  report.sourceAndArtifactHashesAfter = await executionHashes();
  report.executionBytesUnchanged = JSON.stringify(before) === JSON.stringify(report.sourceAndArtifactHashesAfter);
  report.status = report.executionBytesUnchanged && report.results.every(row => row.status === 'SOLVED')
    ? 'VERIFIED_GUIDED_DEMO'
    : 'INCOMPLETE';
  await writeFile(path.join(directory, 'results.json'), JSON.stringify(report, null, 2) + '\n');

  const lines = [
    '# Guided SQL injection proof demonstration',
    '',
    `Status: **${report.status}**. Policy: \`${policy}\`.`,
    '',
    report.scope,
    '',
    'Both provenance manifests passed `checkModelProvenance` before search began. The proposer is a hand-specified deterministic proof strategy with zero runtime model calls. Each task starts with a separate proof tree and budget, imports only the SQL and store model definitions, and receives two fresh standalone Lean final checks. The completed `SqliProofs.lean` file is not imported.',
    '',
    '| Theorem | Status | Compiler calls | Maximum depth | Model tokens | Evidence |',
    '| --- | --- | ---: | ---: | ---: | --- |',
    ...report.results.map(row => `| ${row.id} | ${row.status} | ${row.metrics.compilerCalls} | ${row.metrics.maxDepth} | ${row.metrics.modelTokens} | [trace](${row.id}/result.json)${row.proofFile ? ` · [proof](${row.id}/${row.id}.lean)` : ''} |`),
    '',
    'The vulnerable counterexample exhibits `Endpoint.searchUsers` with `Payload.sqlBreakout` and proves `hasInjectedClause` holds. The fixed universal theorem splits across all three endpoints (`searchUsers`, `getOrderById`, `listProducts`) and proves `¬ hasInjectedClause` for all requests.',
    '',
    'These proofs verify the extracted Lean model (`FormalVerify/Examples/SqliModel.lean`). They do not verify the Node.js runtime, `node:sqlite`, or the SQLite C parser.',
    '',
    `Recorded execution and input bytes unchanged: **${report.executionBytesUnchanged}**. Detailed source/artifact hashes and both final audit receipts are in [results.json](results.json).`,
    '',
  ];
  await writeFile(path.join(directory, 'results.md'), lines.join('\n'));
  process.stdout.write(`Report: ${path.join(directory, 'results.md')}\n`);
  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  try {
    if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
      process.stdout.write('Usage: node examples/security/sqli/run.mjs [--out NEW_DIRECTORY]\nA guided zero-model-token SQLi demo with fresh final checks; never a benchmark or model score.\n');
    } else {
      if (args.length && (args.length !== 2 || args[0] !== '--out')) throw new Error('Expected --out NEW_DIRECTORY or no arguments');
      await mkdir(path.join(sqliRoot, 'runs'), { recursive: true });
      const result = await runGuidedSqliDemo(args[1]);
      if (result.status !== 'VERIFIED_GUIDED_DEMO') process.exitCode = 1;
    }
  } catch (error) {
    process.stderr.write(`${error.stack ?? error}\n`);
    process.exitCode = 1;
  }
}
