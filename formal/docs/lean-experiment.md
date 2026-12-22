# Offline Lean search experiment

This covers register items FVA-043, FVA-044, FVA-045 and FVA-061 (design
section 08, "Proof search improvements after correctness"). Everything here is
an experiment harness around the unchanged engine. It does not modify
`engine.mjs`, `compiler.mjs`, `guard.mjs`, `lean-session.mjs`, the provider or
the replay modules, and it does not change final admission.

| Module | Role |
|---|---|
| `src/experiments/lean-experiment.mjs` | Paired runner, matched budgets, reports, budget sweep |
| `src/experiments/lean-arms.mjs` | Proposer arms: current order, deterministic prefix, scripted model |
| `src/experiments/lean-lint-repair.mjs` | One recognized-lint proof-body repair (FVA-044) |
| `src/experiments/lean-session-pool.mjs` | Partitioned exploration sessions, warm/cold metrics (FVA-045) |
| `src/experiments/lean-retrieval.mjs` | Dependency-scoped lemma lookup and benchmark (FVA-061) |
| `src/experiments/lean-offline-world.mjs` | Deterministic offline compiler stand-in |
| `src/experiments/lean-fixtures.mjs` | Built-in synthetic suite |
| `scripts/lean-experiment.mjs` | Command line entry point |

## What is real and what is simulated

Real, unchanged code paths:

- `solveTheorem` drives every task, so sublemma (`have`), sibling,
  continuation, backtracking, cycle and no-progress rules, the shared
  `Budget`, proposal validation by the guard and model token accounting are
  the engine's own.
- Final admission is the engine's two fresh compiler calls judged by
  `assessFinal` under `lean-kernel-v2-unused-variable-lint`.
- Lint repairs are checked by `prepareLeanFinal` and `checkLeanFinal` from
  `providers/lean.mjs`.
- Solved proofs can be exported with `exportLeanBundle` and replayed with
  `replayLeanBundle`.

Simulated:

- Compiler outcomes. `lean-offline-world.mjs` parses the exact sources the
  engine renders and evaluates them against a fixture "world" that states which
  tactic closes or splits which goal, which tactic falsely closes during
  exploration, and which final source emits a warning. It writes Lean-style
  JSON diagnostics and passes them through the unchanged `parseLeanOutput`.
  For the engine's final checks it is reached through a generated CommonJS
  file named `env` in a temporary experiment root, with `lake` set to the Node
  executable, so the engine's own `compileLean` call is exercised unchanged.
- Model proposals. The scripted model returns fixture proposals with fixture
  token counts. No live provider exists in this harness and the CLI has no
  provider option.
- Warm and cold cost and resident bytes, taken from the suite cost model.

The built-in suite is synthetic. Its solved counts show the harness works and
show each mechanism; they are not evidence about Lean, Mathlib or any model.
Every report carries `mode: "offline-fixture"`, `liveProviders: false` and a
limitations list, and the text summary starts with that warning.

## FVA-043: deterministic prefix with matched budgets

Arms are ordinary engine proposers:

- `current`: the exact `deterministicProposer` function, so the engine keeps
  its single-round behaviour.
- `prefix`: for each node visit, the first round returns the first `k`
  deterministic proposals (default 4, at most 8) at zero tokens. Once every
  prefix proposal appears in the node's feedback, the injected model is
  consulted. Without a model the proposer returns nothing, which ends rounds.
- Modifiers: `+lint` (FVA-044) and `+retrieval` (FVA-061). `current+retrieval`
  is refused because retrieval changes proposal order.

Matched budgets: every arm receives the identical engine budget object, which
is validated, frozen and digested (`budget.sha256`). Charged compiler calls are
the engine's counter, which already includes every failed exploration call,
every rejected final call and both final calls. A `+lint` arm runs the engine
with `maxCompilerCalls - 2` so a repair fits inside the same total cap. The
runner throws if any row exceeds the cap. Token and time caps are the same for
every arm; wall time is reported but excluded from the deterministic digest.

Each row records charged calls split into exploration and final calls, model
tokens, steps, pruned branches, rejected final candidates and calls, the final
candidate list, the proof digest, the lint repair outcome, retrieval premise
IDs and an optional replay receipt. `paired` compares each arm with the first
arm per task (both, baseline only, treatment only, neither) with no
significance test. `runBudgetSweep` reruns everything at several caps so
solved counts can be read at equal total calls.

## FVA-044: one recognized-lint repair

Applies only when the engine's first final candidate rejected for
`rejected_warning` exists and the arm has `+lint`. The adapter reads the exact
source the engine compiled, checks its digest against the candidate record and
uses that attempt's diagnostics. Then:

1. Every warning must be either the already-permitted unused-variable lint or a
   recognized shape (`unused_simp_argument`, `unused_tactic`,
   `unreachable_tactic`). Any error or unrecognized warning means no repair.
2. The edit is deletion-only and located by the diagnostic span: remove one
   simp argument whose text equals the quoted name, or delete a whole tactic
   line whose text equals the span. Spans outside the proof body, mismatched
   text, multi-line spans, emptied blocks or an emptied proof are refused.
3. Bytes outside the proof body must be identical. The repaired body may not
   contain any identifier occurrence the original lacked, nor `set_option` or
   `linter`. The guard re-runs on the repaired source and the theorem,
   statement digest, imports, opens, heartbeats and validation policy must
   equal the original plan.
4. A digest of the dependencies (statement digest, imports, opens, heartbeats,
   policy, allowed axioms, pinned environment files and local model bytes) is
   taken before and after the two fresh checks. Any change rejects the repair.
5. The repaired proof is a new package: `packageId` is a digest of the
   dependency digest and the new source digest, and `supersedes` names the
   original package.

At most one repair is attempted per candidate lineage (`priorRepairs`). A
failed repaired check stops; there is no second attempt. Recognized message
shapes must be confirmed against native output from the pinned toolchain
before results of real Lean runs are interpreted. A wrong shape can waste the
two charged calls but cannot admit anything, because admission still goes
through the unchanged `assessFinal`.

## FVA-045: state reuse by job and import identity

`createSessionPool` is bound to one absolute project root. Partitions are keyed
by project, job, toolchain and an ordered import digest. A wrapper refuses a
request whose `projectRoot` differs (`cross_project_state`) or whose source
imports differ from the partition (`import_identity_mismatch`) before any
session is created or used. Sessions are closed by `pool.close()`.

Per partition the report logs cold calls, warm calls and failed calls
separately with their elapsed and import time, suspensions, worker
generations, and peak resident bytes when the backend reports them (otherwise
`memorySource: "unavailable"`). Cold is taken from `cacheHit` when present,
otherwise from a worker generation change. `--reuse suspend` exposes
`suspend()` so the engine releases the session before each final check, as in
production. `--reuse retain` omits it so warm state survives across tasks; final
checks are fresh processes either way.

`stateKey` digests the target, hypotheses (user name without hygiene suffix,
type and value), metavariable dependencies, options and opens. It is `certain`
only when metavariable dependencies are reported. Repeated keys are counted as
hints. Nothing prunes on them and nothing in admission reads them; tests check
that reuse mode never changes solved tasks, charged calls or proof digests.

## FVA-061: dependency-scoped lemma lookup

`scopeDeclarations` sees the transitive import closure of the problem's pinned
imports plus earlier declarations of the goal's own module. Excluded, with
counts: the goal itself, benchmark solutions (`role` or `solutionFor`),
held-out families, declarations at or after the goal position, unimported
modules, and malformed or duplicate entries. Fixture contexts cannot override
the problem's imports or theorem identity.

Two deterministic methods run on the same scope: exact matching up to variable
renaming (baseline) and ranked Jaccard overlap of non-variable tokens (top k,
ties by code-unit order). `verifyScope` is a separately written checker that
re-derives visibility from the raw index; a retriever throws on any violation
and the benchmark status becomes `INVALID`. The benchmark logs premise IDs,
hit and recall against gold premises (used only for scoring), comparisons,
token operations and wall time, and reports the additional cost of ranked
lookup. Retrieval proposals (`simp [name]`, `rw [name]`) must pass the guard
and then final admission like any other proposal. Model access is not part of
retrieval.

## Running a paired offline benchmark

From the repository root:

```sh
# Baseline current order against the deterministic prefix with scripted model fallback
node formal/scripts/lean-experiment.mjs --arms current,prefix --output /tmp/fva-paired.json

# All mechanisms, each compared with the baseline, with replay of solved proofs
node formal/scripts/lean-experiment.mjs --arms current,prefix,prefix+lint,prefix+retrieval --replay --output /tmp/fva-all.json

# Solved counts at equal total compiler calls
node formal/scripts/lean-experiment.mjs --arms current,prefix+lint --sweep 8,12,16,24

# Warm state retained across final checks, for cold/warm comparison
node formal/scripts/lean-experiment.mjs --arms current,prefix --reuse retain
```

Other options: `--prefix N`, `--max-compiler-calls N`, `--max-steps N`,
`--max-proposal-rounds N`, `--max-model-tokens N`, `--retrieval-k N`,
`--only ID` (repeatable). `--output` never overwrites. Progress goes to
stderr, a short summary to stdout, and the JSON report to `--output`.
`deterministicSha256` in the report is stable for identical inputs on any host.

## Tests

```sh
cd formal && node --test test/lean-experiment.test.mjs test/lean-experiment-lint.test.mjs \
  test/lean-experiment-reuse.test.mjs test/lean-experiment-retrieval.test.mjs
```

The suites need no Lean installation and no network. They cover matched caps,
counted failures, paired outcomes, sublemma routes at several caps, report
reproducibility, export and replay of repaired proofs, lint refusals
(unrecognized, mixed, errors, budget, repeat, span, statement, dependency
change), partition isolation, warm/cold logging, hint-only state keys, scope
exclusions with an independent verifier, and an import check that the
experiment code loads no network, provider, MCP or setup module.

## Limitations

- No real-Lean or live-model mode. Running these arms against real Lean needs
  a caller that passes `proposerForArm(...)` and a pool session wrapping
  `createLeanSession` to `solveTheorem`, plus real problem records and a
  declaration index extracted from the pinned environment. That wiring and the
  index extraction are not implemented here.
- The offline world understands only the source shapes the engine renders.
  Multi-line tactics and tactic sequences on one level are reported as errors.
- The engine has no hook between a lint-rejected final and its next proposal,
  so the repair runs after the engine returns and only for the first
  lint-rejected candidate. Moving it into `engine.mjs` is a separate change.
- Peak memory for real sessions is not measured; the pool records it only when
  a backend reports `peakRssBytes` or `residentBytes`.
- Retrieval scoring is token overlap, not unification or type-directed search.
- Replay in the runner uses a digest computed in-process, as in
  `replay-v2.mjs`, so it shows round-trip integrity and fresh acceptance, not
  provenance.
