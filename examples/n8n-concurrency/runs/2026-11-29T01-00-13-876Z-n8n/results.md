# n8n ConcurrencyQueue proof run

Each task first runs with the default deterministic policy (no model, no guidance).
A task that fails then runs with a hand-specified proof strategy (`guided-n8n-concurrency-v1`).
Guided rows show that the supplied proofs pass the final gate. They are not autonomous discovery.

| Theorem | Phase | Status | Two fresh audited checks | Compiler calls | Depth | Evidence |
| --- | --- | --- | --- | ---: | ---: | --- |
| n8n_unit_test_runs_two_with_limit_one | autonomous | SOLVED | yes | 5 | 0 | [proof](autonomous/n8n_unit_test_runs_two_with_limit_one/n8n_unit_test_runs_two_with_limit_one.lean) |
| remove_all_starts_waiting_executions | autonomous | SOLVED | yes | 5 | 0 | [proof](autonomous/remove_all_starts_waiting_executions/remove_all_starts_waiting_executions.lean) |
| current_queue_exceeds_limit | autonomous | FAILED (compiler_error) | no | 14 | 0 |  |
| current_queue_exceeds_limit | guided | SOLVED | yes | 4 | 0 | [proof](guided/current_queue_exceeds_limit/current_queue_exceeds_limit.lean) |
| n8n_unit_test_fixed_runs_one | autonomous | SOLVED | yes | 5 | 0 | [proof](autonomous/n8n_unit_test_fixed_runs_one/n8n_unit_test_fixed_runs_one.lean) |
| capacity_accounting | autonomous | FAILED (compiler_budget) | no | 62 | 2 |  |
| capacity_accounting | guided | SOLVED | yes | 4 | 0 | [proof](guided/capacity_accounting/capacity_accounting.lean) |
| fixed_queue_respects_limit | autonomous | FAILED (compiler_budget) | no | 62 | 2 |  |
| fixed_queue_respects_limit | guided | SOLVED | yes | 7 | 1 | [proof](guided/fixed_queue_respects_limit/fixed_queue_respects_limit.lean) |

Input and execution bytes unchanged during the run: **true**.
