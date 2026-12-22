import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { sha256, validateProblem } from '../src/guard.mjs';
import { compileLean, assessFinal } from '../src/compiler.mjs';
import { isMain } from '../src/main.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const names = [
  'n8n_unit_test_runs_two_with_limit_one', 'remove_all_starts_waiting_executions',
  'current_queue_exceeds_limit', 'capacity_accounting', 'fixed_queue_safe',
  'fixed_queue_respects_limit', 'n8n_unit_test_fixed_runs_one',
];

export async function recheckN8nConcurrency() {
  const modelFile = path.join(root, 'FormalVerify/Examples/ConcurrencyQueueModel.lean');
  const model = await readFile(modelFile, 'utf8');
  const { problems } = JSON.parse(await readFile(path.join(root, 'examples/n8n-concurrency/problems.json'), 'utf8'));
  for (const problem of problems.map(validateProblem)) {
    if (problem.provenance.trustedModelSha256 !== sha256(model))
      throw new Error(`The n8n queue model no longer matches ${problem.id}'s recorded hash`);
  }
  const file = path.join(root, 'examples/n8n-concurrency/ConcurrencyQueue.lean');
  const original = await readFile(file, 'utf8');
  if (/\b(?:sorry|admit|sorryAx|axiom)\b/u.test(original)) throw new Error('A forbidden proof token appears in the n8n example');
  const compiled = await compileLean(root, file, { timeoutMs: 120000 });
  for (const name of names) {
    const assessment = assessFinal(compiled, name);
    if (!assessment.accepted) throw new Error(`n8n queue proof ${name} rejected: ${assessment.reason}`);
    console.log(`VERIFIED ${name}`);
  }
  if (await readFile(file, 'utf8') !== original || await readFile(modelFile, 'utf8') !== model)
    throw new Error('An n8n example source changed during verification');
  console.log(`Rechecked ${names.length} n8n ConcurrencyQueue proofs from the repository's own source with the kernel audit.`);
  return names.length;
}

if (isMain(import.meta.url)) {
  recheckN8nConcurrency().catch(error => { console.error(error.message); process.exitCode = 1; });
}
