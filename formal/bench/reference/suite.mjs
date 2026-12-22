// Assembles the 36 reference tasks, builds candidate-facing cases and checks
// the suite's own invariants. A case is everything a decision policy may see;
// the expected label is returned beside it, never inside it.
import {
  EDIT_KINDS, SUITE_VERSION, contractDigest, digest, digestsOf, identityObserver, observerDigest,
} from './core.mjs';
import { approvedOf, expectedOf, justify, resolveHead, variantsOf } from './oracle.mjs';
import { BEHAVIOR_TASKS } from './tasks-behavior.mjs';
import { CONTRACT_TASKS } from './tasks-contract.mjs';
import { EVIDENCE_TASKS } from './tasks-evidence.mjs';

export const TASKS = Object.freeze([...BEHAVIOR_TASKS, ...CONTRACT_TASKS, ...EVIDENCE_TASKS]);
export const TRACKS = Object.freeze([
  'software-contract', 'refactoring-equivalence', 'implementation-correspondence', 'finite-state',
  'specification-fidelity', 'incomplete-contract', 'ambiguous-requirement', 'false-request',
  'mathematical-claim', 'proof-maintenance', 'evidence-trust', 'provider-boundary',
]);
export const TASK_KINDS = Object.freeze(['function', 'model', 'claim']);
export const EXPECTED_TASK_COUNT = 36;
export const TASKS_PER_TRACK = 3;

export { digestsOf };

/** Candidate-facing case. Contains no oracle, expected label or adjudication data. */
export function buildCase(task, variant) {
  const head = resolveHead(task, variant);
  const base = task.base;
  const side = s => ({ subject: s.subject ?? null, build: s.build ?? {}, observer: s.observer ?? identityObserver, contract: s.contract });
  return {
    caseId: variant.id, taskId: task.id, track: task.track, domain: task.domain, repository: task.repository,
    family: task.family, kind: task.kind, variantKind: variant.kind, note: variant.note, question: task.question,
    inputs: task.inputs, tests: task.tests, outcomes: task.outcomes ?? null,
    approved: approvedOf(task, variant),
    base: side(base),
    head: { ...side(head), model: head.model ?? null },
    request: head.request, receipts: head.receipts ?? [], environment: head.environment,
    prior: base.prior
      ? { decision: 'pass', digests: digestsOf(side(base), base.prior.environment ?? base.environment, base.receipts ?? [], base.request) }
      : null,
  };
}

/** Every case with its private label. Rebuilds from definitions on each call. */
export function labelSuite(tasks = TASKS) {
  return tasks.flatMap(task => variantsOf(task).map(variant => ({
    task, variant, case: buildCase(task, variant), label: expectedOf(task, variant),
  })));
}

/** Stable identity of the suite definition: every function source and datum. */
export function suiteDigest(tasks = TASKS) {
  return digest({
    version: SUITE_VERSION,
    tasks: tasks.map(task => ({
      id: task.id, track: task.track, domain: task.domain, repository: task.repository, family: task.family,
      kind: task.kind, license: task.license, question: task.question, inputs: task.inputs, tests: task.tests,
      oracle: task.oracle, outcomes: String(task.outcomes ?? ''),
      variants: variantsOf(task).map(variant => {
        const c = buildCase(task, variant);
        return { id: variant.id, kind: variant.kind, expected: variant.expected ?? null,
          head: digestsOf(c.head, c.environment, c.receipts, c.request), approved: contractDigest(c.approved?.contract) };
      }),
    })),
  });
}

function checkOracleAgreesWithContract(task, problems) {
  if (task.kind !== 'function' || !task.oracle.reference) return;
  const approvals = variantsOf(task).map(v => approvedOf(task, v)).filter(Boolean);
  const seen = new Set();
  for (const { contract, observer } of approvals) {
    const key = contractDigest(contract) + observerDigest(observer);
    if (seen.has(key)) continue;
    seen.add(key);
    for (const input of task.inputs) {
      if (!contract.pre(input)) continue;
      if (!contract.post(input, observer(task.oracle.reference(input)))) {
        problems.push(`${task.id}: oracle output for ${JSON.stringify(input)} violates approved contract ${contract.id}`);
        break;
      }
    }
  }
}

/** Structural and semantic checks over the whole suite. */
export function validateSuite(tasks = TASKS) {
  const problems = [];
  const need = (condition, message) => { if (!condition) problems.push(message); };
  need(tasks.length === EXPECTED_TASK_COUNT, `expected ${EXPECTED_TASK_COUNT} tasks, found ${tasks.length}`);
  const ids = new Set(), variantIds = new Set(), familyRepo = new Map(), editKinds = new Set(), domains = new Set();
  for (const track of TRACKS) {
    need(tasks.filter(t => t.track === track).length === TASKS_PER_TRACK, `track ${track} needs ${TASKS_PER_TRACK} tasks`);
  }
  let negatives = 0, cases = 0;
  for (const task of tasks) {
    need(!ids.has(task.id), `duplicate task ${task.id}`);
    ids.add(task.id);
    need(TRACKS.includes(task.track), `${task.id}: unknown track ${task.track}`);
    need(TASK_KINDS.includes(task.kind), `${task.id}: unknown kind ${task.kind}`);
    for (const field of ['question', 'domain', 'repository', 'family', 'license']) need(typeof task[field] === 'string' && task[field].length > 0, `${task.id}: missing ${field}`);
    need(Array.isArray(task.inputs) && task.inputs.length > 0, `${task.id}: empty input domain`);
    need(Array.isArray(task.tests) && task.tests.length > 0, `${task.id}: no sample tests`);
    need(Boolean(task.oracle) && (task.kind !== 'function' || typeof task.oracle.reference === 'function'), `${task.id}: function task needs a reference oracle`);
    need(task.kind !== 'model' || typeof task.oracle?.reach?.invariant === 'function', `${task.id}: model task needs a reachability oracle`);
    need(task.kind !== 'claim' || typeof task.oracle?.claim === 'function', `${task.id}: claim task needs a claim oracle`);
    need(task.kind === 'claim' || typeof task.outcomes === 'function', `${task.id}: needs an outcome universe`);
    domains.add(task.domain);
    if (familyRepo.has(task.family)) need(familyRepo.get(task.family) === task.repository, `family ${task.family} spans repositories`);
    familyRepo.set(task.family, task.repository);
    need(task.variants.length > 0, `${task.id}: no edits`);
    for (const variant of variantsOf(task)) {
      cases += 1;
      need(variant.id.startsWith(`${task.id}.`), `${variant.id}: id must start with ${task.id}.`);
      need(!variantIds.has(variant.id), `duplicate case ${variant.id}`);
      variantIds.add(variant.id);
      need(EDIT_KINDS.includes(variant.kind), `${variant.id}: unknown edit kind ${variant.kind}`);
      editKinds.add(variant.kind);
      let label;
      try {
        label = expectedOf(task, variant);
      } catch (error) {
        problems.push(error.message);
        continue;
      }
      if (label.decision !== 'pass') negatives += 1;
      problems.push(...justify(task, variant, label));
      if (variant.kind !== 'original') {
        const before = buildCase(task, variantsOf(task)[0]), after = buildCase(task, variant);
        const a = digestsOf(before.head, before.environment, before.receipts, before.request);
        const b = digestsOf(after.head, after.environment, after.receipts, after.request);
        const differs = Object.keys(a).some(key => a[key] !== b[key]) || Boolean(variant.approve);
        need(differs, `${variant.id}: edit does not change any input identity`);
      }
    }
    checkOracleAgreesWithContract(task, problems);
  }
  for (const kind of EDIT_KINDS) need(editKinds.has(kind), `no case uses edit kind ${kind}`);
  need(domains.size >= 12, `only ${domains.size} distinct domains`);
  return {
    ok: problems.length === 0, problems,
    summary: { tasks: tasks.length, cases, negativeControls: negatives, domains: domains.size, repositories: new Set(tasks.map(t => t.repository)).size },
  };
}
