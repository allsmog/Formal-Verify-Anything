// Deliberate protocol fixture for the Claude Code CLI. It is not an LLM and establishes no live-provider result.
import { writeFileSync, readFileSync } from 'node:fs';
const [mode, capture, ...args] = process.argv.slice(2);
if (args.includes('--version')) { console.log('9.9.9 (Claude Code TEST-FIXTURE)'); process.exit(0); }
const input = readFileSync(0, 'utf8');
writeFileSync(capture, JSON.stringify({ args, input, cwd: process.cwd() }));
if (mode === 'timeout') await new Promise(resolve => setTimeout(resolve, 10000));
const proposals = { proposals: [{ kind: 'tactic', tactic: 'trivial' }] };
const init = { type: 'system', subtype: 'init', claude_code_version: '9.9.9', model: 'fixture-model',
  tools: mode === 'tools' ? ['StructuredOutput', 'Bash'] : ['StructuredOutput'], mcp_servers: [] };
const toolUse = { type: 'assistant', message: { content: [{ type: 'tool_use', name: mode === 'bash' ? 'Bash' : 'StructuredOutput', input: proposals }] } };
const result = { type: 'result', subtype: mode === 'failed' ? 'error_during_execution' : 'success', is_error: mode === 'failed',
  num_turns: 2, stop_reason: 'tool_use', total_cost_usd: 0.01, modelUsage: { 'fixture-model': {} },
  usage: { input_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: 20, output_tokens: 30 },
  ...(mode === 'malformed' ? {} : { structured_output: mode === 'schema' ? { proposals: [{ kind: 'tactic', tactic: 7 }] } : proposals }) };
for (const event of [init, toolUse, ...(mode === 'nousage' ? [] : [result])]) console.log(JSON.stringify(event));
