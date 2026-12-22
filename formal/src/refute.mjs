import { rm, writeFile } from 'node:fs/promises';
import { GuardError, sourcePrefix, validateProblem } from './guard.mjs';
import { compileLean } from './compiler.mjs';
import { buildFreshness } from './kernel-replay.mjs';
import { assertModelImports } from './models.mjs';

// Search for values that make a statement false, before anybody tries to prove it.
// Lean's Plausible library, which comes with Mathlib, evaluates the statement on
// generated values. This is testing: a hit is a lead to prove, and a miss proves nothing.
// No result of this module is sealed, and the filing gate never reads one.

const TIMEOUT_MS = 120000;
export const REFUTE_NOTE = 'fva_refute is testing, not proof. Finding nothing does not show that the statement is true, and a counterexample counts only after fva_verify proves it.';

const integer = (value, fallback, name, max) => {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new GuardError(`${name} must be an integer from 1 to ${max}`);
  return value;
};

/** Read Plausible's report. `name := value` lines are the values that it chose. */
export function readCounterexample(message) {
  const block = message.match(/Found a counter-example!\n([\s\S]*?)\n?-{5,}/u)?.[1];
  if (block === undefined) return null;
  const lines = block.split('\n');
  const values = [];
  let fails = null;
  for (const line of lines) {
    const value = line.match(/^([^\s:]+) := (.*)$/u), issue = line.match(/^issue: (.*?)(?: does not hold)?$/u);
    if (value) values.push({ name: value[1], value: value[2] });
    else if (issue) fails = issue[1];
  }
  return { values, fails, report: block.trim() };
}

/** Decide what one Lean run of the search says. Only an error from Plausible itself can report a hit. */
export function readSearch(result) {
  const errors = result.diagnostics.filter(d => d.severity === 'error');
  if (result.timedOut) return { status: 'TIMEOUT' };
  if (result.launchError) return { status: 'ERROR', messages: [result.launchError] };
  for (const { message } of errors) {
    const counterexample = readCounterexample(message);
    if (counterexample) return { status: 'COUNTEREXAMPLE', counterexample };
  }
  if (errors.some(d => /Failed to create a `testable` instance/u.test(d.message))) return { status: 'NOT_TESTABLE' };
  const all = result.diagnostics.map(d => d.message);
  if (all.some(m => /Gave up after failing to generate values/u.test(m))) return { status: 'GAVE_UP' };
  if (errors.length || result.exitCode !== 0) return { status: 'ERROR', messages: errors.map(d => d.message.slice(0, 2000)).slice(0, 10) };
  return { status: 'NONE_FOUND' };
}

const NEXT = {
  COUNTEREXAMPLE: 'Check that these values describe something the real code can do. Then state the counterexample as its own theorem, prove it with fva_verify and role "counterexample", and reproduce it against the real code.',
  NONE_FOUND: 'No value that was tried breaks the statement. Go on to the proof. Raise maxSize if the bug would need larger numbers.',
  GAVE_UP: 'Almost no generated value satisfied the hypotheses, so the statement was hardly tested. Replace a narrow hypothesis with concrete values, and check that the hypotheses can hold at all.',
  NOT_TESTABLE: 'Lean cannot evaluate this statement. Quantify over plain values (Nat, Int, Bool, String, List, Fin) and build your own structures inside the statement, for example (inc ⟨v, l⟩).value. If the claim is a Prop that you defined, unfold it with setup, for example simp only [Safe]. An existential or an inductive Reachable cannot be tested.',
  TIMEOUT: 'The search ran out of time. Lower tests or maxSize.',
  ERROR: 'Read the messages. The statement or the setup did not elaborate.',
};

export async function refute({ problem: input, setup, tests, maxSize, seed }, { root, scratchFile, proofText, timeoutMs = TIMEOUT_MS }) {
  const problem = validateProblem(input);
  const options = { numInst: integer(tests, 1000, 'tests', 100000), maxSize: integer(maxSize, 100, 'maxSize', 1000000), randomSeed: integer(seed, 1, 'seed', 2 ** 32) };
  const models = await assertModelImports(root, problem.imports);
  const before = proofText(setup);
  const about = { id: problem.id, models: models.map(m => ({ module: m.module, sha256: m.sha256 })) };
  const built = await buildFreshness(root, problem.imports);
  if (!built.ok) return { status: 'ERROR', ...about, messages: [built.detail], next: 'Run fva_doctor and follow its remedies.', note: REFUTE_NOTE };
  const search = `plausible (config := { numInst := ${options.numInst}, maxSize := ${options.maxSize}, randomSeed := some ${options.randomSeed} })`;
  const source = `import Plausible\n${sourcePrefix(problem, 4000000)}${[...(before ? before.split('\n') : []), search].map(line => `  ${line}`).join('\n')}\n`;
  const file = await scratchFile(root, problem.id);
  let result;
  try {
    await writeFile(file, source, { flag: 'wx' });
    result = await compileLean(root, file, { timeoutMs });
  } finally { await rm(file, { force: true }); }
  const found = readSearch(result);
  return { ...found, ...about, searched: { tests: options.numInst, maxSize: options.maxSize, seed: options.randomSeed },
    ...(found.status === 'COUNTEREXAMPLE' && before ? { caution: 'The setup tactics changed the goal first. Check the values against the original statement.' } : {}),
    next: NEXT[found.status], note: REFUTE_NOTE };
}
