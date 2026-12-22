import { access, mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Two folders matter. CODE_ROOT holds this program. The FVA root holds everything
// that Lean builds and everything a user makes: models, receipts and the evidence
// ledger. They are the same folder in a checkout. An installed plugin lives in a
// folder that is replaced at each update, so its root is a workspace in the home
// directory. Otherwise an update would drop the ledger and the Mathlib build.

export const CODE_ROOT = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));
// Claude Code: ~/.claude/plugins/cache. Antigravity: ~/.gemini/config/plugins, or .agents/plugins in a project.
const PLUGIN_CACHE = /[\\/](?:plugins[\\/]cache|\.gemini[\\/]config[\\/]plugins|\.agents[\\/]plugins)[\\/]/u;
const MARKER = '.fva-workspace.json';
const PINS = ['lean-toolchain', 'lakefile.toml', 'lake-manifest.json', 'FormalVerify.lean'];

export const workspaceFor = home => path.join(home, '.formal-verify-anything', 'workspace');

/** FVA_ROOT wins. A plugin install uses the home workspace. A checkout uses itself. */
export function resolveRoot({ env = process.env, codeRoot = CODE_ROOT, home = os.homedir() } = {}) {
  if (env.FVA_ROOT) return path.resolve(env.FVA_ROOT);
  return PLUGIN_CACHE.test(codeRoot + path.sep) ? workspaceFor(home) : codeRoot;
}

export const PROJECT_ROOT = resolveRoot();

async function leanSources(codeRoot) {
  const files = [...PINS];
  const walk = async relative => {
    for (const entry of await readdir(path.join(codeRoot, relative), { withFileTypes: true })) {
      const child = path.join(relative, entry.name);
      if (entry.isDirectory()) { if (child !== path.join('FormalVerify', 'Models')) await walk(child); }
      else if (entry.isFile() && entry.name.endsWith('.lean')) files.push(child);
    }
  };
  await walk('FormalVerify');
  return files;
}

/**
 * Copy the Lean project files into a workspace and keep them current. Models,
 * receipts, the ledger and build output are never touched. A folder that FVA did
 * not create, such as another checkout, is left alone.
 */
export async function syncWorkspace(root = PROJECT_ROOT, { codeRoot = CODE_ROOT } = {}) {
  if (path.resolve(root) === path.resolve(codeRoot)) return { managed: false, updated: [] };
  const entries = await readdir(root).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  if (entries.length && !entries.includes(MARKER)) {
    if (entries.includes('lakefile.toml')) return { managed: false, updated: [] };
    throw new Error(`FVA_ROOT is ${root}, which is neither an FVA checkout nor an FVA workspace. Use an empty folder.`);
  }
  await mkdir(root, { recursive: true });
  if (!entries.length) await writeFile(path.join(root, MARKER), JSON.stringify({ version: 1, note: 'Created by Formal Verify Anything. Holds Lean builds, models, receipts and the evidence ledger.' }) + '\n');
  const updated = [];
  for (const file of await leanSources(codeRoot)) {
    const bytes = await readFile(path.join(codeRoot, file));
    const target = path.join(root, file);
    if (bytes.equals(await readFile(target).catch(() => Buffer.alloc(0)))) continue;
    await mkdir(path.dirname(target), { recursive: true });
    const temporary = `${target}.${process.pid}.tmp`;
    await writeFile(temporary, bytes);
    await rename(temporary, target);
    updated.push(file);
  }
  return { managed: true, updated };
}

/**
 * The dependencies in the lock file that are not on disk. Lake downloads a missing
 * one from any command, even `lake env` or `lake build --no-build`, so every Lake
 * call must come after this check. Only `prepare` may download.
 */
export async function missingPackages(root) {
  let manifest;
  try { manifest = JSON.parse(await readFile(path.join(root, 'lake-manifest.json'), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const missing = [];
  for (const item of manifest.packages ?? []) {
    const directory = item.type === 'path' ? path.resolve(root, item.dir ?? '.') : path.join(root, manifest.packagesDir ?? '.lake/packages', item.name);
    if (!await access(directory).then(() => true, () => false)) missing.push(item.name);
  }
  return missing;
}

const quoted = text => process.platform === 'win32' ? `"${text}"` : /^[\w@%+=:,./-]+$/u.test(text) ? text : `'${text.replace(/'/gu, `'\\''`)}'`;

/** A command that a user or agent can paste, whatever the folder names contain. */
export function cliCommand(...args) {
  const override = process.env.FVA_ROOT && process.platform !== 'win32' ? `FVA_ROOT=${quoted(PROJECT_ROOT)} ` : '';
  return `${override}node ${quoted(path.join(CODE_ROOT, 'formal', 'src', 'cli.mjs'))} ${args.map(quoted).join(' ')}`.trim();
}

export class NotPreparedError extends Error {
  constructor(missing) {
    super(`Lean is not set up yet: ${missing.length === 1 ? 'a dependency is' : 'dependencies are'} missing (${missing.join(', ')}). ` +
      `Run this once. It downloads about 6 GB: ${cliCommand('prepare')}`);
    this.name = 'NotPreparedError'; this.code = 'not_prepared';
  }
}

export async function requirePackages(root) {
  const missing = await missingPackages(root);
  if (missing.length) throw new NotPreparedError(missing);
}
