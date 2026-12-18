#!/usr/bin/env node
import { reviewSummary } from '../src/reports/pr.mjs';
const [base, head, ...extra] = process.argv.slice(2);
const env = process.env;
try {
  if (!base || !head || extra.length) throw new TypeError('Provide the base bundle and candidate directory');
  const result = await reviewSummary({ base, head, baseId: env.FVA_BASE_ID, headId: env.FVA_HEAD_ID,
    mergeId: env.FVA_MERGE_ID, expectedRequest: env.FVA_EXPECTED_REQUEST, trustDir: env.FVA_TRUST_DIR });
  process.stdout.write(result.markdown);
  process.exitCode = result.exitCode;
} catch {
  process.stderr.write('Review unavailable. Check the base, candidate, full revision IDs and protected settings.\n');
  process.exitCode = 2;
}
