// FVA-024 compare two clean scalar runs (Base A and Base B) from approved base inputs.
// Pure comparison of recorded run summaries. Timing is reported, never compared.
// Agreement is necessary but not sufficient; the result is never promotable here.

import { SHA256_RE, isPlaceholderDigest } from '../../formal/src/providers/anneal/json.mjs';

export const IDENTITY_FIELDS = Object.freeze([
  'normalizedRequestSha256', 'sourceSet', 'selectedBodies', 'semanticEpochs',
  'generatedClaimSha256', 'buildSha256', 'auditSha256', 'outcome', 'scope',
]);

const canonical = (v) => JSON.stringify(v, (_, x) => (x && typeof x === 'object' && !Array.isArray(x)
  ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x));

function independence(run, label, problems) {
  if (typeof run?.runId !== 'string' || !run.runId) problems.push(`${label}: missing run id`);
  if (typeof run?.workerId !== 'string' || !run.workerId) problems.push(`${label}: missing worker id`);
  for (const [key, name] of [['setupId', 'setup id'], ['artifactsRoot', 'artifacts root'], ['virtualRoot', 'virtual root']]) {
    if (typeof run?.[key] !== 'string' || !run[key]) problems.push(`${label}: missing ${name}`);
  }
  if (run?.inheritedGeneratedData !== false) problems.push(`${label}: generated data may be inherited`);
  if (!Array.isArray(run?.credentialsPresent) || run.credentialsPresent.length) problems.push(`${label}: credentials present or unknown`);
  if (run?.modelCalls !== 0) problems.push(`${label}: model calls present or unknown`);
  if (typeof run?.artifactsSha256 !== 'string' || !SHA256_RE.test(run.artifactsSha256) || isPlaceholderDigest(run.artifactsSha256)) {
    problems.push(`${label}: retained artifact manifest digest missing`);
  }
  if (run?.journalState !== 'recorded') problems.push(`${label}: journal not recorded`);
}

export function compareCleanRuns(a, b) {
  const problems = [];
  independence(a, 'base-a', problems);
  independence(b, 'base-b', problems);
  if (a?.runId && a.runId === b?.runId) problems.push('same run id');
  if (a?.workerId && a.workerId === b?.workerId) problems.push('same worker');
  if (a?.setupId && a.setupId === b?.setupId) problems.push('shared setup');
  if (a?.artifactsRoot && a.artifactsRoot === b?.artifactsRoot) problems.push('shared artifact storage');
  if (a?.virtualRoot !== b?.virtualRoot) problems.push('virtual paths differ');
  if (a?.inputsSha256 !== b?.inputsSha256 || !SHA256_RE.test(a?.inputsSha256 ?? '')) problems.push('runs did not start from the same approved inputs');

  const divergences = [];
  for (const field of IDENTITY_FIELDS) {
    const x = a?.identity?.[field];
    const y = b?.identity?.[field];
    if (x === undefined || y === undefined) divergences.push({ field, kind: 'missing' });
    else if (canonical(x) !== canonical(y)) divergences.push({ field, kind: 'differs' });
  }
  const agree = problems.length === 0 && divergences.length === 0;
  return {
    status: agree ? 'agreeing-runs' : problems.length ? 'not-independent' : 'divergent',
    agree,
    problems,
    divergences,
    timing: { 'base-a': a?.timing ?? null, 'base-b': b?.timing ?? null, compared: false },
    promotable: false,
    note: 'Two runs of one engine are independent runs, not independent checkers.',
  };
}
