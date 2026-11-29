# Claude proof proposer

`formal/src/claude-proposer.mjs` uses Claude as the proposer through the
[Claude Code](https://code.claude.com/docs) CLI. It asks for proposals for one
observed Lean goal. The engine and the Lean kernel then decide if the proposals
work. The policy ID is `claude-v1`.

The adapter sends the same prompt and the same proposal schema as the Codex
adapter. Results from the two proposers are therefore comparable.

## Run

Install Claude Code and sign in, or set `ANTHROPIC_API_KEY`. The adapter uses
the authentication that the CLI already has. It does not copy credentials.

```sh
claude auth login            # or: export ANTHROPIC_API_KEY=...
node formal/src/cli.mjs doctor --proposer claude
node formal/src/cli.mjs solve benchmarks/tier1.json \
  --id conjunction_commutation --proposer claude --compiler worker
```

| Option | Default | Meaning |
| --- | --- | --- |
| `--model ID` | the CLI's configured model | For example `claude-opus-5-5` or `claude-sonnet-5-5`. |
| `--effort LEVEL` | the CLI's default | `low`, `medium`, `high`, `xhigh` or `max`. Higher effort thinks longer on hard goals. |
| `--model-token-budget N` | 200,000 per theorem | An admission threshold, not a billing cap. |
| `--proposer-timeout-ms N` | 120,000 | Wall time for one proposal request. |

`doctor --proposer claude` checks the CLI version and `claude auth status`. It
makes no model request.

## Isolation

Each proposal is one fresh `claude --print` process in a new empty temporary
directory. The adapter removes the directory afterwards. The process starts with:

- `--tools ""`: no built-in tools. Only the structured-output tool exists.
- `--strict-mcp-config --mcp-config '{"mcpServers":{}}'`: no MCP servers.
- `--setting-sources ""`: no user, project or local settings, so no hooks or
  permission rules from those files.
- `--disable-slash-commands`: no skills or commands.
- `--no-session-persistence`: the session is not saved.
- `--system-prompt`: a short proof-proposal role replaces the coding-agent prompt.
- `--json-schema`: the CLI validates the reply against the proposal schema.

The adapter reads the CLI's `stream-json` transcript and does not trust the
flags alone. It refuses the reply (`provider_configuration`) if the session's
`init` event reports any tool other than `StructuredOutput`, or any MCP server.
It refuses the reply (`unexpected_tool_use`) if the transcript shows a call to
any other tool.

## Token accounting

The adapter takes token counts from the CLI's `result` event, never from the
model. `modelTokens` is the sum of uncached input, cache-written input,
cache-read input and output tokens. Each token the model read or wrote counts
once. The receipt also records the cost in USD that the CLI reports, the models
that served the request, the tool surface and the elapsed time.

A failed reply keeps the spend that the CLI measured. A reply with missing usage
is a failure (`missing_provider_usage`), not a zero-cost request.

## Programmatic use

```js
import { makeClaudeProposer } from './formal/src/claude-proposer.mjs';
const proposer = makeClaudeProposer({ model: 'claude-opus-5-5', effort: 'high' });
const result = await solveTheorem(problem, { proposer, maxModelTokens: 200000 });
```

## Limits

Claude Code, its authentication and the model service belong to the trusted
environment, as Lean and the Codex CLI do. User-level memory files such as
`~/.claude/CLAUDE.md` can still load; `--bare` would skip them, but it also
refuses OAuth logins, so the adapter does not set it. A proposal that Lean
rejects costs tokens and compiler calls from the shared budget. Only proofs that
pass the final gate are accepted, whatever the proposer is.
