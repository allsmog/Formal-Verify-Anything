import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { sha256, validateProblem, validateStandalone } from '../src/guard.mjs';
import { compileLean, assessFinal } from '../src/compiler.mjs';
import { recheckProof } from '../src/kernel-replay.mjs';
import { checkModelProvenance } from '../src/provenance.mjs';
import { isMain } from '../src/main.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
export async function recheckSecurity() {
  const modelFile = path.join(root, 'FormalVerify/Examples/TokenModel.lean');
  const model = await readFile(modelFile, 'utf8');
  for (const name of ['token-conservation', 'token-at-most-once']) {
    const manifest = validateProblem(JSON.parse(await readFile(path.join(root, `examples/security/${name}.json`), 'utf8')));
    if (manifest.provenance.trustedModelSha256 !== sha256(model))
      throw new Error(`The reviewed security model no longer matches ${name}'s recorded hash`);
  }
  const file = path.join(root, 'examples/security/AtomicToken.lean');
  const original = await readFile(file, 'utf8');
  if (/\b(?:sorry|admit|sorryAx|axiom)\b/u.test(original)) throw new Error('A forbidden proof token appears in the security example');
  const compiled = await compileLean(root, file, { timeoutMs: 30000 });
  const names = ['token_trace_conservation', 'token_authorization_at_most_once',
    'spent_token_never_authorizes', 'two_successful_authorizations_are_impossible'];
  for (const name of names) {
    const assessment = assessFinal(compiled, name);
    if (!assessment.accepted) throw new Error(`Security proof ${name} rejected: ${assessment.reason}`);
    console.log(`VERIFIED ${name}`);
  }
  if (await readFile(file, 'utf8') !== original || await readFile(modelFile, 'utf8') !== model)
    throw new Error('A security source changed during verification');

  // SQL injection example checks: hashes, source provenance, standalone proofs, and recorded search proofs.
  const sqlCoreFile = path.join(root, 'FormalVerify/Security/Sql.lean');
  const sqlCore = await readFile(sqlCoreFile, 'utf8');
  const sqliModelFile = path.join(root, 'FormalVerify/Examples/SqliModel.lean');
  const sqliModel = await readFile(sqliModelFile, 'utf8');
  const sqliManifests = new Map();
  for (const name of ['sqli-vuln', 'sqli-fixed']) {
    const manifest = validateProblem(JSON.parse(await readFile(path.join(root, `examples/security/sqli/${name}.json`), 'utf8')));
    if (manifest.provenance.trustedModelSha256 !== sha256(sqliModel))
      throw new Error(`The reviewed SQLi model no longer matches ${name}'s recorded hash`);
    if (manifest.provenance.coreSqlModuleSha256 !== sha256(sqlCore))
      throw new Error(`The core SQL model no longer matches ${name}'s recorded hash`);
    sqliManifests.set(manifest.id, manifest);
    const provCheck = await checkModelProvenance(path.join(root, `examples/security/sqli/${name}.provenance.json`), { projectRoot: root });
    if (!provCheck.ok)
      throw new Error(`SQLi provenance check failed for ${name}: ${provCheck.errors.join('; ')}`);
    console.log(`VERIFIED provenance ${name}`);
  }

  const sqliProofFile = path.join(root, 'examples/security/sqli/SqliProofs.lean');
  const sqliProofOriginal = await readFile(sqliProofFile, 'utf8');
  if (/\b(?:sorry|admit|sorryAx|axiom)\b/u.test(sqliProofOriginal)) throw new Error('A forbidden proof token appears in the SQLi security example');
  const sqliCompiled = await compileLean(root, sqliProofFile, { timeoutMs: 30000 });
  const sqliNames = [
    'sqli_vuln_allows_injection',
    'sqli_vuln_breaks_structure_invariance',
    'sqli_fixed_no_injection',
    'sqli_fixed_preserves_structure',
  ];
  for (const name of sqliNames) {
    const assessment = assessFinal(sqliCompiled, name);
    if (!assessment.accepted) throw new Error(`SQLi security proof ${name} rejected: ${assessment.reason}`);
    console.log(`VERIFIED ${name}`);
  }

  const sqliReportPath = path.join(root, 'examples/security/sqli/runs/2026-12-01T22-10-30-642Z-sqli-demo/results.json');
  const sqliReport = JSON.parse(await readFile(sqliReportPath, 'utf8'));
  for (const row of sqliReport.results) {
    if (row.status !== 'SOLVED') throw new Error(`Recorded SQLi run entry ${row.id} is not SOLVED`);
    const manifest = sqliManifests.get(row.id);
    if (!manifest) throw new Error(`Unknown SQLi theorem ${row.id}`);
    const proofPath = path.resolve(root, row.proofFile);
    if (!proofPath.startsWith(root)) throw new Error('SQLi proof path escaped the repository');
    const proofSource = await readFile(proofPath, 'utf8');
    const guard = validateStandalone(manifest, proofSource, sqliReport.budget.heartbeats);
    if (guard.sourceHash !== row.verification.sourceHash)
      throw new Error(`Recorded SQLi proof hash changed: ${row.id}`);
    const recheck = await recheckProof(root, { problem: manifest, source: proofSource, heartbeats: sqliReport.budget.heartbeats });
    if (!recheck.accepted) throw new Error(`Recorded SQLi proof failed its recheck: ${row.id}: ${recheck.reason} ${recheck.replay?.detail ?? ''}`);
    console.log(`VERIFIED recorded ${row.id}`);
  }

  if (await readFile(sqliProofFile, 'utf8') !== sqliProofOriginal ||
      await readFile(sqliModelFile, 'utf8') !== sqliModel ||
      await readFile(sqlCoreFile, 'utf8') !== sqlCore)
    throw new Error('An SQLi security source changed during verification');

  const total = names.length + sqliNames.length + sqliReport.results.length;
  console.log(`Rechecked ${total} abstract security-model proofs. The recorded search proofs also passed a separate kernel replay.`);
  return total;
}

if (isMain(import.meta.url)) {
  recheckSecurity().catch(error => { console.error(error.message); process.exitCode = 1; });
}
