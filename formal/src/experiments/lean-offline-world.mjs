// Offline Lean stand-in for search experiments (FVA-043, FVA-044, FVA-045, FVA-061).
//
// This is a deterministic test double, not Lean. It evaluates the exact
// sources rendered by engine.mjs (exploration probes and complete standalone
// proofs) against a synthetic fixture "world" that says which tactic closes or
// splits which goal. Results use compileLean's structured shape: the stand-in
// writes Lean-style JSON diagnostics and passes them through the unchanged
// parseLeanOutput, so engine observation rules and assessBoundFinal apply exactly
// as they do to real compiler output. World outcomes are fixture data and are
// never predictions of real Lean behaviour.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseLeanOutput } from '../compiler.mjs';

export const OFFLINE_BACKEND = 'offline-fixture-session';
export const WORLD_FILE = 'fva-offline-worlds.json';
export const SHIM_FILE = 'env';
export const DEFAULT_COST_MODEL = Object.freeze({ coldImportMs: 400, elaborationMs: 20, residentBytesPerImport: 64 * 1024 * 1024 });
export const DEFAULT_TACTIC_ERROR = 'fixture: tactic failed';

export class OfflineWorldError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'OfflineWorldError';
    this.code = code;
  }
}

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isText = value => typeof value === 'string' && value.length > 0 && !value.includes('\n');
const theoremName = /^[A-Za-z_][A-Za-z0-9_']*$/;
const goalId = /^[A-Za-z0-9_.-]+$/;
const count = value => Number.isSafeInteger(value) && value >= 0;

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function fail(message) { throw new OfflineWorldError('invalid_world', message); }

function checkGoalRef(world, id, where) {
  if (typeof id !== 'string' || !Object.hasOwn(world.goals, id)) fail(`${where} names unknown goal ${String(id)}`);
}

/** Validate one synthetic world and return a frozen copy. Malformed fixtures fail closed. */
export function validateWorld(input) {
  if (!isRecord(input)) fail('A world must be an object');
  const world = structuredClone(input);
  if (!theoremName.test(world.theorem ?? '')) fail('World theorem must be a simple identifier');
  if (!isRecord(world.goals) || !Object.keys(world.goals).length) fail('World goals are required');
  for (const [id, goal] of Object.entries(world.goals)) {
    if (!goalId.test(id)) fail(`Invalid goal id ${id}`);
    if (!isRecord(goal) || !isText(goal.target) || !isText(goal.targetHead) || !Array.isArray(goal.hypotheses))
      fail(`Goal ${id} needs target, targetHead and hypotheses`);
    for (const h of goal.hypotheses)
      if (!isRecord(h) || !isText(h.name) || !isText(h.type)) fail(`Goal ${id} has a malformed hypothesis`);
    if (goal.mvarDeps !== undefined && (!Array.isArray(goal.mvarDeps) || !goal.mvarDeps.every(isText)))
      fail(`Goal ${id} has malformed mvarDeps`);
  }
  checkGoalRef(world, world.root, 'root');
  world.tactics ??= {};
  world.haves ??= {};
  world.finalWarnings ??= {};
  world.falseClosures ??= {};
  world.axioms ??= ['propext'];
  for (const key of ['tactics', 'haves', 'finalWarnings', 'falseClosures'])
    if (!isRecord(world[key])) fail(`${key} must be an object keyed by goal`);
  for (const [id, table] of Object.entries(world.tactics)) {
    checkGoalRef(world, id, 'tactics');
    if (!isRecord(table)) fail(`tactics.${id} must be an object`);
    for (const [tactic, outcome] of Object.entries(table)) {
      if (!isText(tactic)) fail(`tactics.${id} has a malformed tactic`);
      if (Array.isArray(outcome)) outcome.forEach(child => checkGoalRef(world, child, `tactics.${id}.${tactic}`));
      else if (!isRecord(outcome) || !isText(outcome.error)) fail(`tactics.${id}.${tactic} must be goal ids or {error}`);
    }
  }
  for (const [id, table] of Object.entries(world.haves)) {
    checkGoalRef(world, id, 'haves');
    for (const [type, pair] of Object.entries(table ?? {})) {
      if (!isText(type) || !Array.isArray(pair) || pair.length !== 2) fail(`haves.${id} entries must be [lemma, continuation]`);
      pair.forEach(child => checkGoalRef(world, child, `haves.${id}`));
    }
  }
  for (const [id, table] of Object.entries(world.finalWarnings)) {
    checkGoalRef(world, id, 'finalWarnings');
    for (const [tactic, warnings] of Object.entries(table ?? {})) {
      if (!Array.isArray(warnings)) fail(`finalWarnings.${id}.${tactic} must be an array`);
      for (const warning of warnings)
        if (!isRecord(warning) || typeof warning.message !== 'string' || !warning.message ||
            (warning.span !== undefined && !isText(warning.span))) fail(`finalWarnings.${id}.${tactic} is malformed`);
    }
  }
  for (const [id, list] of Object.entries(world.falseClosures)) {
    checkGoalRef(world, id, 'falseClosures');
    if (!Array.isArray(list) || !list.every(isText)) fail(`falseClosures.${id} must list tactics`);
  }
  if (!Array.isArray(world.axioms) || !world.axioms.every(isText)) fail('axioms must list names');
  return deepFreeze(world);
}

/** Validate a theorem-keyed world collection. Accepts an array or an object. */
export function validateWorlds(input) {
  const list = Array.isArray(input) ? input : isRecord(input) ? Object.values(input) : fail('Worlds must be an array or object');
  const worlds = {};
  for (const world of list) {
    const valid = validateWorld(world);
    if (Object.hasOwn(worlds, valid.theorem)) fail(`Duplicate world for ${valid.theorem}`);
    worlds[valid.theorem] = valid;
  }
  return Object.freeze(worlds);
}

export function validateCostModel(input = DEFAULT_COST_MODEL) {
  const model = { ...DEFAULT_COST_MODEL, ...input };
  for (const key of Object.keys(DEFAULT_COST_MODEL)) if (!count(model[key])) fail(`Cost model ${key} must be a non-negative integer`);
  return Object.freeze(model);
}

// ---------------------------------------------------------------------------
// Source parsing. Only the exact shapes produced by engine.mjs renderTree,
// sourcePrefix and renderStandalone are understood. Anything else is an error.

const PROBE = /^fva_probe "([^"\n]+)"$/u;
const DONE = /^fva_done "([^"\n]+)"$/u;
const HAVE = /^have ([A-Za-z_][A-Za-z0-9_']*) : (.+) := by$/u;
const leading = text => text.length - text.replace(/^ +/u, '').length;
const parseError = message => new OfflineWorldError('unsupported_source', message);

function parseNode(items, indent) {
  if (!items.length) throw parseError('Empty proof block');
  const [first, ...rest] = items;
  if (leading(first.text) !== indent) throw parseError(`Unexpected indentation on line ${first.line}`);
  const content = first.text.slice(indent);
  const at = { line: first.line, column: indent };
  let match;
  if ((match = PROBE.exec(content))) {
    if (rest.length) throw parseError('A probe must end its block');
    return { kind: 'hole', id: match[1], ...at };
  }
  if ((match = HAVE.exec(content))) {
    const split = rest.findIndex(item => leading(item.text) <= indent);
    const inner = split < 0 ? rest : rest.slice(0, split);
    const after = split < 0 ? [] : rest.slice(split);
    return { kind: 'have', name: match[1], type: match[2], ...at, children: [parseNode(inner, indent + 2), parseNode(after, indent)] };
  }
  if (!content || content.startsWith(' ') || content === '·') throw parseError(`Malformed tactic on line ${first.line}`);
  if (!rest.length) return { kind: 'tactic', tactic: content, ...at, children: [] };
  if (leading(rest[0].text) === indent && (match = DONE.exec(rest[0].text.slice(indent)))) {
    if (rest.length !== 1) throw parseError('A trial marker must end its block');
    return { kind: 'trial', tactic: content, id: match[1], ...at };
  }
  const groups = [];
  for (const item of rest) {
    const depth = leading(item.text);
    if (depth === indent && item.text.slice(indent) === '·') { groups.push([]); continue; }
    if (depth < indent + 2 || !groups.length) throw parseError(`Unsupported tactic sequence on line ${item.line}`);
    groups.at(-1).push(item);
  }
  return { kind: 'tactic', tactic: content, ...at, children: groups.map(group => parseNode(group, indent + 2)) };
}

/** Split an engine-rendered source into header facts and a parsed proof tree. */
export function parseRenderedSource(source) {
  if (typeof source !== 'string') throw parseError('Source must be text');
  const lines = source.split('\n');
  const theoremIndex = lines.findIndex(line => line.startsWith('theorem '));
  if (theoremIndex < 0 || !lines[theoremIndex].endsWith(' := by')) throw parseError('No single-line theorem header');
  const name = /^theorem\s+([A-Za-z_][A-Za-z0-9_']*)/u.exec(lines[theoremIndex])?.[1];
  if (!name) throw parseError('Malformed theorem name');
  const header = lines.slice(0, theoremIndex);
  const imports = header.filter(line => line.startsWith('import ')).map(line => line.slice(7).trim());
  const opens = header.filter(line => line.startsWith('open ')).map(line => line.slice(5).trim());
  const heartbeats = Number(/^set_option maxHeartbeats (\d+)$/mu.exec(header.join('\n'))?.[1] ?? NaN);
  let end = lines.length;
  while (end > theoremIndex + 1 && lines[end - 1] === '') end--;
  let audit = null;
  if (end > theoremIndex + 1 && lines[end - 1].startsWith('#fva_audit ')) {
    audit = { name: lines[end - 1].slice('#fva_audit '.length).trim(), line: end };
    end--;
    while (end > theoremIndex + 1 && lines[end - 1] === '') end--;
  }
  const body = lines.slice(theoremIndex + 1, end).map((text, index) => ({ text, line: theoremIndex + 2 + index }));
  if (body.some(item => !item.text.startsWith('  ') || /\t/u.test(item.text))) throw parseError('Proof body escaped its declaration');
  return { name, imports, opens, heartbeats: Number.isSafeInteger(heartbeats) ? heartbeats : null, audit, tree: parseNode(body, 2) };
}

// ---------------------------------------------------------------------------
// Evaluation.

const codepoints = text => Array.from(text).length;
const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
/** Own-property lookup, so tactic names such as `constructor` never reach Object.prototype. */
const own = (table, key) => (table && Object.hasOwn(table, key) ? table[key] : undefined);

function goalJson(world, id) {
  const goal = world.goals[id];
  return structuredClone({ target: goal.target, targetHead: goal.targetHead, hypotheses: goal.hypotheses,
    ...(goal.mvarDeps ? { mvarDeps: goal.mvarDeps } : {}) });
}

function evaluate(world, tree, mode) {
  const messages = [];
  const at = (node, extra = {}) => ({ pos: { line: node.line, column: node.column }, ...extra });
  const error = (node, data) => messages.push({ severity: 'error', data, ...at(node) });
  const info = (node, data) => messages.push({ severity: 'information', data, ...at(node) });
  const outcomeFor = (id, tactic) => {
    const outcome = own(own(world.tactics, id), tactic);
    return outcome === undefined ? { error: DEFAULT_TACTIC_ERROR } : Array.isArray(outcome) ? { goals: outcome } : outcome;
  };
  const visit = (node, id) => {
    if (node.kind === 'hole' || node.kind === 'trial') {
      if (mode === 'final') return error(node, 'fixture: exploration marker in final source');
      if (node.kind === 'hole') {
        info(node, `FVA_STATE:${JSON.stringify({ version: 1, node_id: node.id, goals: [goalJson(world, id)] })}`);
        return error(node, `FVA_PROBE_STOP:${node.id}`);
      }
      const outcome = outcomeFor(id, node.tactic);
      if (outcome.error) return error(node, outcome.error);
      info(node, `FVA_STATE:${JSON.stringify({ version: 1, node_id: node.id, goals: outcome.goals.map(child => goalJson(world, child)) })}`);
      return error(node, `FVA_PROBE_STOP:${node.id}`);
    }
    if (node.kind === 'have') {
      const pair = own(own(world.haves, id), node.type);
      if (!pair) return error(node, 'fixture: sublemma is not available for this goal');
      visit(node.children[0], pair[0]);
      return visit(node.children[1], pair[1]);
    }
    const outcome = outcomeFor(id, node.tactic);
    if (outcome.error) return error(node, outcome.error);
    if (mode === 'final') {
      if (own(world.falseClosures, id)?.includes(node.tactic)) return error(node, 'unsolved goals');
      for (const warning of own(own(world.finalWarnings, id), node.tactic) ?? []) {
        const span = warning.span ?? node.tactic;
        const match = new RegExp(`(?<![A-Za-z0-9_.'])${escapeRegExp(span)}(?![A-Za-z0-9_'])`, 'u').exec(node.tactic);
        const start = match ? codepoints(node.tactic.slice(0, match.index)) : 0;
        const width = match ? codepoints(span) : codepoints(node.tactic);
        messages.push({ severity: 'warning', data: warning.message,
          pos: { line: node.line, column: node.column + start }, endPos: { line: node.line, column: node.column + start + width } });
      }
    }
    if (outcome.goals.length !== node.children.length)
      return error(node, outcome.goals.length > node.children.length ? 'unsolved goals' : 'no goals to be proved');
    node.children.forEach((child, index) => visit(child, outcome.goals[index]));
  };
  visit(tree, world.root);
  return messages;
}

/**
 * Simulate one compiler call. `mode` is 'exploration' (probe sources) or
 * 'final' (standalone sources with the audit command). Returns a
 * compileLean-shaped result produced through parseLeanOutput.
 */
export function simulateLean(worlds, source, mode, { fileName = 'offline.lean', elapsedMs = 0 } = {}) {
  let messages;
  let parsed = null;
  try {
    parsed = parseRenderedSource(source);
    const world = Object.hasOwn(worlds, parsed.name) ? worlds[parsed.name] : null;
    messages = world ? evaluate(world, parsed.tree, mode)
      : [{ severity: 'error', data: 'fixture: no world for this theorem', pos: { line: 1, column: 0 } }];
    if (mode === 'final') {
      const failed = messages.some(message => message.severity === 'error');
      if (!failed && world && source.includes(`#fva_bind ${parsed.name}\naxiom ${parsed.name}`)) {
        messages.push({ severity: 'information', data: `FVA_BOUND:${parsed.name}` });
      }
      if (parsed.audit && world) messages.push({ severity: 'information', pos: { line: parsed.audit.line, column: 0 },
        data: `FVA_AUDIT:${JSON.stringify({ version: 1, declaration: parsed.audit.name, kind: 'theorem', kernel_checked: true, passed: true,
          axioms: failed ? [...world.axioms, 'sorryAx'] : [...world.axioms] })}` });
    }
  } catch (error) {
    if (!(error instanceof OfflineWorldError)) throw error;
    messages = [{ severity: 'error', data: `fixture: ${error.message}`, pos: { line: 1, column: 0 } }];
  }
  const stdout = messages.map(message => JSON.stringify({ ...message, fileName })).join('\n') + (messages.length ? '\n' : '');
  const exitCode = messages.some(message => message.severity === 'error') ? 1 : 0;
  return { exitCode, signal: null, timedOut: false, launchError: null, stdout, stderr: '', truncated: false, elapsedMs,
    ...parseLeanOutput(stdout) };
}

/**
 * In-process final compiler with the compileLean signature
 * `(projectRoot, file, options)`, for checkLeanFinal and replayLeanBundle.
 * `calls` records every invocation so tests and reports can count them.
 */
export function createOfflineCompile(worlds) {
  const valid = validateWorlds(worlds);
  const calls = [];
  const compile = async (projectRoot, file) => {
    const source = await readFile(path.resolve(projectRoot, file), 'utf8');
    calls.push({ file: path.basename(file) });
    return simulateLean(valid, source, 'final', { fileName: path.basename(file) });
  };
  compile.calls = calls;
  return compile;
}

/**
 * Exploration session with the engine's `compile/suspend/close` contract.
 * The first request after creation, suspension or an import change is cold
 * and pays `coldImportMs`; later requests with the same imports are warm.
 * All costs are fixture parameters reported with `simulated: true`.
 */
export function createOfflineSession({ worlds, costModel = DEFAULT_COST_MODEL } = {}) {
  const valid = validateWorlds(worlds);
  const cost = validateCostModel(costModel);
  let loaded = null;
  let generation = 0;
  let requestId = 0;
  let closed = false;
  return {
    backend: OFFLINE_BACKEND,
    async compile(request) {
      if (closed) throw new OfflineWorldError('worker_closed', 'Offline session is closed');
      if (!isRecord(request) || typeof request.source !== 'string') throw new OfflineWorldError('exploration_protocol', 'Request source is required');
      let imports = [];
      // The engine always adds the bridge import; identity is the problem's imports.
      try { imports = parseRenderedSource(request.source).imports.filter(name => name !== 'FormalVerify.Bridge'); }
      catch { /* simulated below as an error */ }
      const identity = JSON.stringify(imports);
      const cold = loaded !== identity;
      if (cold) { generation++; loaded = identity; }
      const importMs = cold ? cost.coldImportMs : 0;
      const result = simulateLean(valid, request.source, 'exploration',
        { fileName: path.basename(request.sourceFile ?? 'probe.lean'), elapsedMs: importMs + cost.elaborationMs });
      return { ...result, backend: OFFLINE_BACKEND, backendMetadata: { requestId: ++requestId, generation, restarts: generation - 1,
        cacheHit: !cold, importMs, elaborationMs: cost.elaborationMs, residentBytes: imports.length * cost.residentBytesPerImport, simulated: true } };
    },
    async suspend() { loaded = null; },
    async close() { closed = true; loaded = null; },
  };
}

// ---------------------------------------------------------------------------
// Stand-in for `lake env lean` used by the unchanged engine's final checks.
// The engine spawns `<lake> env lean --json -j1 -M2048 <file>` in the project
// root. With `lake` set to the Node executable, Node runs the generated
// CommonJS file named `env` in that root, which loads this module.

const SYNTHETIC_PINS = Object.freeze({
  'lean-toolchain': 'leanprover/lean4:v4.24.0\n',
  'lakefile.toml': 'name = "fva-offline-experiment"\n',
  'lake-manifest.json': '{"packages":[]}\n',
  'FormalVerify/Bridge.lean': '-- synthetic offline experiment stand-in, not the real bridge\n',
});

/**
 * Prepare an empty experiment root: theorem worlds, a CommonJS package
 * marker, the `env` shim and synthetic pin files (so the bundle exporter and
 * replay can bind them). Returns the `lake` value to pass to solveTheorem.
 */
export async function installOfflineLake(root, worlds) {
  const valid = validateWorlds(worlds);
  await mkdir(path.join(root, 'FormalVerify'), { recursive: true });
  await writeFile(path.join(root, WORLD_FILE), `${JSON.stringify(valid)}\n`, { flag: 'wx' });
  await writeFile(path.join(root, 'package.json'), '{"private":true,"type":"commonjs"}\n', { flag: 'wx' });
  const url = new URL(import.meta.url).href;
  await writeFile(path.join(root, SHIM_FILE), [
    "'use strict';",
    '// Generated offline experiment stand-in for `lake env lean`. This is not Lean.',
    `import(${JSON.stringify(url)}).then(m => m.runOfflineLeanCli(process.cwd(), process.argv.slice(2)))`,
    '  .then(code => { process.exitCode = code; }, error => { process.stderr.write(String(error && error.message || error)); process.exitCode = 2; });',
    '',
  ].join('\n'), { flag: 'wx' });
  for (const [file, text] of Object.entries(SYNTHETIC_PINS)) await writeFile(path.join(root, file), text, { flag: 'wx' });
  return { lake: process.execPath };
}

/** Entry point for the generated shim. Accepts only the engine's exact argv. */
export async function runOfflineLeanCli(cwd, argv) {
  if (!Array.isArray(argv) || argv.length !== 5 || argv[0] !== 'lean' || argv[1] !== '--json' || argv[2] !== '-j1' || argv[3] !== '-M2048')
    throw new OfflineWorldError('unsupported_invocation', 'Offline stand-in accepts only `lean --json -j1 -M2048 <file>`');
  const worlds = validateWorlds(JSON.parse(await readFile(path.join(cwd, WORLD_FILE), 'utf8')));
  const source = await readFile(path.resolve(cwd, argv[4]), 'utf8');
  const result = simulateLean(worlds, source, 'final', { fileName: path.basename(argv[4]) });
  process.stdout.write(result.stdout);
  return result.exitCode;
}
