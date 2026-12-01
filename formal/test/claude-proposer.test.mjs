import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeClaudeProposer, parseClaudeStream } from '../src/claude-proposer.mjs';
import { buildProofPrompt } from '../src/codex-proposer.mjs';

const fixture = fileURLToPath(new URL('./fixtures/claude-cli.mjs', import.meta.url));
const context = { goal: { target: 'True', targetHead: 'True', hypotheses: [], universe_parameters: [] },
  imports: ['Init'], feedback: [], budget: { remainingMs: 5000, modelTokensRemaining: 1000 } };
const init = { type: 'system', subtype: 'init', claude_code_version: '9.9.9', model: 'm', tools: ['StructuredOutput'], mcp_servers: [] };
const result = (extra = {}) => ({ type: 'result', subtype: 'success', is_error: false, modelUsage: { m: {} },
  usage: { input_tokens: 5, cache_creation_input_tokens: 40, cache_read_input_tokens: 15, output_tokens: 10 },
  structured_output: { proposals: [{ kind: 'have', name: 'h', type: 'True' }] }, ...extra });
const jsonl = events => events.map(JSON.stringify).join('\n') + '\n';

async function withRoot(fn) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fva-claude-test-'));
  try { return await fn(root); } finally { await rm(root, { recursive: true, force: true }); }
}

test('Claude usage counts uncached, cache-written, cache-read and output tokens once each', () => {
  const parsed = parseClaudeStream(jsonl([init, result()]));
  assert.equal(parsed.modelTokens, 70);
  assert.equal(parsed.usage.cache_creation_input_tokens, 40);
  assert.deepEqual(parsed.proposals, [{ kind: 'have', name: 'h', type: 'True' }]);
  assert.deepEqual(parsed.metadata.servedModels, ['m']);
});

test('a widened tool surface, tool use, MCP servers or missing usage is refused with honest spend', () => {
  assert.throws(() => parseClaudeStream(jsonl([{ ...init, tools: ['StructuredOutput', 'Bash'] }, result()])),
    error => error.code === 'provider_configuration' && error.modelTokens === 70);
  assert.throws(() => parseClaudeStream(jsonl([{ ...init, mcp_servers: [{ name: 'x' }] }, result()])),
    error => error.code === 'provider_configuration');
  assert.throws(() => parseClaudeStream(jsonl([init, { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read' }] } }, result()])),
    error => error.code === 'unexpected_tool_use' && error.modelTokens === 70);
  assert.throws(() => parseClaudeStream(jsonl([init])), error => error.code === 'missing_provider_usage' && error.modelTokens === null);
  assert.throws(() => parseClaudeStream(jsonl([init, result(), result()])), error => error.code === 'missing_provider_usage');
  assert.throws(() => parseClaudeStream('broken\n' + jsonl([init, result()])), error => error.code === 'invalid_provider_output' && error.modelTokens === 70);
});

test('malformed structured output never erases spend or accepts self-reported spend', () => {
  for (const structured of [undefined, { proposals: [], modelTokens: 0 }, { proposals: [{ kind: 'tactic', tactic: 42 }] }]) {
    assert.throws(() => parseClaudeStream(jsonl([init, result({ structured_output: structured })])),
      error => ['invalid_proposal_json', 'invalid_proposal_schema'].includes(error.code) && error.modelTokens === 70);
  }
  assert.throws(() => parseClaudeStream(jsonl([init, result({ is_error: true, subtype: 'error_max_turns', result: 'sk-ant-SECRET' })])), error => {
    assert.equal(error.code, 'provider_request_failed');
    assert.doesNotMatch(error.metadata.providerError, /SECRET/);
    return true;
  });
});

test('fixture CLI runs in an owned empty directory with every tool, MCP server and setting source off', async () => withRoot(async root => {
  const capture = path.join(root, 'capture.json');
  const proposer = makeClaudeProposer({ command: process.execPath, commandArgs: [fixture, 'success', capture],
    temporaryRoot: root, model: 'claude-opus-5-5', effort: 'high' });
  const result = await proposer(context);
  assert.equal(result.modelTokens, 160);
  assert.equal(result.provider, 'claude-code-cli');
  assert.equal(result.metadata.cliVersion, '9.9.9 (Claude Code TEST-FIXTURE)');
  assert.deepEqual(result.proposals, [{ kind: 'tactic', tactic: 'trivial' }]);
  const request = JSON.parse(await readFile(capture, 'utf8'));
  assert.notEqual(request.cwd, process.cwd());
  const flag = name => request.args[request.args.indexOf(name) + 1];
  assert.equal(flag('--tools'), '');
  assert.equal(flag('--setting-sources'), '');
  assert.equal(flag('--mcp-config'), '{"mcpServers":{}}');
  assert.equal(flag('--model'), 'claude-opus-5-5');
  assert.equal(flag('--effort'), 'high');
  for (const name of ['--print', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence'])
    assert.ok(request.args.includes(name), name);
  assert.equal(JSON.parse(flag('--json-schema')).required[0], 'proposals');
  assert.equal(request.input, buildProofPrompt(context, 6));
  assert.deepEqual(await readdir(root), ['capture.json']);
}));

test('provider failures keep honest usage and clean up the owned directory', async () => {
  for (const [mode, code, tokens] of [['tools', 'provider_configuration', 160], ['bash', 'unexpected_tool_use', 160],
    ['malformed', 'invalid_proposal_json', 160], ['schema', 'invalid_proposal_schema', 160],
    ['failed', 'provider_request_failed', 160], ['nousage', 'missing_provider_usage', null], ['timeout', 'provider_timeout', null]]) {
    await withRoot(async root => {
      const proposer = makeClaudeProposer({ command: process.execPath, commandArgs: [fixture, mode, path.join(root, 'capture.json')],
        temporaryRoot: root, timeoutMs: mode === 'timeout' ? 500 : 5000 });
      await assert.rejects(proposer(context), error => error.code === code && error.modelTokens === tokens && error.provider === 'claude-code-cli');
      assert.deepEqual(await readdir(root), ['capture.json']);
    });
  }
});

test('missing allowance, expired deadline and invalid configuration stop before any model call', async () => {
  const proposer = makeClaudeProposer({ command: '/a/nonexistent/provider' });
  await assert.rejects(proposer({ ...context, budget: { modelTokensRemaining: 0, remainingMs: 1000 } }), error => error.code === 'model_token_budget' && error.modelTokens === 0);
  await assert.rejects(proposer({ ...context, budget: { modelTokensRemaining: 10, remainingMs: 0 } }), error => error.code === 'provider_timeout' && error.modelTokens === 0);
  await assert.rejects(proposer(context), error => error.code === 'provider_unavailable' && error.modelTokens === 0);
  assert.throws(() => makeClaudeProposer({ effort: 'extreme' }), TypeError);
  assert.throws(() => makeClaudeProposer({ model: 'opus; rm -rf' }), TypeError);
});
