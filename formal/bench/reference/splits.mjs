// Repository-level partitions. A repository and every family in it land in
// exactly one partition, so an original, its mutated subject, weakened
// specification, altered observer and changed build are never split.
import { sha256 } from './core.mjs';

export const SPLIT_SALT = 'fva.bench.reference.split/1';
export const PARTITIONS = Object.freeze(['dev', 'holdout']);

/** Deterministic assignment: repositories ordered by salted hash, the first share held out. */
export function assignSplits(tasks, { holdoutShare = 1 / 3, salt = SPLIT_SALT } = {}) {
  if (!(holdoutShare > 0 && holdoutShare < 1)) throw new RangeError('holdoutShare must be between 0 and 1');
  const repositories = [...new Set(tasks.map(t => t.repository))]
    .map(repository => ({ repository, key: sha256(`${salt}\n${repository}`) }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const holdoutCount = Math.min(repositories.length - 1, Math.max(1, Math.round(repositories.length * holdoutShare)));
  return Object.fromEntries(repositories.map(({ repository }, index) => [repository, index < holdoutCount ? 'holdout' : 'dev']));
}

/** Problems with a split: any family, task or repository seen in more than one partition. */
export function checkSplits(cases, assignment) {
  const problems = [];
  const seen = { family: new Map(), taskId: new Map(), repository: new Map() };
  for (const c of cases) {
    const partition = assignment[c.repository];
    if (!PARTITIONS.includes(partition)) { problems.push(`${c.caseId}: repository ${c.repository} has no partition`); continue; }
    for (const key of Object.keys(seen)) {
      const previous = seen[key].get(c[key]);
      if (previous && previous !== partition) problems.push(`${key} ${c[key]} spans ${previous} and ${partition}`);
      seen[key].set(c[key], partition);
    }
  }
  return [...new Set(problems)];
}
