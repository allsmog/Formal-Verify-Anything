import { rm, writeFile } from 'node:fs/promises';
import { compileLean } from './compiler.mjs';
import { sourceHeader } from './guard.mjs';

// Look at an approved statement, never at a proof, and say what a reader could miss:
// hypotheses that contradict each other, or a claim that holds for any model at all.
// This is advice. It runs in a Lean process of its own, and no verdict depends on it.
// See FormalVerify/Statement.lean.

export const STATEMENT_MODULE = 'FormalVerify.Statement';
const PREFIX = 'FVA_STATEMENT:';
const names = value => Array.isArray(value) && value.every(x => typeof x === 'string');

/** Read the one line that #fva_statement prints. Anything else means that the check did not finish. */
export function readStatement(result, id) {
  if (result.timedOut || result.launchError || result.truncated || result.exitCode !== 0) return null;
  const lines = result.diagnostics.filter(d => d.severity === 'information' && d.message.startsWith(PREFIX));
  if (lines.length !== 1) return null;
  let found;
  try { found = JSON.parse(lines[0].message.slice(PREFIX.length)); } catch { return null; }
  if (found?.version !== 1 || found.declaration !== id || typeof found.contradiction !== 'boolean' ||
      typeof found.independent !== 'boolean' || !names(found.replaced) || !names(found.definitions)) return null;
  const { contradiction, independent, replaced, definitions } = found;
  return { status: 'CHECKED', contradiction, independent, replaced, definitions };
}

/** Never throws: without an answer the caller goes on without the advice, and a proof keeps its receipt. */
export async function inspectStatement(root, problem, { scratchFile, timeoutMs = 120000 }) {
  const unavailable = detail => ({ status: 'UNAVAILABLE', detail: String(detail).slice(0, 500) });
  let file = null;
  try {
    file = await scratchFile(root, `${problem.id}-statement`);
    const statement = problem.statement.replace(/^theorem\b/u, 'axiom');
    await writeFile(file, `import ${STATEMENT_MODULE}\n${sourceHeader(problem, 400000)}${statement}\n\n#fva_statement ${problem.id}\n`, { flag: 'wx', mode: 0o444 });
    const result = await compileLean(root, file, { timeoutMs });
    return readStatement(result, problem.id) ?? unavailable(result.timedOut ? 'timed out'
      : result.launchError ?? result.diagnostics.find(d => d.severity === 'error')?.message ?? 'no answer');
  } catch (error) { return unavailable(error.message); }
  finally { if (file) await rm(file, { force: true }).catch(() => {}); }
}

/** `known` holds warnings that the kernel check already gave, so none is said twice. */
export function statementWarnings(found, known = []) {
  if (found?.status !== 'CHECKED') return [];
  if (found.contradiction) return known.some(x => x.startsWith('VACUOUS:')) ? []
    : ['VACUOUS: with the model definitions unfolded, the hypotheses contradict each other, so this theorem holds whatever its conclusion is. Fix the hypotheses.'];
  if (found.independent) return [`SAYS NOTHING ABOUT THE MODEL: this statement still holds when ${found.replaced.join(', ')} ${found.replaced.length === 1 ? 'is replaced by anything' : 'are replaced by anything'} of the same type. State what the code does, not what is true of every program.`];
  return [];
}
