#!/usr/bin/env node
import { revisionSummary } from '../src/reports/revisions.mjs';
const { FVA_BASE_ID: baseId, FVA_HEAD_ID: headId, FVA_INPUT_REPO: repo, FVA_INPUT_DIR: subdir,
  FVA_EXPECTED_REQUEST: expectedRequest, FVA_TRUST_DIR: trustDir, FVA_BASE_BUNDLE: base } = process.env;
try {
  if (![baseId, headId, repo, subdir, trustDir, base].every(Boolean)) throw new Error();
  const result = await revisionSummary({repo,subdir,base,baseId,headId,expectedRequest,trustDir});
  process.stdout.write(result.markdown);
  process.exitCode = result.exitCode;
} catch {
  console.error('Review held. Check local revision objects, input directory, protected receipt and trust settings.');
  process.exitCode = 2;
}
