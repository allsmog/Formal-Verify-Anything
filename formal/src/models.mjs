import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { GuardError, sha256 } from './guard.mjs';
import { runProcess, parseLeanOutput } from './compiler.mjs';

// Agent-written models live in FormalVerify/Models/<Name>.lean and are imported
// as FormalVerify.Models.<Name>. A model holds definitions only. It is a trusted
// input that a person reviews: the proof gate checks proofs about the model, not
// whether the model matches the real code.
export const MODEL_DIRECTORY = 'FormalVerify/Models';
export const MODEL_MODULE = /^FormalVerify\.Models\.([A-Z][A-Za-z0-9]*)$/;
const MODEL_NAME = /^[A-Z][A-Za-z0-9]*$/;
const MAX_MODEL_BYTES = 262144;

// Commands that state proofs, add axioms, run code during the build, or change
// the elaborator. Proofs belong in proof tasks, where the final gate audits them.
const FORBIDDEN = /\b(?:theorem|lemma|axiom|axioms|sorry|admit|sorryAx|opaque|unsafe|partial|implemented_by|extern|native_decide|ofReduceBool|ofReduceNat|trustCompiler|macro|macro_rules|syntax|elab|elab_rules|notation|infix|infixl|infixr|prefix|postfix|initialize|builtin_initialize|run_cmd|run_elab|run_meta|run_tac|set_option|declare_syntax_cat|export|local|scoped)\b/u;
const EXECUTABLE_NAMESPACE = /\b(?:IO|Lean|Meta|Elab|System)\s*\./u;
const ALLOWED_ATTRIBUTES = new Set(['simp', 'reducible', 'inline', 'match_pattern']);

export function modelPath(projectRoot, name) {
  if (!MODEL_NAME.test(name)) throw new GuardError('A model name is one capitalized identifier, such as ConcurrencyQueue');
  return path.join(projectRoot, MODEL_DIRECTORY, `${name}.lean`);
}

export const modelModule = name => `FormalVerify.Models.${name}`;

/** Admit a model source only if it holds imports, namespaces and definitions. */
export function checkModelSource(source, name) {
  if (typeof name !== 'string' || !MODEL_NAME.test(name))
    throw new GuardError('A model name is one capitalized identifier, such as ConcurrencyQueue');
  if (typeof source !== 'string' || !source.trim() || Buffer.byteLength(source) > MAX_MODEL_BYTES)
    throw new GuardError(`A model must be nonempty text of at most ${MAX_MODEL_BYTES} bytes`);
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/u.test(source)) throw new GuardError('The model contains control characters');
  // Remove comments and strings before the token checks, so prose may say anything.
  const code = source.replace(/\/-[\s\S]*?-\//gu, ' ').replace(/--[^\n]*/gu, ' ').replace(/"(?:[^"\\]|\\.)*"/gu, '""');
  if (code.includes('/-') || code.includes('-/')) throw new GuardError('The model has an unterminated or nested comment');
  if (code.includes('#')) throw new GuardError('Commands that start with # are not admitted in a model');
  if (FORBIDDEN.test(code)) throw new GuardError(`The model uses a forbidden command: ${code.match(FORBIDDEN)[0]}`);
  if (EXECUTABLE_NAMESPACE.test(code)) throw new GuardError('The model refers to an executable or meta-level namespace');
  for (const match of code.matchAll(/@\[([^\]]*)\]/gu)) {
    const names = match[1].split(',').map(x => x.trim());
    if (names.some(x => !ALLOWED_ATTRIBUTES.has(x))) throw new GuardError(`The model uses a forbidden attribute: @[${match[1]}]`);
  }
  if (/\battribute\b/u.test(code)) throw new GuardError('attribute commands are not admitted in a model');
  const imports = [...code.matchAll(/^\s*import\s+([^\s]+)/gmu)].map(m => m[1]);
  for (const module of imports) {
    const ownModel = MODEL_MODULE.exec(module);
    if (!/^(?:Mathlib(?:\.[A-Za-z0-9_]+)*|Std(?:\.[A-Za-z0-9_]+)*|Init)$/u.test(module) &&
        !(ownModel && ownModel[1] !== name))
      throw new GuardError(`The model imports ${module}; only Init, Std, Mathlib and other models are admitted`);
  }
  if (!imports.length) throw new GuardError('Start the model with at least one import, such as import Init');
  return { name, module: modelModule(name), sha256: sha256(source), imports };
}

/**
 * Read and re-check each model module that a problem imports, and every model
 * those models import in turn. A proof depends on the whole model closure, so
 * an edit to a nested model must change the returned digests. Direct imports
 * come first in problem order; nested models follow in depth-first order and
 * name the model that first imported them. A missing nested model or an
 * import cycle is rejected rather than silently pruned.
 */
export async function assertModelImports(projectRoot, imports) {
  const models = [];
  const seen = new Set();
  const load = async (module, importedBy, stack) => {
    const match = MODEL_MODULE.exec(module);
    if (!match) return;
    if (stack.includes(module)) throw new GuardError(`Model import cycle: ${[...stack, module].join(' -> ')}`);
    if (seen.has(module)) return;
    seen.add(module);
    let source;
    try { source = await readFile(modelPath(projectRoot, match[1]), 'utf8'); }
    catch {
      throw new GuardError(importedBy === null
        ? `Model ${module} does not exist; write it with fva_write_model first`
        : `Model ${module}, imported by ${importedBy}, does not exist; write it with fva_write_model first`);
    }
    const checked = checkModelSource(source, match[1]);
    models.push({ ...checked, path: `${MODEL_DIRECTORY}/${match[1]}.lean`, reviewed: false,
      ...(importedBy === null ? {} : { importedBy }) });
    for (const nested of checked.imports) await load(nested, module, [...stack, module]);
  };
  for (const module of imports) await load(module, null, []);
  return models;
}

/** Write a checked model atomically and build it, so proof tasks can import it. */
export async function writeModel(projectRoot, name, source, { lake = 'lake', timeoutMs = 300000 } = {}) {
  const checked = checkModelSource(source, name);
  const file = modelPath(projectRoot, name);
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, source, { mode: 0o644 });
  await rename(temporary, file);
  const raw = await runProcess(lake, ['build', checked.module], { cwd: projectRoot, timeoutMs, maxOutputBytes: 1048576 });
  // Lake prints Lean messages as "error: file:line:col: message". Keep them readable for the agent.
  const messages = (raw.stdout + raw.stderr).split('\n').filter(x => /^(?:error|warning)\b/u.test(x.trim()) ||
    /\.lean:\d+:\d+:/u.test(x)).slice(0, 60);
  return { ...checked, path: `${MODEL_DIRECTORY}/${name}.lean`, built: raw.exitCode === 0 && !raw.timedOut,
    timedOut: raw.timedOut, messages };
}

export { parseLeanOutput };
