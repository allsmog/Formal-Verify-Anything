#!/usr/bin/env node
// Writes problems.json from the theorem statements in ConcurrencyQueue.lean.
// Each task imports only the definition module, never the proof file.
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { sha256 } from '../../formal/src/guard.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const modelPath = 'FormalVerify/Examples/ConcurrencyQueueModel.lean';
const proofPath = 'examples/n8n-concurrency/ConcurrencyQueue.lean';
const ids = [
  'n8n_unit_test_runs_two_with_limit_one',
  'remove_all_starts_waiting_executions',
  'current_queue_exceeds_limit',
  'n8n_unit_test_fixed_runs_one',
  'capacity_accounting',
  'fixed_queue_respects_limit',
];
const model = await readFile(path.join(root, modelPath), 'utf8');
const proofs = await readFile(path.join(root, proofPath), 'utf8');
const problems = ids.map(id => {
  const start = proofs.indexOf(`theorem ${id}`);
  if (start < 0) throw new Error(`Missing theorem ${id}`);
  const rest = proofs.slice(start);
  const statement = rest.slice(0, rest.search(/\s*:=/u)) + ' ';
  return {
    id, tier: 0, category: 'n8n_concurrency_model', statement,
    imports: ['FormalVerify.Examples.ConcurrencyQueueModel', 'Mathlib.Tactic.NormNum'],
    opens: ['FormalVerify.Examples.ConcurrencyQueue'],
    provenance: {
      origin: 'Model of packages/cli/src/concurrency/concurrency-queue.ts in n8n (n8n-io/n8n@5ddb1317d). Not a public benchmark item.',
      statementSha256: sha256(statement),
      trustedModelPath: modelPath,
      trustedModelSha256: sha256(model),
      proofFileIsNotImported: proofPath,
    },
  };
});
await writeFile(path.join(root, 'examples/n8n-concurrency/problems.json'), JSON.stringify({ problems }, null, 2) + '\n');
console.log(`Wrote ${problems.length} problems`);
