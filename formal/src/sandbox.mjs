import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { requirePackages } from './root.mjs';

// Lean runs code while it checks a file, so submitted proofs, statements and
// models run only inside an operating-system sandbox: no network and no writes
// outside one output directory. macOS also refuses to start other programs. On
// Linux a started program stays in the sandbox and ends with Lean. Without that
// boundary a proof could rewrite the checker that judges it. If no sandbox works here, Lean
// is not started. FVA_ALLOW_UNSANDBOXED=1 accepts the risk, and every result then
// records `isolation: "none"`.

export const UNSANDBOXED_VARIABLE = 'FVA_ALLOW_UNSANDBOXED';

/** Variables given to `lake env`. Everything else, including credentials, is dropped. */
export const COMPILER_ENV_ALLOWLIST = Object.freeze(['PATH', 'HOME', 'ELAN_HOME', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL', 'LC_CTYPE', 'SYSTEMROOT']);
/** Variables taken from `lake env` and given to Lean itself. */
const LEAN_ENV = ['LEAN_PATH', 'LEAN_SYSROOT', 'LANG', 'LC_ALL', 'LC_CTYPE'];

const SEATBELT = '/usr/bin/sandbox-exec';
// Lean has no use for these. Hiding them keeps their contents out of diagnostics.
const PRIVATE_PATHS = ['.ssh', '.aws', '.gnupg', '.kube', '.docker', '.netrc', '.npmrc', '.pypirc', '.git-credentials',
  '.config/gh', '.config/gcloud', '.claude.json', '.claude/.credentials.json', '.codex/auth.json'];

export class SandboxError extends Error {
  constructor(message) { super(message); this.name = 'SandboxError'; this.code = 'sandbox_unavailable'; }
}

export function allowlistedEnv(source = process.env) {
  const env = {};
  for (const key of COMPILER_ENV_ALLOWLIST) if (typeof source[key] === 'string') env[key] = source[key];
  return env;
}

function privatePaths(projectRoot) {
  const home = os.homedir();
  const paths = [...PRIVATE_PATHS.map(item => path.join(home, item)), path.join(projectRoot, '.fva', 'ledger.key')];
  return paths.filter(item => existsSync(item)).map(item => realpathSync(item));
}

function seatbelt(executable, args, { writable, hidden }) {
  const parameters = { LEAN: executable };
  writable.forEach((dir, index) => { parameters[`W${index}`] = dir; });
  hidden.forEach((item, index) => { parameters[`H${index}`] = item; });
  const profile = ['(version 1)', '(deny default)', '(allow file-read*)', '(allow sysctl-read)', '(allow signal (target self))',
    '(allow process-exec (literal (param "LEAN")))', '(allow file-write* (literal "/dev/null"))',
    ...writable.map((_, index) => `(allow file-write* (subpath (param "W${index}")))`),
    ...hidden.map((_, index) => `(deny file-read* (subpath (param "H${index}")))`)].join('\n');
  return { command: SEATBELT, args: [...Object.entries(parameters).flatMap(([key, value]) => ['-D', `${key}=${value}`]),
    '-p', profile, executable, ...args] };
}

function bubblewrap(executable, args, { writable, hidden, cwd }) {
  return { command: 'bwrap', args: ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc',
    ...hidden.flatMap(item => statSync(item).isDirectory() ? ['--tmpfs', item] : ['--ro-bind', '/dev/null', item]),
    ...writable.flatMap(dir => ['--bind', dir, dir]),
    '--unshare-all', '--die-with-parent', '--new-session', '--cap-drop', 'ALL', '--chdir', cwd, '--', executable, ...args] };
}

const WRAPPERS = { 'macos-seatbelt': seatbelt, bubblewrap };
const detected = new Map();

/** Which sandbox works here. Each candidate must really start a process before it is used. */
export function detectIsolation(platform = process.platform) {
  if (detected.has(platform)) return detected.get(platform);
  const name = platform === 'darwin' ? 'macos-seatbelt' : platform === 'linux' ? 'bubblewrap' : null;
  let found = null;
  if (name) {
    const probe = WRAPPERS[name]('/usr/bin/true', [], { writable: [], hidden: [], cwd: '/' });
    const result = spawnSync(probe.command, probe.args, { env: allowlistedEnv(), timeout: 10000, stdio: 'ignore' });
    if (result.status === 0) found = name;
  }
  detected.set(platform, found);
  return found;
}

/** The sandbox to use, "none" when the operator accepted that risk, or a refusal. */
export function requireIsolation({ detect = detectIsolation, env = process.env } = {}) {
  const found = detect();
  if (found) return found;
  if (env[UNSANDBOXED_VARIABLE] === '1') return 'none';
  throw new SandboxError('No sandbox works here, so Lean was not started. ' +
    (process.platform === 'linux' ? 'Install bubblewrap and allow unprivileged user namespaces. ' :
      process.platform === 'darwin' ? 'sandbox-exec did not start; FVA may already be running inside another sandbox. ' : '') +
    `Set ${UNSANDBOXED_VARIABLE}=1 only if you trust every proof and model that Lean will read.`);
}

const environments = new Map();

/** Ask Lake once for the pinned compiler and module path. Lake itself reads only trusted project files. */
export async function leanEnvironment(projectRoot, { lake = 'lake' } = {}) {
  const stamps = await Promise.all(['lean-toolchain', 'lakefile.toml', 'lake-manifest.json'].map(file =>
    stat(path.join(projectRoot, file)).then(s => `${s.mtimeMs}:${s.size}`, () => 'missing')));
  const env = allowlistedEnv();
  const key = JSON.stringify([projectRoot, lake, stamps, env]);
  if (!environments.has(key)) environments.set(key, (async () => {
    const { runProcess } = await import('./compiler.mjs');
    await requirePackages(projectRoot);
    const raw = await runProcess(lake, ['env'], { cwd: projectRoot, env, timeoutMs: 60000 });
    if (raw.exitCode !== 0 || raw.timedOut || raw.launchError || raw.truncated)
      throw new Error(raw.launchError ?? `lake env failed: ${raw.stderr.trim().slice(0, 2000) || (raw.timedOut ? 'timed out' : `exit ${raw.exitCode}`)}`);
    const values = Object.fromEntries(raw.stdout.split('\n').filter(line => line.includes('='))
      .map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
    if (!path.isAbsolute(values.LEAN_SYSROOT ?? '') || !values.LEAN_PATH) throw new Error('lake env did not name a Lean toolchain');
    const executable = realpathSync(path.join(values.LEAN_SYSROOT, 'bin', process.platform === 'win32' ? 'lean.exe' : 'lean'));
    return Object.freeze({ executable, env: Object.freeze(Object.fromEntries(LEAN_ENV.filter(name => values[name] ?? env[name])
      .map(name => [name, values[name] ?? env[name]]))) });
  })());
  try { return await environments.get(key); }
  catch (error) { environments.delete(key); throw error; }
}

/**
 * The argv and environment for one sandboxed Lean process. `writable` lists the
 * only directories it may write; each must exist and be private to this process.
 */
export async function leanCommand(projectRoot, args, { lake, writable = [], env = {}, isolation = requireIsolation() } = {}) {
  const lean = await leanEnvironment(projectRoot, { lake });
  const dirs = writable.map(dir => realpathSync(dir));
  const wrap = WRAPPERS[isolation];
  const launch = wrap ? wrap(lean.executable, args, { writable: dirs, hidden: privatePaths(projectRoot), cwd: projectRoot })
    : { command: lean.executable, args };
  return { ...launch, isolation, env: { PATH: '/usr/bin:/bin', ...(dirs.length ? { TMPDIR: dirs[0] } : {}), ...lean.env, ...env } };
}
