import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { GuardError, WORD, executableEscape, leanImports, scanLean, sha256 } from './guard.mjs';
import { runProcess, parseLeanOutput } from './compiler.mjs';
import { requirePackages } from './root.mjs';
import { leanCommand } from './sandbox.mjs';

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
const FORBIDDEN = new RegExp(String.raw`${WORD}(?:theorem|lemma|axiom|axioms|sorry|sorryAx|opaque|unsafe|partial|implemented_by|extern|native_decide|ofReduceBool|ofReduceNat|trustCompiler|macro|macro_rules|syntax|elab|elab_rules|notation|infix|infixl|infixr|prefix|postfix|initialize|builtin_initialize|run_cmd|run_elab|run_meta|run_tac|set_option|declare_syntax_cat|export|local|scoped)\b`, 'u');
const ALLOWED_ATTRIBUTES = new Set(['simp', 'ext', 'reducible', 'inline', 'match_pattern']);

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
  const { code, unterminated } = scanLean(source);
  if (unterminated || code.includes('/-') || code.includes('-/')) throw new GuardError('The model has an unterminated comment or string');
  // Interpolated and raw strings follow other rules, and an interpolated string holds code.
  if (/[\p{L}\p{N}_]!\s*"|\br"/u.test(code)) throw new GuardError('Interpolated and raw strings are not admitted in a model');
  if (code.includes('«')) throw new GuardError('Quoted names are not admitted in a model');
  if (code.includes('#')) throw new GuardError('Commands that start with # are not admitted in a model');
  if (FORBIDDEN.test(code)) throw new GuardError(`The model uses a forbidden command: ${code.match(FORBIDDEN)[0]}`);
  for (const match of code.matchAll(/@\[([^\]]*)\]/gu)) {
    const names = match[1].split(',').map(x => x.trim());
    if (names.some(x => !ALLOWED_ATTRIBUTES.has(x))) throw new GuardError(`The model uses a forbidden attribute: @[${match[1]}]`);
  }
  if (/\battribute\b/u.test(code)) throw new GuardError('attribute commands are not admitted in a model');
  const escape = executableEscape(code);
  if (escape) throw new GuardError(`The model refers to something executable: ${escape}`);
  const imports = leanImports(source);
  for (const module of imports) {
    const ownModel = MODEL_MODULE.exec(module);
    if (!/^(?:Mathlib(?:\.[A-Za-z0-9_]+)*|Std(?:\.[A-Za-z0-9_]+)*|Init|FormalVerify\.Security\.Sql)$/u.test(module) &&
        !(ownModel && ownModel[1] !== name))
      throw new GuardError(`The model imports ${module}; only Init, Std, Mathlib, FormalVerify.Security.Sql and other models are admitted`);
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

/**
 * Every local module that these imports load, directly or through another local
 * module. A missing or unreadable file is refused: its meaning is unknown.
 */
export async function localModules(projectRoot, imports) {
  const found = new Set(imports.filter(isLocal));
  for (const module of found) {
    if (found.size > 512) throw new GuardError('The local model graph exceeds 512 modules');
    const source = await readFile(path.join(projectRoot, `${module.split('.').join('/')}.lean`), 'utf8')
      .catch(() => { throw new GuardError(`The source of ${module} is missing`); });
    for (const name of leanImports(source)) if (isLocal(name)) found.add(name);
  }
  return [...found];
}

const isLocal = name => name === 'FormalVerify' || name.startsWith('FormalVerify.');
const objectBase = (projectRoot, module) => path.join(projectRoot, '.lake/build/lib/lean', module.split('.').join('/'));
const digestOf = file => readFile(file).then(sha256, () => null);

/** Everything that decides what a compiled model means, as it is on disk now. */
async function buildInputs(projectRoot, imports) {
  const files = await Promise.all(['lean-toolchain', 'lake-manifest.json'].map(async file => [file, await digestOf(path.join(projectRoot, file))]));
  const nested = await Promise.all(imports.filter(isLocal).sort()
    .map(async name => [name, await digestOf(`${objectBase(projectRoot, name)}.olean`)]));
  return { ...Object.fromEntries(files), ...Object.fromEntries(nested) };
}

/** True when this module was built by writeModel from the source and imports that are on disk now. */
export async function modelBuildIsCurrent(projectRoot, module, stack = []) {
  const match = MODEL_MODULE.exec(module);
  if (!match || stack.includes(module)) return false;
  const base = objectBase(projectRoot, module);
  const record = await readFile(`${base}.fva.json`, 'utf8').then(JSON.parse, () => null);
  const source = await readFile(modelPath(projectRoot, match[1]), 'utf8').catch(() => null);
  if (!record || source === null || record.version !== 1 || record.sourceSha256 !== sha256(source) ||
      record.oleanSha256 !== await digestOf(`${base}.olean`)) return false;
  const imports = leanImports(source);
  if (JSON.stringify(record.inputs) !== JSON.stringify(await buildInputs(projectRoot, imports))) return false;
  for (const nested of imports.filter(name => MODEL_MODULE.test(name)))
    if (!await modelBuildIsCurrent(projectRoot, nested, [...stack, module])) return false;
  return true;
}

/**
 * Check a model, build it in a sandboxed scratch directory, and install the source
 * and its compiled file together only if the build succeeds. After a failed build
 * the previous model, source and compiled file, is still in place.
 */
export async function writeModel(projectRoot, name, source, { lake = 'lake', timeoutMs = 300000 } = {}) {
  const checked = checkModelSource(source, name);
  const file = modelPath(projectRoot, name);
  const result = { ...checked, path: `${MODEL_DIRECTORY}/${name}.lean` };
  const failed = (messages, timedOut = false) => ({ ...result, built: false, timedOut, messages });
  if (checked.imports.includes(checked.module)) throw new GuardError('A model cannot import itself');
  await requirePackages(projectRoot);
  await assertModelImports(projectRoot, checked.imports);
  // On a disk that ignores case, two such names would share one file.
  const twin = (await readdir(path.join(projectRoot, MODEL_DIRECTORY)).catch(() => []))
    .find(other => other !== `${name}.lean` && other.toLowerCase() === `${name}.lean`.toLowerCase());
  if (twin) throw new GuardError(`A model named ${twin.slice(0, -5)} exists; pick a name that differs in more than letter case`);
  for (const nested of checked.imports.filter(isLocal)) {
    if (await modelBuildIsCurrent(projectRoot, nested)) continue;
    const raw = await runProcess(lake, ['build', '--no-build', nested], { cwd: projectRoot, timeoutMs });
    if (raw.exitCode !== 0) return failed([`${nested} changed after it was built. Write that model again first.`], raw.timedOut);
  }
  const inputs = await buildInputs(projectRoot, checked.imports);
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'fva-model-'));
  try {
    const staged = path.join(scratch, `${checked.module.split('.').join('/')}.lean`);
    await mkdir(path.dirname(staged), { recursive: true });
    await writeFile(staged, source, { flag: 'wx', mode: 0o444 });
    const output = await mkdtemp(path.join(scratch, 'out-'));
    const launch = await leanCommand(projectRoot, ['--json', '-j1', '-M2048', '-R', scratch, '-o', path.join(output, 'model.olean'),
      '-i', path.join(output, 'model.ilean'), staged], { lake, writable: [output] });
    const raw = await runProcess(launch.command, launch.args, { cwd: projectRoot, env: launch.env, timeoutMs });
    const { diagnostics, unparsed } = parseLeanOutput(raw.stdout);
    // Keep Lean's messages readable for the agent, with the path it knows.
    const messages = [...diagnostics.map(d => `${d.severity}: ${result.path}:${d.start?.line ?? 0}:${d.start?.column ?? 0}: ${d.message}`),
      ...unparsed, ...raw.stderr.split('\n').filter(Boolean), ...(raw.launchError ? [raw.launchError] : [])].slice(0, 60);
    const olean = await readFile(path.join(output, 'model.olean')).catch(() => null);
    if (raw.exitCode !== 0 || raw.timedOut || raw.truncated || !olean || diagnostics.some(d => d.severity === 'error' || (d.severity === 'warning' && /declaration uses 'sorry'/u.test(d.message)))) return failed(messages, raw.timedOut);

    const base = objectBase(projectRoot, checked.module);
    await mkdir(path.dirname(file), { recursive: true });
    await mkdir(path.dirname(base), { recursive: true });
    const install = async (target, bytes) => {
      const temporary = `${target}.${process.pid}.tmp`;
      await writeFile(temporary, bytes, { mode: 0o644 });
      await rename(temporary, target);
    };
    // The record is removed first and written last, so an interrupted install reads as not built.
    // Lake's own trace goes too: it describes the compiled file that is being replaced.
    for (const suffix of ['.fva.json', '.trace', '.olean.hash', '.ilean.hash']) await rm(`${base}${suffix}`, { force: true });
    await install(file, source);
    await install(`${base}.olean`, olean);
    await install(`${base}.ilean`, await readFile(path.join(output, 'model.ilean')).catch(() => '{}'));
    await install(`${base}.fva.json`, JSON.stringify({ version: 1, sourceSha256: checked.sha256, oleanSha256: sha256(olean), inputs }, null, 2) + '\n');
    return { ...result, built: true, timedOut: false, messages };
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

export { parseLeanOutput };
