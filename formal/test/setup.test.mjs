import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { redactSecrets, setup, setupPlan } from '../src/setup.mjs';

// Every test runs against a temporary checkout, a temporary home folder and a
// fixture client adapter that stores registrations in a JSON file inside that
// home. No real client is launched and no real configuration is read or written.

const FIXTURE_SECRET = 'sk-fixture-0000000000000000';
const FIXTURE_BEARER = 'fixture'.repeat(3);
const READY = async () => ({ status: 'READY', checks: [] });
const SKILL = 'formal-verify-anything';

function fixtureClient({ agent, configFile, faults = {} }) {
  const calls = [];
  const result = (exitCode, stdout = '', stderr = '') => ({ exitCode, signal: null, timedOut: false, launchError: null, stdout, stderr });
  const load = async () => JSON.parse(await readFile(configFile, 'utf8'));
  const save = data => writeFile(configFile, `${JSON.stringify(data, null, 2)}\n`);
  const runner = async (command, args, options = {}) => {
    calls.push({ command, args: [...args], cwd: options.cwd });
    if (command !== agent || args[0] !== 'mcp') return result(2, '', 'fixture: unexpected command');
    const verb = args[1];
    const fault = typeof faults[verb] === 'function' ? faults[verb]() : faults[verb];
    if (fault === 'launch') return { ...result(null), launchError: `spawn ${command} ENOENT` };
    if (fault === 'garbled') return result(1, '', 'fixture: something unexpected happened');
    const data = await load();
    if (verb === 'get') {
      const entry = data.mcpServers[args[2]];
      if (!entry) return result(1, '', `No MCP server found with name: ${args[2]}`);
      const env = Object.entries(entry.env ?? {}).map(([key, value]) => `    ${key}=${value}`).join('\n');
      return result(0, `${args[2]}:\n  Command: ${entry.command}\n  Args: ${entry.args.join(' ')}\n  Environment:\n${env}\n`);
    }
    if (verb === 'add') {
      const dash = args.indexOf('--');
      const name = args[dash - 1];
      const [serverCommand, ...serverArgs] = args.slice(dash + 1);
      if (fault === 'exit') return result(1, '', `Error: could not write config. ANTHROPIC_API_KEY=${FIXTURE_SECRET}`);
      if (data.mcpServers[name]) return result(1, '', `MCP server ${name} already exists in user config`);
      data.mcpServers[name] = { command: serverCommand, args: serverArgs };
      await save(data);
      if (fault === 'timeout-after-write') return { ...result(null), timedOut: true, signal: 'SIGTERM' };
      return result(0, `Added stdio MCP server ${name}`);
    }
    if (verb === 'remove') {
      if (fault === 'exit') return result(1, '', 'Error: config is locked');
      delete data.mcpServers[args.at(-1)];
      await save(data);
      return result(0, `Removed MCP server ${args.at(-1)}`);
    }
    return result(2, '', 'fixture: unknown verb');
  };
  return { runner, calls, verbs: () => calls.map(call => call.args[1]) };
}

async function fixture(t, { agent = 'claude', existingSkill = null, registered = false, claudeDir = true, faults = {} } = {}) {
  const base = await mkdtemp(path.join(os.tmpdir(), 'fva-setup-test-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = path.join(base, 'checkout');
  const home = path.join(base, 'home');
  const source = path.join(root, 'skills', SKILL);
  await mkdir(path.join(source, 'nested'), { recursive: true });
  await writeFile(path.join(source, 'SKILL.md'), '# Fixture skill\nVersion B.\n');
  await writeFile(path.join(source, 'nested', 'notes.md'), 'fixture notes\n');
  await mkdir(home);
  if (agent === 'claude' && claudeDir) {
    await mkdir(path.join(home, '.claude'));
    await writeFile(path.join(home, '.claude', 'settings.json'), '{"fixture":true}\n');
  }
  const configFile = agent === 'claude' ? path.join(home, '.claude.json') : path.join(home, '.codex', 'fixture-config.json');
  await mkdir(path.dirname(configFile), { recursive: true });
  const config = { mcpServers: { 'other-tool': { command: 'other', args: ['--stdio'] } } };
  if (registered) config.mcpServers.fva = { command: 'node', args: ['/elsewhere/mcp-server.mjs'], env: { FVA_FIXTURE_TOKEN: FIXTURE_SECRET } };
  await writeFile(configFile, `${JSON.stringify(config, null, 2)}\n`);
  const destination = path.join(home, '.claude', 'skills', SKILL);
  if (existingSkill) {
    await mkdir(destination, { recursive: true });
    await writeFile(path.join(destination, 'SKILL.md'), existingSkill);
    await writeFile(path.join(destination, 'local-edit.md'), 'kept by the user\n');
  }
  const client = fixtureClient({ agent, configFile, faults });
  const run = (options = {}) => setup({ agent, root, home, runner: client.runner, doctor: READY, ...options });
  const config$ = async () => JSON.parse(await readFile(configFile, 'utf8'));
  return { base, root, home, source, destination, configFile, client, run, config: config$, agent };
}

async function snapshot(dir) {
  const out = {};
  const walk = async (current, rel) => {
    const entries = (await readdir(current, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const entry of entries) {
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      const full = path.join(current, entry.name);
      if (entry.isSymbolicLink()) out[relPath] = `link:${await readlink(full)}`;
      else if (entry.isDirectory()) { out[relPath] = 'dir'; await walk(full, relPath); }
      else out[relPath] = `file:${(await readFile(full)).toString('base64')}`;
    }
  };
  await walk(dir, '');
  return out;
}

async function successfulSteps(t, options) {
  const names = [];
  const fx = await fixture(t, options);
  const report = await fx.run({ apply: true, onStep: ({ step }) => { names.push(step); } });
  assert.equal(report.status, 'APPLIED', JSON.stringify(report.error));
  return names;
}

test('setupPlan keeps the public plan shape and the manual MCP plan', () => {
  const root = path.join(path.sep, 'fixture', 'checkout');
  const home = path.join(path.sep, 'fixture', 'home');
  const server = ['node', path.join(root, 'formal/src/mcp-server.mjs')];
  const claude = setupPlan({ agent: 'claude', root, home });
  assert.deepEqual(claude.server, server);
  assert.deepEqual(claude.register, ['claude', 'mcp', 'add', '--scope', 'user', 'fva', '--', ...server]);
  assert.equal(claude.skill.from, path.join(root, 'skills', SKILL));
  assert.equal(claude.skill.to, path.join(home, '.claude/skills', SKILL));
  assert.ok(!claude.skill.backupRoot.startsWith(path.join(home, '.claude/skills')), 'backups must not land where the client loads skills');
  assert.deepEqual(claude.unregister, ['claude', 'mcp', 'remove', '--scope', 'user', 'fva']);
  const codex = setupPlan({ agent: 'codex', root, home });
  assert.deepEqual(codex.register, ['codex', 'mcp', 'add', 'fva', '--', ...server]);
  assert.equal(codex.skill.to, null);
  assert.match(codex.skill.note, /SKILL\.md/);
  const other = setupPlan({ agent: 'other', root, home });
  assert.equal(other.register, null);
  assert.deepEqual(other.profile.mcpServers, { fva: { command: 'node', args: server.slice(1) } });
  assert.deepEqual(other.profile.validatedClients, []);
  assert.throws(() => setupPlan({ agent: 'toString', root, home }), /--agent must be/);
});

for (const agent of ['claude', 'codex']) {
  test(`${agent}: dry run changes nothing and launches no client`, async t => {
    const fx = await fixture(t, { agent, existingSkill: agent === 'claude' ? '# Older copy\n' : null });
    const before = await snapshot(fx.base);
    const report = await fx.run({ apply: false });
    assert.equal(report.status, 'PLANNED');
    assert.equal(report.dryRun, true);
    assert.deepEqual(report.steps, []);
    assert.equal(fx.client.calls.length, 0);
    assert.deepEqual(await snapshot(fx.base), before);
    assert.equal(report.preview.registration.action, 'add only if absent');
    if (agent === 'claude') {
      assert.equal(report.preview.skill.action, 'replace');
      assert.equal(report.preview.skill.backupRoot, report.plan.skill.backupRoot);
    } else {
      assert.equal(report.preview.skill.action, 'manual');
    }
  });

  test(`${agent}: apply registers through the client and is idempotent`, async t => {
    const fx = await fixture(t, { agent });
    const first = await fx.run({ apply: true });
    assert.equal(first.status, 'APPLIED', JSON.stringify(first.error));
    assert.equal(first.changes.registration, 'added');
    assert.deepEqual((await fx.config()).mcpServers.fva, { command: 'node', args: [path.join(fx.root, 'formal/src/mcp-server.mjs')] });
    assert.ok(fx.client.calls.every(call => call.command === agent && call.cwd === fx.home));
    if (agent === 'claude') {
      assert.equal(first.changes.skill, 'installed');
      assert.deepEqual(await snapshot(fx.destination), await snapshot(fx.source));
      await assert.rejects(readdir(path.join(fx.home, '.claude', 'fva-setup')), { code: 'ENOENT' });
    } else {
      assert.equal(first.changes.skill, 'not managed');
      await assert.rejects(readdir(path.join(fx.home, '.claude')), { code: 'ENOENT' });
    }
    const afterFirst = await snapshot(fx.base);
    const callsBefore = fx.client.calls.length;
    const second = await fx.run({ apply: true });
    assert.equal(second.status, 'APPLIED');
    assert.equal(second.changes.registration, 'unchanged');
    assert.equal(second.changes.backup, null);
    if (agent === 'claude') assert.equal(second.changes.skill, 'unchanged');
    assert.ok(!fx.client.calls.slice(callsBefore).some(call => call.args[1] === 'add' || call.args[1] === 'remove'));
    assert.deepEqual(await snapshot(fx.base), afterFirst);
  });
}

const failureMatrix = [
  { agent: 'claude' },
  { agent: 'claude', claudeDir: false },
  { agent: 'claude', existingSkill: '# Older copy\n' },
  { agent: 'claude', registered: true, existingSkill: '# Older copy\n' },
  { agent: 'codex' },
  { agent: 'codex', registered: true },
];

for (const options of failureMatrix) {
  const label = `${options.agent}${options.claudeDir === false ? ' without ~/.claude' : ''}${options.existingSkill ? ' with existing skill' : ''}${options.registered ? ' with existing registration' : ''}`;
  test(`${label}: failure after each step restores the previous state`, async t => {
    const steps = await successfulSteps(t, options);
    assert.ok(steps.includes('preflight') && steps.includes('verify'));
    if (options.existingSkill) assert.ok(steps.includes('back up existing skill'));
    for (const failAt of steps) {
      const fx = await fixture(t, options);
      const before = await snapshot(fx.base);
      const report = await fx.run({ apply: true, onStep: ({ step }) => {
        if (step === failAt) throw new Error(`fixture interruption after ${step}`);
      } });
      assert.equal(report.status, 'FAILED', failAt);
      assert.equal(report.error.code, 'INTERRUPTED', failAt);
      assert.equal(report.error.step, failAt);
      assert.equal(report.rollback.complete, true, `${failAt}: ${JSON.stringify(report.rollback.actions)}`);
      assert.equal(report.manualRecovery, undefined);
      assert.deepEqual(await snapshot(fx.base), before, `state after failing at ${failAt}`);
      if (options.registered) assert.ok(!fx.client.verbs().includes('remove'), 'an existing registration is never removed');
      assert.ok(!JSON.stringify(report).includes(FIXTURE_SECRET));
    }
  });
}

test('existing registration is left byte for byte and its secrets never reach the report', async t => {
  const fx = await fixture(t, { agent: 'claude', registered: true });
  const before = await readFile(fx.configFile);
  const report = await fx.run({ apply: true });
  assert.equal(report.status, 'APPLIED');
  assert.deepEqual(await readFile(fx.configFile), before);
  assert.ok(!fx.client.verbs().includes('add'));
  const register = report.steps.find(step => step.step === 'register MCP server');
  assert.equal(register.preexisting, true);
  assert.match(register.note, /claude mcp remove --scope user fva/);
  assert.ok(!JSON.stringify(report).includes(FIXTURE_SECRET));
});

test('client failure during registration is redacted and leaves nothing behind', async t => {
  const fx = await fixture(t, { agent: 'claude', faults: { add: 'exit' } });
  const before = await snapshot(fx.base);
  const report = await fx.run({ apply: true });
  assert.equal(report.status, 'FAILED');
  assert.equal(report.error.code, 'REGISTER_FAILED');
  assert.equal(report.rollback.complete, true);
  const text = JSON.stringify(report);
  assert.ok(!text.includes(FIXTURE_SECRET));
  assert.match(text, /\[REDACTED\]/);
  assert.deepEqual(await snapshot(fx.base), before);
});

test('a timed out registration that still wrote the entry is removed again', async t => {
  const fx = await fixture(t, { agent: 'codex', faults: { add: 'timeout-after-write' } });
  const before = await snapshot(fx.base);
  const report = await fx.run({ apply: true });
  assert.equal(report.status, 'FAILED');
  assert.equal(report.error.code, 'REGISTER_FAILED');
  assert.ok(report.rollback.actions.some(action => action.action === 'remove MCP registration' && action.ok && action.changed));
  assert.deepEqual(await snapshot(fx.base), before);
});

test('a missing or unclear client stops before any change', async t => {
  for (const fault of ['launch', 'garbled']) {
    const fx = await fixture(t, { agent: 'claude', existingSkill: '# Older copy\n', faults: { get: fault } });
    const before = await snapshot(fx.base);
    const report = await fx.run({ apply: true });
    assert.equal(report.status, 'FAILED');
    assert.equal(report.error.code, 'REGISTRATION_PROBE_FAILED');
    assert.deepEqual(fx.client.verbs(), ['get']);
    assert.deepEqual(await snapshot(fx.base), before);
  }
});

test('an incomplete rollback says exactly what to undo by hand', async t => {
  const fx = await fixture(t, { agent: 'claude', existingSkill: '# Older copy\n', faults: { remove: 'exit' } });
  const before = await snapshot(fx.home);
  const report = await fx.run({ apply: true, onStep: ({ step }) => {
    if (step === 'install skill') throw new Error('fixture interruption');
  } });
  assert.equal(report.status, 'FAILED');
  assert.equal(report.rollback.complete, false);
  assert.deepEqual(report.manualRecovery, ['Run: claude mcp remove --scope user fva']);
  assert.equal(await readFile(path.join(fx.destination, 'SKILL.md'), 'utf8'), '# Older copy\n');
  const after = await snapshot(fx.home);
  delete before['.claude.json'];
  delete after['.claude.json'];
  assert.deepEqual(after, before, 'everything except the stuck registration is restored');
});

test('replacing a skill keeps a restorable backup outside the skills folder', async t => {
  const fx = await fixture(t, { agent: 'claude', existingSkill: '# Older copy\n' });
  const original = await snapshot(fx.destination);
  const report = await fx.run({ apply: true, now: () => new Date('2026-12-17T10:20:30.000Z') });
  assert.equal(report.status, 'APPLIED');
  assert.equal(report.changes.skill, 'replaced');
  const backup = report.changes.backup;
  assert.ok(backup.startsWith(path.join(fx.home, '.claude', 'fva-setup', 'backups', '2026-12-17T10-20-30.000Z-')));
  assert.equal(path.basename(backup), SKILL);
  assert.deepEqual(await snapshot(backup), original);
  assert.deepEqual(await snapshot(fx.destination), await snapshot(fx.source));
  assert.deepEqual((await readdir(path.join(fx.home, '.claude', 'skills'))).sort(), [SKILL]);
  assert.match(report.next, /previous skill copy is kept/);
});

test('a destination link to this checkout is accepted unchanged', async t => {
  const fx = await fixture(t, { agent: 'claude' });
  await mkdir(path.dirname(fx.destination), { recursive: true });
  await symlink(fx.source, fx.destination);
  const report = await fx.run({ apply: true });
  assert.equal(report.status, 'APPLIED');
  assert.equal(report.changes.skill, 'unchanged');
  assert.equal(await readlink(fx.destination), fx.source);
});

test('other destination links, dangling links and linked sources are refused before any change', async t => {
  const cases = [
    async fx => {
      const elsewhere = path.join(fx.base, 'elsewhere');
      await mkdir(elsewhere);
      await writeFile(path.join(elsewhere, 'SKILL.md'), 'other\n');
      await mkdir(path.dirname(fx.destination), { recursive: true });
      await symlink(elsewhere, fx.destination);
      return 'SKILL_DESTINATION_SYMLINK';
    },
    async fx => {
      await mkdir(path.dirname(fx.destination), { recursive: true });
      await symlink(path.join(fx.base, 'missing'), fx.destination);
      return 'SKILL_DESTINATION_SYMLINK';
    },
    async fx => {
      await symlink(path.join(fx.base, 'outside.md'), path.join(fx.source, 'outside.md'));
      return 'SKILL_SOURCE_SYMLINK';
    },
  ];
  for (const arrange of cases) {
    const fx = await fixture(t, { agent: 'claude' });
    const code = await arrange(fx);
    const before = await snapshot(fx.base);
    const dry = await fx.run({ apply: false });
    assert.equal(dry.preview.skill.action, 'refuse');
    assert.equal(dry.preview.skill.code, code);
    const report = await fx.run({ apply: true });
    assert.equal(report.status, 'FAILED');
    assert.equal(report.error.code, code);
    assert.equal(report.error.step, 'preflight');
    assert.equal(fx.client.calls.length, 0);
    assert.deepEqual(await snapshot(fx.base), before);
  }
});

test('the manual plan for other clients never launches anything', async t => {
  const fx = await fixture(t, { agent: 'claude' });
  const before = await snapshot(fx.base);
  for (const apply of [false, true]) {
    const report = await setup({ agent: 'other', apply, root: fx.root, home: fx.home, runner: fx.client.runner, doctor: READY });
    assert.equal(report.status, 'PLANNED');
    assert.equal(report.manual, true);
    assert.equal(report.plan.register, null);
  }
  assert.equal(fx.client.calls.length, 0);
  assert.deepEqual(await snapshot(fx.base), before);
});

test('setup refuses relative paths', async () => {
  await assert.rejects(setup({ agent: 'claude', root: 'relative', home: 'also-relative', doctor: READY }), /absolute/);
});

test('redactSecrets removes common credential shapes', () => {
  const input = [
    `ANTHROPIC_API_KEY=${FIXTURE_SECRET}`,
    `Authorization: Bearer ${FIXTURE_BEARER}`,
    'password: "hunter2-fixture"',
    'token ghp_FIXTUREFIXTUREFIXTURE',
    'plain text stays',
  ].join('\n');
  const out = redactSecrets(input);
  for (const secret of [FIXTURE_SECRET, FIXTURE_BEARER, 'hunter2-fixture', 'ghp_FIXTUREFIXTUREFIXTURE']) assert.ok(!out.includes(secret), secret);
  assert.match(out, /plain text stays/);
});
