import { createHash, randomUUID } from 'node:crypto';
import { cp, lstat, mkdir, readdir, readFile, realpath, rename, rm, rmdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runProcess } from './compiler.mjs';
import { CODE_ROOT, cliCommand } from './root.mjs';
import { doctor as checkReadiness, PROJECT_ROOT } from './tools.mjs';

// Connect FVA to an agent: register the MCP server and install the skill.
// Without --apply this only prints the plan and a read-only preview.
//
// With --apply the change is a transaction. Each step records what it did, and
// any failure (including an interruption reported through onStep) undoes the
// completed steps in reverse order:
//   * The MCP registration is added only when the client reports none. An
//     existing registration is never modified, so rollback never touches it.
//     A registration this run added is removed again through the client CLI.
//   * The skill is copied to a staging folder, the previous copy is moved to a
//     backup folder outside the skills directory, and the staged copy is moved
//     into place. Rollback removes the new copy and moves the backup back.
//   * Folders created by this run are removed again if they are empty.
// Client output is bounded and redacted before it reaches the report.

export const SETUP_SCHEMA_VERSION = 2;
const SERVER_NAME = 'fva';
const SKILL_NAME = 'formal-verify-anything';
const CLIENT_TIMEOUT_MS = 60000;
const EXCERPT_LIMIT = 600;
const MAX_TREE_ENTRIES = 5000;

const CLIENTS = Object.freeze({
  claude: {
    label: 'Claude Code',
    command: 'claude',
    scope: 'user',
    register: server => ['claude', 'mcp', 'add', '--scope', 'user', SERVER_NAME, '--', ...server],
    probe: ['claude', 'mcp', 'get', SERVER_NAME],
    unregister: ['claude', 'mcp', 'remove', '--scope', 'user', SERVER_NAME],
    configLocation: '~/.claude.json (user scope, written only by the claude CLI)',
    skillDir: path.join('skills', SKILL_NAME),
    workspaceDir: 'fva-setup',
  },
  codex: {
    label: 'Codex',
    command: 'codex',
    scope: 'user',
    register: server => ['codex', 'mcp', 'add', SERVER_NAME, '--', ...server],
    probe: ['codex', 'mcp', 'get', SERVER_NAME],
    unregister: ['codex', 'mcp', 'remove', SERVER_NAME],
    configLocation: '$CODEX_HOME/config.toml, default ~/.codex/config.toml (written only by the codex CLI)',
    skillDir: null,
    workspaceDir: null,
  },
});

// Messages the clients print when no server of that name exists. Anything else
// from a failed probe is treated as unknown and setup stops before changing anything.
const NOT_REGISTERED = /no mcp server|not found|does not exist|no server named/iu;
const ALREADY_EXISTS = /already exists/iu;

export class SetupError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SetupError';
    this.code = code;
  }
}

const SECRET_RULES = [
  [/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{6,}/giu, '$1 [REDACTED]'],
  [/\b([A-Za-z0-9_.-]*(?:token|secret|passw(?:or)?d|api[_-]?key|apikey|auth|credential|private[_-]?key)[A-Za-z0-9_.-]*)(["']?\s*[:=]\s*)("[^"\n]*"|'[^'\n]*'|[^\s,;}]+)/giu, '$1$2[REDACTED]'],
  [/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{10,}/gu, '[REDACTED]'],
  [/\bgh[pousr]_[A-Za-z0-9]{10,}/gu, '[REDACTED]'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/gu, '[REDACTED]'],
  [/\bAKIA[0-9A-Z]{16}\b/gu, '[REDACTED]'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gu, '[REDACTED]'],
];

// Remove values that look like credentials from client output before reporting it.
export function redactSecrets(text) {
  let out = String(text ?? '');
  for (const [pattern, replacement] of SECRET_RULES) out = out.replace(pattern, replacement);
  return out;
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/gu;
const excerpt = text => redactSecrets(text).replace(CONTROL, '').trim().slice(0, EXCERPT_LIMIT);

const genericProfile = server => ({
  transport: 'stdio',
  command: server[0],
  args: server.slice(1),
  mcpServers: { [SERVER_NAME]: { command: server[0], args: server.slice(1) } },
  validatedClients: [],
  note: 'Generic stdio profile. No additional client has been validated yet. See formal/docs/setup.md.',
});

export function setupPlan({ agent = 'claude', root = CODE_ROOT, home = os.homedir(), env = process.env } = {}) {
  // Claude Code reads its skills from CLAUDE_CONFIG_DIR when it is set. A test home is always used as given.
  const configDir = home === os.homedir() && env.CLAUDE_CONFIG_DIR ? path.resolve(env.CLAUDE_CONFIG_DIR) : path.join(home, '.claude');
  const server = ['node', path.join(root, 'formal/src/mcp-server.mjs')];
  const skillSource = path.join(root, 'skills', SKILL_NAME);
  const client = Object.hasOwn(CLIENTS, agent) ? CLIENTS[agent] : null;
  if (client) {
    const skill = client.skillDir
      ? { from: skillSource, to: path.join(configDir, client.skillDir),
        workspace: path.join(configDir, client.workspaceDir),
        backupRoot: path.join(configDir, client.workspaceDir, 'backups') }
      : { from: skillSource, to: null, note: `Point Codex at ${path.join(skillSource, 'SKILL.md')}, for example from AGENTS.md.` };
    return {
      agent, client: client.label, server,
      register: client.register(server),
      probe: [...client.probe],
      unregister: [...client.unregister],
      config: { location: client.configLocation, writtenBy: client.command, scope: client.scope },
      skill,
      rollback: [
        `An existing ${SERVER_NAME} registration is left unchanged and never removed.`,
        `A registration added by this run is removed with: ${client.unregister.join(' ')}`,
        ...(skill.to ? [
          `A previous skill copy is moved to ${skill.backupRoot}/<time>/${SKILL_NAME} and moved back on failure.`,
          'Folders created by this run are removed on failure if they are empty.',
        ] : []),
      ],
    };
  }
  if (agent === 'other') return { agent, server, register: null, profile: genericProfile(server),
    skill: { from: skillSource, to: null, note: 'Register the server command above as a local stdio MCP server, and give the agent the SKILL.md file.' } };
  throw new Error('--agent must be claude, codex, or other');
}

async function lstatOrNull(file) {
  try { return await lstat(file); }
  catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null; throw error; }
}

const isInside = (child, parent) => {
  const rel = path.relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
};

// Resolve symbolic links in the longest existing prefix of a path that may not exist yet.
async function resolveExisting(target) {
  const rest = [];
  let current = target;
  for (;;) {
    try { return path.join(await realpath(current), ...rest); }
    catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      const parent = path.dirname(current);
      if (parent === current) return target;
      rest.unshift(path.basename(current));
      current = parent;
    }
  }
}

// Content digest of a folder tree. Strict mode refuses links and special files.
async function treeDigest(dir, { strict = false } = {}) {
  const hash = createHash('sha256');
  let count = 0;
  const walk = async (current, rel) => {
    const entries = await readdir(current, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (++count > MAX_TREE_ENTRIES) throw new SetupError('SKILL_TREE_TOO_LARGE', `${dir} holds more than ${MAX_TREE_ENTRIES} entries.`);
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      const full = path.join(current, entry.name);
      if (entry.isSymbolicLink()) {
        if (strict) throw new SetupError('SKILL_SOURCE_SYMLINK', `The skill source contains a symbolic link: ${relPath}`);
        hash.update(`L\0${relPath}\0`);
      } else if (entry.isDirectory()) {
        hash.update(`D\0${relPath}\0`);
        await walk(full, relPath);
      } else if (entry.isFile()) {
        hash.update(`F\0${relPath}\0${createHash('sha256').update(await readFile(full)).digest('hex')}\0`);
      } else {
        if (strict) throw new SetupError('SKILL_SOURCE_SPECIAL_FILE', `The skill source contains a special file: ${relPath}`);
        hash.update(`O\0${relPath}\0`);
      }
    }
  };
  await walk(dir, '');
  return hash.digest('hex');
}

// Read-only inspection of the skill source and destination. Decides the action.
async function inspectSkill(skill) {
  const source = await lstatOrNull(skill.from);
  if (!source) throw new SetupError('SKILL_SOURCE_MISSING', `The skill source ${skill.from} does not exist.`);
  if (source.isSymbolicLink()) throw new SetupError('SKILL_SOURCE_SYMLINK', `The skill source ${skill.from} is a symbolic link.`);
  if (!source.isDirectory()) throw new SetupError('SKILL_SOURCE_INVALID', `The skill source ${skill.from} is not a folder.`);
  if (!(await lstatOrNull(path.join(skill.from, 'SKILL.md')))?.isFile()) {
    throw new SetupError('SKILL_SOURCE_INVALID', `The skill source ${skill.from} has no SKILL.md file.`);
  }
  const sourceDigest = await treeDigest(skill.from, { strict: true });
  const realSource = await realpath(skill.from);
  const destination = path.join(await resolveExisting(path.dirname(skill.to)), path.basename(skill.to));
  const workspace = await resolveExisting(skill.workspace);
  for (const target of [destination, workspace]) {
    if (isInside(target, realSource) || isInside(realSource, target)) {
      throw new SetupError('SKILL_PATH_OVERLAP', `The skill source ${skill.from} overlaps the setup destination ${target}.`);
    }
  }
  const dest = await lstatOrNull(skill.to);
  if (!dest) return { state: 'absent', action: 'install', sourceDigest };
  if (dest.isSymbolicLink()) {
    let target = null;
    try { target = await realpath(skill.to); } catch { target = null; }
    if (target === realSource) return { state: 'symlink-to-source', action: 'unchanged', sourceDigest };
    throw new SetupError('SKILL_DESTINATION_SYMLINK', `${skill.to} is a symbolic link to ${target ?? 'a missing target'}. `
      + 'Setup does not replace links. Remove or retarget it yourself, then run setup again.');
  }
  if (!dest.isDirectory()) {
    throw new SetupError('SKILL_DESTINATION_NOT_DIRECTORY', `${skill.to} exists and is not a folder. Move it aside, then run setup again.`);
  }
  if (await treeDigest(skill.to) === sourceDigest) return { state: 'directory', action: 'unchanged', sourceDigest };
  return { state: 'directory', action: 'replace', sourceDigest };
}

const describeRun = result => {
  if (result.launchError) return excerpt(result.launchError);
  if (result.timedOut) return 'timed out';
  if (result.exitCode === null || result.exitCode === undefined) return `stopped by ${result.signal ?? 'a signal'}`;
  return excerpt(`${result.stderr ?? ''}\n${result.stdout ?? ''}`) || `exit ${result.exitCode}`;
};
const succeeded = result => !result.launchError && !result.timedOut && result.exitCode === 0;

async function runClient(run, argv, cwd) {
  return run(argv[0], argv.slice(1), { cwd, timeoutMs: CLIENT_TIMEOUT_MS });
}

// Ask the client whether an fva server is registered. Output of a successful
// probe is never reported, because it can contain environment values.
async function probeRegistration(plan, run, cwd) {
  const result = await runClient(run, plan.probe, cwd);
  if (succeeded(result)) return { state: 'present' };
  if (!result.launchError && !result.timedOut && Number.isInteger(result.exitCode)
    && NOT_REGISTERED.test(`${result.stdout ?? ''}\n${result.stderr ?? ''}`)) return { state: 'absent' };
  return { state: 'unknown', detail: describeRun(result) };
}

async function previewChanges(plan) {
  const preview = {
    registration: { action: 'add only if absent', ifPresent: 'leave unchanged', probe: plan.probe,
      command: plan.register, configLocation: plan.config.location },
    skill: null,
  };
  if (!plan.skill.to) { preview.skill = { action: 'manual', note: plan.skill.note }; return preview; }
  try {
    const inspected = await inspectSkill(plan.skill);
    preview.skill = { destination: plan.skill.to, state: inspected.state, action: inspected.action,
      backupRoot: inspected.action === 'replace' ? plan.skill.backupRoot : null };
  } catch (error) {
    preview.skill = { destination: plan.skill.to, action: 'refuse',
      code: error.code ?? 'SKILL_INSPECT_FAILED', message: excerpt(error.message) };
  }
  return preview;
}

// mkdir -p that remembers which folders it created, so rollback can remove them.
async function ensureDir(tx, dir) {
  const first = await mkdir(dir, { recursive: true });
  if (!first) return;
  const chain = [];
  for (let current = dir; ; current = path.dirname(current)) {
    chain.unshift(current);
    if (current === first || path.dirname(current) === current) break;
  }
  tx.createdDirs.push(...chain);
}

async function rollback(plan, tx, run, cwd) {
  const actions = [];
  const attempt = async (action, recovery, fn) => {
    try { actions.push({ action, ok: true, ...(await fn() ?? {}) }); }
    catch (error) { actions.push({ action, ok: false, error: excerpt(error?.message ?? String(error)), recovery }); }
  };
  const skill = plan.skill;
  if (tx.installed) {
    await attempt('remove installed skill', `Inspect ${skill.to}.${tx.backup ? ` The previous copy is kept at ${tx.backup}.` : ''}`, async () => {
      const current = await lstatOrNull(skill.to);
      if (current && (current.isSymbolicLink() || !current.isDirectory())) throw new Error(`${skill.to} changed during setup and was left in place`);
      if (current) await rm(skill.to, { recursive: true, force: false });
      tx.installed = false;
      return { path: skill.to };
    });
  }
  if (tx.backup) {
    await attempt('restore skill backup', `Move ${tx.backup} back to ${skill.to}.`, async () => {
      if (tx.installed) throw new Error(`the new copy could not be removed, so the backup was kept at ${tx.backup}`);
      if (await lstatOrNull(skill.to)) throw new Error(`${skill.to} is occupied, so the backup was kept at ${tx.backup}`);
      await rename(tx.backup, skill.to);
      const from = tx.backup;
      tx.backup = null;
      return { from, path: skill.to };
    });
  }
  if (tx.backupHolder && !tx.backup) {
    await attempt('remove empty backup folder', `Delete the empty folder ${tx.backupHolder}.`, async () => {
      await rmdir(tx.backupHolder);
      return { path: tx.backupHolder };
    });
  }
  if (tx.stagingWrapper) {
    await attempt('remove staging copy', `Delete ${tx.stagingWrapper}.`, async () => {
      await rm(tx.stagingWrapper, { recursive: true, force: true });
      return { path: tx.stagingWrapper };
    });
  }
  for (const dir of [...tx.createdDirs].reverse()) {
    await attempt('remove created folder', `Delete ${dir} if it is empty.`, async () => {
      try { await rmdir(dir); return { path: dir }; }
      catch (error) {
        if (error.code === 'ENOENT') return { path: dir, note: 'already gone' };
        if (error.code === 'ENOTEMPTY' || error.code === 'EEXIST') return { path: dir, note: 'kept because it is not empty' };
        throw error;
      }
    });
  }
  if (tx.registrationAttempted && !tx.preexisting) {
    await attempt('remove MCP registration', `Run: ${plan.unregister.join(' ')}`, async () => {
      const before = await probeRegistration(plan, run, cwd);
      if (before.state === 'absent') return { changed: false };
      if (before.state === 'unknown') throw new Error(`could not confirm the registration state (${before.detail})`);
      const result = await runClient(run, plan.unregister, cwd);
      if (!succeeded(result)) throw new Error(`${plan.unregister.join(' ')} failed: ${describeRun(result)}`);
      const after = await probeRegistration(plan, run, cwd);
      if (after.state !== 'absent') throw new Error('the fva registration is still present after removal');
      return { changed: true };
    });
  }
  return actions;
}

async function cleanupAfterSuccess(plan, tx) {
  if (tx.stagingWrapper) await rmdir(tx.stagingWrapper).catch(() => {});
  if (!plan.skill.workspace) return;
  for (const dir of [...tx.createdDirs].reverse()) {
    if (isInside(dir, plan.skill.workspace)) await rmdir(dir).catch(() => {});
  }
}

async function applyTransaction({ plan, report, run, cwd, onStep, now }) {
  const tx = { preexisting: false, registrationAttempted: false, registered: false, skill: null, createdDirs: [],
    stagingWrapper: null, staging: null, backupHolder: null, backup: null, installed: false };
  let currentStep = null;
  let inCallback = false;
  const step = async (name, action) => {
    currentStep = name;
    inCallback = false;
    const record = { step: name, ok: false };
    report.steps.push(record);
    Object.assign(record, (await action()) ?? {}, { step: name, ok: true });
    inCallback = true;
    if (onStep) await onStep({ agent: plan.agent, step: name });
    inCallback = false;
  };
  const skill = plan.skill;
  try {
    await step('preflight', async () => {
      if (skill.to) tx.skill = await inspectSkill(skill);
      const probe = await probeRegistration(plan, run, cwd);
      if (probe.state === 'unknown') {
        throw new SetupError('REGISTRATION_PROBE_FAILED', `Could not tell whether ${plan.client} already has an ${SERVER_NAME} server `
          + `(${probe.detail}). Nothing was changed. Check with: ${plan.probe.join(' ')}`);
      }
      tx.preexisting = probe.state === 'present';
      return { registration: probe.state, skill: tx.skill ? tx.skill.action : 'not managed' };
    });

    await step('register MCP server', async () => {
      if (tx.preexisting) return { changed: false, preexisting: true,
        note: `An ${SERVER_NAME} server is already registered and was left unchanged. If it points to another checkout, remove it with: ${plan.unregister.join(' ')}` };
      tx.registrationAttempted = true;
      const result = await runClient(run, plan.register, cwd);
      if (succeeded(result)) {
        tx.registered = true;
        return { changed: true, preexisting: false, observed: excerpt(`${result.stdout ?? ''}\n${result.stderr ?? ''}`) };
      }
      if (!result.launchError && !result.timedOut && ALREADY_EXISTS.test(`${result.stdout ?? ''}\n${result.stderr ?? ''}`)) {
        tx.registrationAttempted = false;
        tx.preexisting = true;
        return { changed: false, preexisting: true, note: `Another process registered ${SERVER_NAME} during setup. It was left unchanged.` };
      }
      throw new SetupError('REGISTER_FAILED', `${plan.register.slice(0, 3).join(' ')} failed: ${describeRun(result)}`);
    });

    if (tx.skill && (tx.skill.action === 'install' || tx.skill.action === 'replace')) {
      await step('stage skill', async () => {
        await ensureDir(tx, skill.workspace);
        const wrapper = path.join(skill.workspace, `staging-${randomUUID()}`);
        await mkdir(wrapper);
        tx.stagingWrapper = wrapper;
        tx.staging = path.join(wrapper, SKILL_NAME);
        await cp(skill.from, tx.staging, { recursive: true, errorOnExist: true, force: false });
        if (await treeDigest(tx.staging, { strict: true }) !== tx.skill.sourceDigest) {
          throw new SetupError('SKILL_STAGE_MISMATCH', 'The staged skill copy does not match its source. The source may have changed during setup.');
        }
        await ensureDir(tx, path.dirname(skill.to));
        return { path: tx.staging };
      });

      if (tx.skill.action === 'replace') {
        await step('back up existing skill', async () => {
          const current = await lstatOrNull(skill.to);
          if (!current || current.isSymbolicLink() || !current.isDirectory()) {
            throw new SetupError('SKILL_DESTINATION_CHANGED', `${skill.to} changed during setup. Nothing was replaced.`);
          }
          const stamp = `${now().toISOString().replaceAll(':', '-')}-${randomUUID().slice(0, 8)}`;
          await ensureDir(tx, skill.backupRoot);
          const holder = path.join(skill.backupRoot, stamp);
          await mkdir(holder);
          tx.backupHolder = holder;
          const backup = path.join(holder, SKILL_NAME);
          await rename(skill.to, backup);
          tx.backup = backup;
          return { path: backup, from: skill.to };
        });
      }

      await step('install skill', async () => {
        if (await lstatOrNull(skill.to)) throw new SetupError('SKILL_DESTINATION_CHANGED', `${skill.to} appeared during setup. Nothing was replaced.`);
        await rename(tx.staging, skill.to);
        tx.installed = true;
        tx.staging = null;
        return { changed: true, path: skill.to, backup: tx.backup };
      });
    } else if (tx.skill) {
      await step('install skill', async () => ({ changed: false, path: skill.to, backup: null,
        note: tx.skill.state === 'symlink-to-source' ? 'The destination already links to this checkout.' : 'The installed copy already matches.' }));
    }

    await step('verify', async () => {
      if (tx.installed && await treeDigest(skill.to, { strict: true }) !== tx.skill.sourceDigest) {
        throw new SetupError('VERIFY_SKILL_MISMATCH', `${skill.to} does not match the skill source after installation.`);
      }
      const probe = await probeRegistration(plan, run, cwd);
      if (probe.state !== 'present') {
        throw new SetupError('VERIFY_REGISTRATION_MISSING', `${plan.client} does not report an ${SERVER_NAME} server after registration (${probe.detail ?? probe.state}).`);
      }
      return { registration: 'present', skill: tx.skill ? 'matches source' : 'not managed' };
    });
  } catch (error) {
    const code = error instanceof SetupError ? error.code : inCallback ? 'INTERRUPTED' : 'STEP_FAILED';
    const message = excerpt(error?.message ?? String(error));
    const record = report.steps.at(-1);
    if (record && !record.ok) record.error = { code, message };
    const actions = await rollback(plan, tx, run, cwd);
    const complete = actions.every(action => action.ok);
    report.status = 'FAILED';
    report.error = { code, step: currentStep, message };
    report.rollback = { attempted: actions.length > 0, complete, actions };
    if (!complete) report.manualRecovery = actions.filter(action => !action.ok).map(action => action.recovery);
    report.next = complete
      ? 'Setup failed and every change it made was undone. Fix the error, then run setup again.'
      : 'Setup failed and could not undo every change. Follow manualRecovery, then run setup again.';
    return report;
  }

  await cleanupAfterSuccess(plan, tx);
  report.status = 'APPLIED';
  report.changes = {
    registration: tx.registered ? 'added' : 'unchanged',
    skill: !tx.skill ? 'not managed' : tx.skill.action === 'unchanged' ? 'unchanged' : tx.backup ? 'replaced' : 'installed',
    backup: tx.backup,
  };
  const ready = report.readiness?.status !== 'NOT_READY';
  report.next = `${ready ? '' : `Lean is not ready yet. First run: ${cliCommand('prepare')}. Then: `}${
    plan.skill.to ? '' : `${plan.skill.note} `}Restart your agent, then ask it to verify a component with Formal Verify Anything.${
    tx.backup ? ` The previous skill copy is kept at ${tx.backup}. Delete it when you no longer need it.` : ''}`;
  return report;
}

// Public entry point used by `cli.mjs setup`. The optional parameters exist so
// tests can run the transaction against fixture folders and fixture clients.
export async function setup({ agent, apply = false, root = CODE_ROOT, home = os.homedir(), runner = runProcess,
  doctor: readinessCheck = checkReadiness, onStep = null, now = () => new Date() } = {}) {
  if (!path.isAbsolute(root) || !path.isAbsolute(home)) throw new Error('setup needs absolute root and home paths');
  const plan = setupPlan({ agent, root, home });
  const readiness = await readinessCheck({ root: root === CODE_ROOT ? PROJECT_ROOT : root });
  const report = { schemaVersion: SETUP_SCHEMA_VERSION, status: 'PLANNED', dryRun: !apply, plan, readiness, steps: [] };
  if (!plan.register) {
    report.manual = true;
    report.next = `${plan.skill.note} Setup does not edit configuration for other clients.`;
    return report;
  }
  if (!apply) {
    report.preview = await previewChanges(plan);
    report.next = 'Nothing was changed. Review the plan and preview, then run again with --apply. Build Lean first if readiness is NOT_READY.';
    return report;
  }
  return applyTransaction({ plan, report, run: runner, cwd: home, onStep, now });
}
