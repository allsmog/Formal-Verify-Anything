# Agent run: n8n ConcurrencyQueue

This example records one run of FVA used the way the README describes: an agent
with the FVA MCP tools, the `formal-verify-anything` skill and its usual file and
shell tools. The prompt named the property to check, the concurrency limit. It
gave no model, formal statement or proof.

## Setup

- **Agent:** Claude Code in headless mode (`claude -p`), model Claude Opus 5.5.
- **Project:** four files from n8n-io/n8n@5ddb1317d, which has the bug:
  `concurrency-queue.ts`, its unit test, `concurrency-control.service.ts` and
  `concurrency-capacity-reservation.ts`.
- **Tools:** Read, Write, Edit, Glob, Grep, Bash, Skill and the six `fva_*` MCP
  tools. Web search, web fetch and subagents were off. The prompt told the agent
  not to read the FVA repository. No tool input in the transcript names it, so
  the agent did not see the [hand-written n8n example](../n8n-concurrency/README.md).
- **Prompt:**

  > Use Formal Verify Anything to verify
  > packages/cli/src/concurrency/concurrency-queue.ts in this project. Find out
  > whether the queue keeps its concurrency limit under every sequence of calls
  > that its callers can make. Follow the formal-verify-anything skill. Export the
  > verified proofs and write the report to formal-verification/concurrency-queue/
  > in this project. Use only this project and the fva tools.

The prompt did not mention `remove()`, the bug or the fix. The unit test in the
project asserts the faulty behavior, and the agent's report points this out.

The bug was already public. It was reported as
[n8n-io/n8n#44720](https://github.com/n8n-io/n8n/issues/44720) on November 20,
2026, before this run. The agent could not search the web, and nothing in its
prompt or files pointed to the report.

## Result

| Measure | Value |
| --- | --- |
| Wall time | 7.9 minutes |
| Cost reported by Claude Code | $1.39 |
| Tool calls | 29 (1 `fva_write_model`, 9 `fva_check`, 5 `fva_verify`) |
| Theorems verified | 5 of 5 |

The agent found that `remove()` on a waiting execution starts another waiting
execution, so the queue runs more executions than its limit. It proved this for
**every** limit, not only for one example. It proved that the one-line fix keeps
the limit and leaves no execution waiting while a slot is free. It then ran a
copy of the real TypeScript with Node.js and saw the counts that the model
predicts. Read its [report](output/REPORT.md) and the [tool calls](tool-calls.md).

## Independent recheck

Each exported proof was rechecked outside the agent's session with the CLI's
independent verifier, using the `problem.json` next to it:

```sh
cp output/fixed_invariant/models/ConcurrencyQueue.lean ../../FormalVerify/Models/
(cd ../.. && lake build FormalVerify.Models.ConcurrencyQueue)
node ../../formal/src/cli.mjs verify output/fixed_invariant/problem.json output/fixed_invariant/fixed_invariant.lean
```

All five returned `VERIFIED`. The model has the same SHA-256 in all five exports.

## Limits

The agent's model is a trusted input, and its receipts mark it as not reviewed.
The kernel checked the proofs about the model. A person compared the model with
the TypeScript source lines that its doc comments cite. One run on one target is
a demonstration, not a benchmark.
