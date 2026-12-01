import { cp, mkdir, rename, access } from 'node:fs/promises';
import { constants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runProcess } from './compiler.mjs';
import { doctor, PROJECT_ROOT } from './tools.mjs';

// Connect FVA to an agent: register the MCP server and install the skill.
// Without --apply this only prints the plan.
const exists = file => access(file, constants.F_OK).then(() => true, () => false);

export function setupPlan({ agent = 'claude', root = PROJECT_ROOT, home = os.homedir() } = {}) {
  const server = ['node', path.join(root, 'formal/src/mcp-server.mjs')];
  const skillSource = path.join(root, 'skills/formal-verify-anything');
  if (agent === 'claude') return {
    agent, server,
    register: ['claude', 'mcp', 'add', '--scope', 'user', 'fva', '--', ...server],
    skill: { from: skillSource, to: path.join(home, '.claude/skills/formal-verify-anything') },
  };
  if (agent === 'codex') return {
    agent, server,
    register: ['codex', 'mcp', 'add', 'fva', '--', ...server],
    skill: { from: skillSource, to: null, note: `Point Codex at ${path.join(skillSource, 'SKILL.md')}, for example from AGENTS.md.` },
  };
  if (agent === 'other') return { agent, server, register: null,
    skill: { from: skillSource, to: null, note: 'Register the server command above as a local stdio MCP server, and give the agent the SKILL.md file.' } };
  throw new Error('--agent must be claude, codex, or other');
}

export async function setup({ agent, apply = false } = {}) {
  const plan = setupPlan({ agent });
  const readiness = await doctor();
  const report = { status: 'PLANNED', plan, readiness, steps: [] };
  if (!apply) {
    report.next = 'Review the plan, then run it again with --apply. Build Lean first if readiness is NOT_READY.';
    return report;
  }
  if (plan.register) {
    const result = await runProcess(plan.register[0], plan.register.slice(1), { cwd: os.homedir(), timeoutMs: 60000 });
    const text = (result.stdout + result.stderr).trim();
    const already = /already exists/i.test(text);
    report.steps.push({ step: 'register MCP server', ok: result.exitCode === 0 || already, observed: text.slice(0, 2000) || result.launchError });
  }
  if (plan.skill.to) {
    let backup = null;
    if (await exists(plan.skill.to)) {
      backup = `${plan.skill.to}.backup-${new Date().toISOString().replaceAll(':', '-')}`;
      await rename(plan.skill.to, backup);
    }
    await mkdir(path.dirname(plan.skill.to), { recursive: true });
    await cp(plan.skill.from, plan.skill.to, { recursive: true });
    report.steps.push({ step: 'install skill', ok: true, path: plan.skill.to, backup });
  }
  report.status = report.steps.every(step => step.ok) ? 'APPLIED' : 'FAILED';
  report.next = 'Restart your agent, then ask it to verify a component with Formal Verify Anything.';
  return report;
}
