# n8n ConcurrencyQueue

This example models the concurrency queue of the
[n8n](https://github.com/n8n-io/n8n) workflow engine,
`packages/cli/src/concurrency/concurrency-queue.ts` at n8n-io/n8n@5ddb1317d.
n8n uses this queue to cap how many production executions run at the same time
(`N8N_CONCURRENCY_PRODUCTION_LIMIT`).

The proofs found a defect. When n8n stops or deletes an execution that is still
**waiting** in the queue, `remove()` also starts the next waiting execution. No
running slot became free, so the queue now runs more executions than its limit.
The same defect was reported separately as
[n8n-io/n8n#44720](https://github.com/n8n-io/n8n/issues/44720) on November 20,
2026.

## The model

[`FormalVerify/Examples/ConcurrencyQueueModel.lean`](../../FormalVerify/Examples/ConcurrencyQueueModel.lean)
has one Lean function for each method of the TypeScript class:

| TypeScript | Lean |
| --- | --- |
| `constructor(capacity)` | `initial limit` |
| `enqueue(id)` | `enqueue id` |
| `dequeue()` | `dequeue` |
| `remove(id)` (as shipped) | `removeCurrent id` |
| `remove(id)` (proposed) | `removeFixed id` |
| `resolveNext()` | `resolveNext` |

The class stores only `capacity` and the waiting list. The model adds a ghost
counter, `running`, for the executions that the queue let through and that did
not call `dequeue()` yet. The concurrency limit is a claim about this counter.
`Reachable v limit q` holds for every state that any finite sequence of calls
can reach. Only a running execution can call `dequeue()`.

## What the proofs show

[`ConcurrencyQueue.lean`](ConcurrencyQueue.lean) proves seven theorems. Each one
passes the kernel dependency audit with no axioms.

| Theorem | Claim |
| --- | --- |
| `n8n_unit_test_runs_two_with_limit_one` | n8n's own unit test `should limit concurrency` (limit 1) ends with two executions running. |
| `remove_all_starts_waiting_executions` | `removeAll()` over five executions with limit 1 starts two waiting executions instead of none. Three run at once. |
| `current_queue_exceeds_limit` | The shipped queue can reach a state where `running > limit`. |
| `capacity_accounting` | In **both** variants, `capacity = limit − running − waiting` after every call. The counter is right; the extra start is the defect. |
| `fixed_queue_safe` | With the proposed `remove()`, `running ≤ limit` after every call, and no execution waits while a slot is free. |
| `fixed_queue_respects_limit` | Corollary: the proposed queue never runs more than `limit`. |
| `n8n_unit_test_fixed_runs_one` | With the proposed `remove()`, the unit-test scenario runs one execution. |

The safety theorems quantify over every reachable state, for every limit. They
are not a bounded enumeration of schedules.

The second half of `fixed_queue_safe` matters. A fix that never released anyone
would also keep the limit. This part shows that the fix does not stall the
queue: while executions wait, all `limit` slots are in use.

## Where n8n calls `remove()`

- `ExecutionService.stopInRegularMode`: a user stops an execution that is still
  queued.
- `ExecutionService.delete`: a user deletes an execution with status `new`.
- `ConcurrencyControlService.removeAll`: shutdown, for each waiting execution.

The existing unit test already shows the behavior. It expects executions 3 and 5
to have status `started` at the same time while the limit is 1.

## The proposed fix

Remove the `resolveNext()` call from `remove()`. A waiting execution holds no
running slot, so removing it frees no slot to hand on. `capacity++` stays,
because the waiting execution had decremented it in `enqueue()`.

## Run the proof search

```sh
lake build FormalVerify
lake env lean examples/n8n-concurrency/ConcurrencyQueue.lean
node formal/scripts/check-n8n-concurrency.mjs
node examples/n8n-concurrency/run.mjs
```

`run.mjs` runs each task in [`problems.json`](problems.json) with the default
deterministic policy first. The tasks import only the model, never the proof
file. If the deterministic policy fails, the task runs again with a
hand-specified proof strategy. Each solved proof passes two fresh standalone
Lean compilations and the kernel audit.

The [recorded run](runs/2026-11-29T01-00-13-876Z-n8n/results.md) gave these results:

| Task | Found by | Compiler calls | Depth |
| --- | --- | ---: | ---: |
| `n8n_unit_test_runs_two_with_limit_one` | deterministic policy | 5 | 0 |
| `remove_all_starts_waiting_executions` | deterministic policy | 5 | 0 |
| `n8n_unit_test_fixed_runs_one` | deterministic policy | 5 | 0 |
| `current_queue_exceeds_limit` | guided strategy | 4 | 0 |
| `capacity_accounting` | guided strategy | 4 | 0 |
| `fixed_queue_respects_limit` | guided strategy (`have safe` + continuation) | 7 | 1 |

The deterministic policy found the three counterexample computations without
guidance. It ran out of compiler budget on the three tasks that need a witness
or an induction invariant. The guided rows show that the supplied proofs pass
the final gate. They do not measure autonomous discovery.

### With Claude as the proposer

[This run](runs/2026-11-29T01-14-54Z-claude/summary.json) used `--proposer claude` (Claude Opus 5.5
through the Claude Code CLI, no tools, no guidance) with the default budget of
64 compiler calls per task:

```sh
node formal/src/cli.mjs solve examples/n8n-concurrency/problems.json \
  --proposer claude --compiler worker --heartbeats 400000 --timeout-ms 900000
```

| Task | Result | Compiler calls | Depth | Model tokens |
| --- | --- | ---: | ---: | ---: |
| `n8n_unit_test_runs_two_with_limit_one` | solved, first proposal | 4 | 0 | 4,565 |
| `remove_all_starts_waiting_executions` | solved, first proposal | 4 | 0 | 4,785 |
| `n8n_unit_test_fixed_runs_one` | solved, first proposal | 4 | 0 | 4,616 |
| `capacity_accounting` | **solved** | 28 | 2 | 53,672 |
| `current_queue_exceeds_limit` | compiler budget exhausted | 62 | 3 | 50,493 |
| `fixed_queue_respects_limit` | compiler budget exhausted | 62 | 7 | 111,934 |

Claude proved `capacity_accounting`, an induction over every reachable state,
without guidance. The deterministic policy cannot. The two failures have one
main cause: the proposer sees the goal but not the model's source. It guessed
constructor names such as `Reachable.init` and `Reachable.refl`, which do not
exist, and spent its budget on generic `simp_all` and `omega` attempts.

## Limits

The model treats each method call as atomic. That is accurate for Node.js,
because each method runs to completion on one event-loop turn. The model does
not cover the production hold, the `concurrency-check` event, or how many
queues `ConcurrencyControlService` keeps. It shows that the queue's own
arithmetic keeps the limit. It does not show that every caller calls
`dequeue()` exactly once for each execution that it ran.
