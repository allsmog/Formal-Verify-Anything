import { mkdtemp, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { runProcess } from './compiler.mjs';
// The prompt, the proposal schema and the error type are provider-neutral. The Claude
// adapter reuses them so both model proposers see the same request.
import { ProposerError as BaseProposerError, buildProofPrompt, proposalSchema } from './codex-proposer.mjs';

const PROVIDER = 'claude-code-cli';
const POLICY = 'claude-v1';
const STRUCTURED_OUTPUT_TOOL = 'StructuredOutput';
const SYSTEM_PROMPT = 'You are a Lean 4 proof-proposal function inside a bounded proof search. ' +
  'Follow the user request exactly and answer only through the structured output.';

const digest = value => createHash('sha256').update(value).digest('hex');
const plainObject = value => value && typeof value === 'object' && !Array.isArray(value);
const integer = value => Number.isSafeInteger(value) && value >= 0;
const diagnosticExcerpt = value => String(value ?? '').replace(/\b(Bearer\s+)[A-Za-z0-9._~+\/-]+=*/gi, '$1[REDACTED]')
  .replace(/\bsk-ant-[A-Za-z0-9_-]+/g, '[REDACTED]').slice(0, 4096);
const failure = (code, message, details = {}) => new BaseProposerError(code, message, { provider: PROVIDER, ...details });
export { BaseProposerError as ProposerError };

function validateProposals(response, maxProposals, details) {
  if (!plainObject(response) || Object.keys(response).some(k => k !== 'proposals') ||
      !Array.isArray(response.proposals) || response.proposals.length > maxProposals)
    throw failure('invalid_proposal_schema', 'Claude returned an invalid proposal envelope.', details);
  for (const p of response.proposals) {
    const keys = p?.kind === 'have' ? ['kind', 'name', 'type'] : ['kind', 'tactic'];
    if (!plainObject(p) || !['tactic', 'have'].includes(p.kind) || Object.keys(p).length !== keys.length ||
        keys.some(k => typeof p[k] !== 'string' || !p[k].trim()) || Object.keys(p).some(k => !keys.includes(k)))
      throw failure('invalid_proposal_schema', 'Claude returned a malformed tactic or sublemma proposal.', details);
  }
  return response.proposals;
}

/** Parse the Claude Code stream-json transcript. Token counts come from the CLI result, never from the model. */
export function parseClaudeStream(stdout, { maxProposals = 6 } = {}) {
  const events = [];
  let malformed = false;
  for (const line of stdout.split('\n').filter(x => x.trim())) {
    try { const event = JSON.parse(line); if (!plainObject(event) || typeof event.type !== 'string') malformed = true; else events.push(event); }
    catch { malformed = true; }
  }
  const init = events.find(e => e.type === 'system' && e.subtype === 'init');
  const results = events.filter(e => e.type === 'result');
  const result = results.at(-1);
  let usage = null, modelTokens = null;
  if (results.length === 1 && plainObject(result.usage) && ['input_tokens', 'output_tokens',
    'cache_creation_input_tokens', 'cache_read_input_tokens'].every(k => integer(result.usage[k] ?? 0))) {
    usage = {
      input_tokens: result.usage.input_tokens,
      cache_creation_input_tokens: result.usage.cache_creation_input_tokens ?? 0,
      cache_read_input_tokens: result.usage.cache_read_input_tokens ?? 0,
      output_tokens: result.usage.output_tokens,
    };
    // Every input token the model read counts once, cached or not, plus every generated token.
    modelTokens = usage.input_tokens + usage.cache_creation_input_tokens + usage.cache_read_input_tokens + usage.output_tokens;
    if (!integer(modelTokens)) { usage = null; modelTokens = null; }
  }
  const toolUses = events.filter(e => e.type === 'assistant' && Array.isArray(e.message?.content))
    .flatMap(e => e.message.content.filter(block => block?.type === 'tool_use').map(block => block.name));
  const metadata = {
    eventTypes: [...new Set(events.map(e => e.type))], responseDigest: digest(stdout),
    cliVersion: typeof init?.claude_code_version === 'string' ? init.claude_code_version : null,
    sessionModel: typeof init?.model === 'string' ? init.model : null,
    servedModels: plainObject(result?.modelUsage) ? Object.keys(result.modelUsage) : [],
    toolSurface: Array.isArray(init?.tools) ? init.tools : null,
    mcpServers: Array.isArray(init?.mcp_servers) ? init.mcp_servers.map(s => s?.name ?? null) : null,
    toolUses, costUsd: typeof result?.total_cost_usd === 'number' ? result.total_cost_usd : null,
    stopReason: result?.stop_reason ?? null, numTurns: integer(result?.num_turns) ? result.num_turns : null,
  };
  const details = { usage, modelTokens, metadata };
  if (malformed) throw failure('invalid_provider_output', 'Claude Code emitted malformed stream-json.', details);
  if (!init || !Array.isArray(init.tools) || init.tools.some(tool => tool !== STRUCTURED_OUTPUT_TOOL) ||
      !Array.isArray(init.mcp_servers) || init.mcp_servers.length)
    throw failure('provider_configuration', 'Claude Code did not confirm a session without tools or MCP servers.', details);
  if (toolUses.some(name => name !== STRUCTURED_OUTPUT_TOOL))
    throw failure('unexpected_tool_use', 'A proof proposer attempted to use tools.', details);
  if (results.length === 1 && (result.is_error === true || result.subtype !== 'success'))
    throw failure('provider_request_failed', 'Claude Code reported an unsuccessful model request.', {
      ...details, metadata: { ...metadata, providerError: diagnosticExcerpt(JSON.stringify({
        subtype: result.subtype, status: result.api_error_status ?? null, result: result.result ?? null })) } });
  if (results.length !== 1 || modelTokens === null)
    throw failure('missing_provider_usage', 'A single completed Claude Code result with actual token usage is required.', details);
  if (!plainObject(result.structured_output))
    throw failure('invalid_proposal_json', 'Claude did not return a structured proposal object.', details);
  return { proposals: validateProposals(result.structured_output, maxProposals, details), modelTokens, usage, metadata };
}

/**
 * A fresh Claude Code CLI turn for each local proof goal. The session has no built-in
 * tools, no MCP servers, no slash commands or skills, no settings files and no saved
 * session. It runs in an empty temporary directory. Authentication is the user's existing
 * Claude Code login or ANTHROPIC_API_KEY.
 */
export function makeClaudeProposer({ command = 'claude', commandArgs = [], model, effort, timeoutMs = 120000,
  maxProposals = 6, maxOutputBytes = 8 * 1048576, temporaryRoot = os.tmpdir() } = {}) {
  if (typeof command !== 'string' || !command || !Array.isArray(commandArgs) || commandArgs.some(x => typeof x !== 'string') ||
      (model !== undefined && (typeof model !== 'string' || !/^[A-Za-z0-9._:\[\]-]+$/.test(model))) ||
      (effort !== undefined && !['low', 'medium', 'high', 'xhigh', 'max'].includes(effort)) ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || !Number.isSafeInteger(maxProposals) || maxProposals < 1 || maxProposals > 16 ||
      !Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1 || typeof temporaryRoot !== 'string')
    throw new TypeError('Invalid Claude proposer configuration');
  let discovery;
  const pendingCleanup = new Set();
  async function discover(cwd, remaining) {
    const version = await runProcess(command, [...commandArgs, '--version'], { cwd, timeoutMs: Math.min(10000, remaining()), maxOutputBytes: 4096 });
    if (version.exitCode !== 0 || version.timedOut || version.launchError || version.truncated)
      throw failure('provider_unavailable', 'Claude Code CLI is unavailable; install it and sign in, or set ANTHROPIC_API_KEY.', { modelTokens: 0 });
    return { version: version.stdout.trim() };
  }
  const proposer = async context => {
    if (!integer(context?.budget?.modelTokensRemaining) || context.budget.modelTokensRemaining === 0)
      throw failure('model_token_budget', 'A positive model-token allowance is required for Claude.', { modelTokens: 0 });
    const start = performance.now();
    const limit = Math.min(timeoutMs, context.budget.remainingMs ?? timeoutMs);
    if (!Number.isFinite(limit) || limit <= 0)
      throw failure('provider_timeout', 'No time remains for a model request.', { modelTokens: 0 });
    const remaining = () => Math.max(1, Math.floor(limit - (performance.now() - start)));
    const prompt = buildProofPrompt(context, maxProposals);
    let directory;
    try { directory = await mkdtemp(path.join(temporaryRoot, 'fva-claude-')); }
    catch (error) { throw failure('provider_configuration', `Cannot create proposer runtime directory: ${error.message}`, { modelTokens: 0 }); }
    pendingCleanup.add(directory);
    let launched = false;
    let measuredResult;
    const metadata = { provider: PROVIDER, model: model ?? null, modelSelection: model ? 'explicit' : 'claude-configured-default',
      effort: effort ?? null, promptDigest: digest(prompt), promptVersion: 1, toolPolicy: 'disabled', ephemeral: true };
    try {
      discovery ??= discover(directory, remaining).catch(error => { discovery = undefined; throw error; });
      metadata.cliVersion = (await discovery).version;
      const args = [...commandArgs, '--print', '--output-format', 'stream-json', '--verbose',
        '--no-session-persistence', '--tools', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
        '--setting-sources', '', '--disable-slash-commands', '--system-prompt', SYSTEM_PROMPT,
        '--json-schema', JSON.stringify(proposalSchema(maxProposals))];
      if (model) args.push('--model', model);
      if (effort) args.push('--effort', effort);
      if (performance.now() - start >= limit)
        throw failure('provider_timeout', 'Claude initialization exhausted the proposal time limit.', { modelTokens: 0 });
      launched = true;
      const raw = await runProcess(command, args, { cwd: directory, timeoutMs: remaining(), maxOutputBytes, input: prompt });
      let parsed, parseError;
      try { parsed = parseClaudeStream(raw.stdout, { maxProposals }); } catch (error) { parseError = error; }
      const measured = parsed ?? parseError ?? {};
      measuredResult = measured;
      Object.assign(metadata, measured.metadata, { cliVersion: metadata.cliVersion, elapsedMs: Math.round(performance.now() - start),
        exitCode: raw.exitCode, signal: raw.signal, stdoutDigest: digest(raw.stdout), stderrDigest: digest(raw.stderr),
        stderrDiagnostic: diagnosticExcerpt(raw.stderr) });
      if (raw.exitCode !== 0 || raw.timedOut || raw.launchError || raw.truncated) {
        throw failure(raw.timedOut ? 'provider_timeout' : raw.truncated ? 'provider_output_limit' : 'provider_process_failed',
          'Claude Code did not complete a bounded proof-proposal request.',
          { usage: measured.usage ?? null, modelTokens: measured.modelTokens ?? null, metadata });
      }
      if (parseError) { Object.assign(parseError, { metadata }); throw parseError; }
      return { ...parsed, provider: PROVIDER, policy: POLICY, metadata };
    } catch (error) {
      if (error instanceof BaseProposerError) { error.metadata = { ...metadata, ...error.metadata }; throw error; }
      throw failure('provider_configuration', error.message, { metadata, modelTokens: launched ? null : 0 });
    } finally {
      try { await rm(directory, { recursive: true, force: true }); pendingCleanup.delete(directory); }
      catch (error) {
        metadata.cleanup = { status: 'failed', directory, message: error.message };
        throw failure('provider_cleanup', 'The owned proposer directory could not be removed; retryCleanup retains its ownership.',
          { metadata, usage: measuredResult?.usage ?? null, modelTokens: measuredResult?.modelTokens ?? (launched ? null : 0) });
      }
    }
  };
  proposer.policy = POLICY;
  proposer.retryCleanup = async () => {
    const results = [];
    for (const directory of pendingCleanup) {
      try { await rm(directory, { recursive: true, force: true }); pendingCleanup.delete(directory); results.push({ directory, status: 'closed' }); }
      catch (error) { results.push({ directory, status: 'failed', message: error.message }); }
    }
    return results;
  };
  return proposer;
}
