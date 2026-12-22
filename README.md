<div align="center">

# Formal Verify Anything

### Agent-driven proof search for Lean 4 and Mathlib.

**AI agents propose. Lean checks. The kernel decides.**

[![Lean proof integrity](https://github.com/allsmog/Formal-Verify-Anything/actions/workflows/formal.yml/badge.svg)](https://github.com/allsmog/Formal-Verify-Anything/actions/workflows/formal.yml)
[![Release](https://img.shields.io/github/v/release/allsmog/Formal-Verify-Anything?style=flat-square)](https://github.com/allsmog/Formal-Verify-Anything/releases)
[![Lean 4.24.0](https://img.shields.io/badge/Lean-4.24.0-0f4c81?style=flat-square)](lean-toolchain)
[![Mathlib pinned](https://img.shields.io/badge/Mathlib-pinned-5c4ee5?style=flat-square)](lake-manifest.json)
[![MIT license](https://img.shields.io/badge/license-MIT-f4c430?style=flat-square)](LICENSE)
[![GitHub Discussions](https://img.shields.io/github/discussions/allsmog/Formal-Verify-Anything?style=flat-square&label=discussions&color=2aa198)](https://github.com/allsmog/Formal-Verify-Anything/discussions)

**English** · [简体中文](i18n/README.zh-CN.md) · [日本語](i18n/README.ja.md) · [한국어](i18n/README.ko.md) · [Español](i18n/README.es.md) · [Deutsch](i18n/README.de.md)

**[Website](https://allsmog.github.io/Formal-Verify-Anything/) · [Guides](https://allsmog.github.io/Formal-Verify-Anything/guides/) · [Showcase](https://allsmog.github.io/Formal-Verify-Anything/showcase/) · [Discussions](https://github.com/allsmog/Formal-Verify-Anything/discussions)**

[Quick start](#quick-start) · [Use it with your agent](#use-it-with-your-agent) · [How it works](#how-it-works) · [Results](#results) · [Security examples](#security-examples)

<img src="assets/social-preview.png" alt="Formal Verify Anything: an AI agent proposes proof steps into a proof tree, failed branches are pruned, and accepted proofs pass the Lean kernel" width="1000" />

</div>

---

State a theorem in Lean. Let an AI agent search for the proof. Keep only what the
Lean kernel accepts.

An agent (Claude through the Claude Code CLI, or Codex through the Codex CLI) or a
deterministic tactic policy proposes proof
steps. Lean compiles every step and reports the new goals, failed branches roll
back to the exact parent plan, and a proof is accepted only after two fresh
compilations and a [separate kernel replay](formal/docs/kernel-replay.md) that never
runs it. Every attempt, goal state and
receipt is saved, so you can see how each proof was found and check it yourself.

On a frozen 24-problem miniF2F holdout, the Codex agent solved **17/24** and the
deterministic baseline **11/24**. Every accepted proof passed a kernel audit and
an independent recompile. See [Results](#results).

**The default solver is a deterministic tactic-search baseline.** It makes no
model calls. An explicit Claude or Codex CLI adapter, or a trusted local command, can supply
model-generated proposals with scoped goal context and compiler feedback; those
proposals receive the same validation. Deterministic scores and fixture tests
are never presented as measured model performance.

Version 0.2 includes final-verification-aware repair, an optional persistent Lean
exploration worker, a frozen 24-problem holdout comparison, and an audited
atomic-token security model.

It can also check code. The [SQL injection example](examples/security/sqli/README.md)
models the query-building code of a small app, checks that model against the
source line by line, proves that the vulnerable version admits an injection and
the fixed version does not, and comes with a
[guide for your own repo](https://allsmog.github.io/Formal-Verify-Anything/guides/prove-no-sqli-in-your-repo/).

[Cite Formal Verify Anything](CITATION.cff)

## Security fix in 0.3.1

Versions up to 0.3.0 could report a false theorem as VERIFIED. A crafted proof or model
could run code while Lean checked it and print its own approval. In 0.3.1 a separate
process replays every proof and model through the kernel, and only its answer counts.
Update, then check older results again with `node formal/src/cli.mjs verify`. Details:
[Kernel replay](formal/docs/kernel-replay.md).

## Quick start

Prerequisites: Node.js 22 or later, Git, and [elan](https://github.com/leanprover/elan).
The repository pins Lean 4.24.0 and an exact Mathlib commit.

```sh
git clone https://github.com/allsmog/Formal-Verify-Anything.git
cd Formal-Verify-Anything
npm ci --prefix formal
lake exe cache get
lake build
node formal/src/cli.mjs doctor
node formal/src/cli.mjs solve benchmarks/tier1.json --id conjunction_commutation
```

The `formal/` runtime is plain JavaScript with no npm dependencies. On Linux, also
install `bubblewrap`: Lean runs in a sandbox and does not start without one.

## Use it with your agent

FVA plugs into the agent you already use, as an MCP server plus a skill. Your
agent is the prover: it reads your code, writes a Lean model of it, states the
properties, and builds the proofs. FVA's tools let Lean check each step, and
only the final gate can call a proof verified. No extra model account is needed.

**Claude Code plugin:**

```text
/plugin marketplace add allsmog/Formal-Verify-Anything
/plugin install formal-verify-anything --marketplace allsmog/Formal-Verify-Anything
```

**Or from a checkout** (Claude Code, Codex, or any MCP client), after the
[Quick start](#quick-start) build:

```sh
node formal/src/cli.mjs setup --agent claude          # prints the plan
node formal/src/cli.mjs setup --agent claude --apply  # registers the server and installs the skill
```

Then restart your agent and ask, from your own project:

```text
Use Formal Verify Anything to check that src/queue.ts never runs more jobs than
its limit. Prove it, or find a counterexample and confirm it against the real code.
```

The server gives your agent eleven tools:

| Tool | What it does |
| --- | --- |
| `fva_doctor` | Checks that Lean, Mathlib and the bridge are ready. |
| `fva_write_model` | Writes and builds a definitions-only Lean model of your code. Theorems, axioms, `sorry`, `#` commands and macros are refused. |
| `fva_read_model` | Reads a model back with its hash. |
| `fva_check` | Elaborates a partial proof and returns the open goals, or the errors by proof line. |
| `fva_solve` | Runs the built-in bounded search on easy goals. |
| `fva_verify` | The final gate: two fresh compilations, then a separate process that replays the proof through the kernel and decides. Writes a receipt and can export it into your project. A counterexample receipt is marked as evidence about the model only. |
| `fva_cite_source` | Records that a real file holds a quote on given lines, and links model definitions to the source they model. |
| `fva_search_prior_art` | Searches advisories, changelogs or commit logs and records what was covered. |
| `fva_record_finding` | The filing gate. A finding cites sealed evidence IDs per claim; the gate decides whether it is a vulnerability, a hardening note, or not established, and whether it is ready to report. |
| `fva_record_review` | A reviewer's verdict on one claim. A contradiction blocks it. |
| `fva_ledger` | Verifies the evidence ledger or reads one record. |

The [skill](skills/formal-verify-anything/SKILL.md) teaches the workflow: model
each method faithfully, state safety and counterexample theorems, prove them,
confirm a counterexample against the real code, prove the fix, and write a
report. Its [security mode](skills/formal-verify-anything/security.md) adds a
threat model and the filing gate before any finding leaves the project. The [MCP guide](formal/docs/mcp-server.md) covers manual registration.

### Model proposers inside the search loop

The bounded search can also ask a model for each step. Pass `--proposer claude`
(a Claude Code login or `ANTHROPIC_API_KEY`) or `--proposer codex` (a ChatGPT
login or an OpenAI API key). Any other model can plug in through
`--proposer-command`, a local program that reads one JSON request on stdin and
returns proposals; see [formal/README.md](formal/README.md). Whatever proposes
the steps, only proofs that pass Lean and the kernel audit are accepted.

## How it works

1. Locks the original theorem declaration, imports, and statement hash.
2. Asks Lean to report the current target, hypotheses, dependent lets, universe
   parameters, and goal structure.
3. Sends only that local context to a proposal policy. Proposals can use tactics,
   case/induction splits, or a structured `have` sublemma with a continuation.
4. Replays each branch in a fresh file containing the original theorem. Failed
   branches restore the exact parent plan; every attempt retains its source,
   diagnostics, exit code, elapsed time, and evidence digest.
5. Shares compiler-call, proposal-step, depth, heartbeat, model-token, and wall-time
   budgets across the entire recursion tree.
6. Emits a solved proof only after two fresh standalone compiler invocations
   succeed and a third process, which never runs the proof, replays its exported
   terms through the kernel and finds the original statement and allowed axioms.

If final verification rejects a locally closed proof, search resumes with the
remaining shared budget and compiler feedback. It can repair an earlier sibling
or change a decomposition. `--compiler worker` reuses imported libraries during
exploration, while both final checks still run in fresh Lean processes.

Intermediate probes intentionally fail with a private sentinel after reporting
their goals. An elaborator-observed state is not a solved theorem. Earlier
compiler errors invalidate a probe even if later error recovery reports no goals.

The final gate rejects `sorry`, `admit`, new `axiom` declarations, lexical escapes,
arbitrary elaborator commands, and compiler-trust shortcuts. It checks the
transitive proof dependencies and permits only Lean's usual foundational axioms:
`propext`, `Classical.choice`, and `Quot.sound`.
`verify` accepts linter notes and deprecation warnings and lists them in the
receipt; `sorry` and unknown warnings are rejections. The search and the recorded
benchmarks permit only the exact unused-variable linter warning.

## Results

```sh
# Meaningful unit and real Lean integration checks
FVA_INTEGRATION=1 npm test --prefix formal

# Frozen 24-problem v2 evaluation, with a real provider-availability preflight
node benchmarks/v2/run.mjs --provider both --compiler worker

# Diagnostic v1 reruns never overwrite the published v1 results
node benchmarks/run.mjs --only mathd_algebra_142
```

[benchmarks/results.md](benchmarks/results.md) contains the measured outcomes,
budget, per-theorem compiler calls and recursion depth, failures, and links to
every generated proof and attempt. The twelve miniF2F test statements were
selected by filename before any solver runs. Every selected failure remains in
the denominator. See [benchmark provenance](benchmarks/README.md).

The canonical **v1** baseline accepted **5/5 foundational theorems and 8/12 miniF2F
problems: 13/17 overall (76.5%)**. It made **414 compiler calls**, reached recursion
depth **8**, and used **0 model tokens**. All four failures exhausted the
compiler-call budget.

The [v2 evaluation](benchmarks/v2/README.md) uses eight algebra, eight number-theory
and eight induction statements, disjoint from those twelve miniF2F items. Its
selection and exact declarations were frozen before any v2 search. In the paired
run, each method got one bounded invocation per theorem under the same limits:

| Method | Solved (pass@1) | Compiler calls | Model tokens |
| --- | ---: | ---: | ---: |
| Codex CLI proposer | **17/24** (70.8%) | 97 | 471,764 reported |
| Deterministic policy | **11/24** (45.8%) | 979 | 0 |

Codex solved every theorem the deterministic policy solved, plus six more. Four
Codex invocations ended in provider timeouts that reported no token usage, so
the token total is a lower bound. The [v2 report](benchmarks/v2/results.md) breaks
results down by algebra, number theory, and induction, and links every proof and
trace. A blocked provider preflight would be reported separately and never
converted into a model score.

Here `pass@1` means one invocation of the **whole bounded search policy** per
theorem. It includes that invocation's internal backtracking. First-candidate
success is reported separately. Exhausting the search does not show that the
theorem is false or unprovable.

CI requires the canonical report and all seventeen expected IDs, then recompiles
every recorded successful proof. To run the same integrity gate locally:

```sh
node formal/scripts/recheck.mjs
```

## Select a proposer or compiler

```sh
# Claude: an existing Claude Code login or ANTHROPIC_API_KEY is required
node formal/src/cli.mjs doctor --proposer claude
node formal/src/cli.mjs solve benchmarks/tier1.json \
  --id conjunction_commutation --proposer claude --compiler worker

# Codex: existing Codex authentication (ChatGPT login or API key) is required
node formal/src/cli.mjs doctor --proposer codex
node formal/src/cli.mjs solve benchmarks/tier1.json \
  --id conjunction_commutation --proposer codex --compiler worker \
  --model-token-budget 50000

# Deterministic worker mode requires no model account
node formal/src/cli.mjs solve benchmarks/tier1.json --compiler worker
```

The CLI supports a trusted local command that receives one scoped JSON request
on stdin and returns proposals plus measured token usage. It is launched with an
argument vector, without a shell. See [formal/README.md](formal/README.md) for the
protocol, command-line options, and independent proof verification.
The [Claude adapter](formal/docs/claude-proposer.md) and the
[Codex adapter](formal/docs/codex-proposer.md) record actual provider usage,
malformed responses and unavailable usage without inventing zero-cost requests.
The token allowance is an admission threshold, not a provider billing cap.
The [worker guide](formal/docs/persistent-worker.md) documents cache isolation,
resource ownership and complete-workflow measurements.

No original benchmark proof bodies are available to the policy. Imports of
`MiniF2F` modules are forbidden, preventing accidental reuse of benchmark answers
or admitted declarations.

## Security examples

[![Recorded Lean 4 proof trace for at-most-once token authorization](assets/guided-proof-trace.gif)](examples/security/runs/2026-11-25T17-51-49-617Z-guided-demo/results.md)

This guided run verifies a property of an abstract token model using a supplied proof strategy. [Read the trace and proof](examples/security/runs/2026-11-25T17-51-49-617Z-guided-demo/results.md).

[The atomic-token example](examples/security/README.md) defines a fresh/spent
state machine with authorized consumption and denied self-loops. Its four
audited proofs establish conservation across finite traces, at-most-once
success, refusal of reuse after consumption, and impossibility of two successes.
Separate problem manifests import only definitions, so a proof-search run cannot
reuse the example's completed proof module. The claims concern this abstract
atomic model; they do not establish correctness of a Rust implementation or
exactly-once network delivery.

[The SQL injection example](examples/security/sqli/README.md) models a small
Node.js and SQLite store using [FormalVerify/Security/Sql.lean](FormalVerify/Security/Sql.lean)
and [FormalVerify/Examples/SqliModel.lean](FormalVerify/Examples/SqliModel.lean).
It pairs a vulnerable interpolated query with a fixed parameterized and
allowlisted query, proves a kernel-checked counterexample for the vulnerable
version and a universal no-injection theorem for the fixed version, and checks
`file:line` sink provenance with `node formal/src/cli.mjs check-model`. Custom
user models can be admitted explicitly with `--allow-model` after hash and
definition-only checks. These proofs establish properties of the extracted Lean
model; they do not verify the JavaScript runtime, database driver, or SQLite C
parser.

## n8n example

**[An agent run](examples/agent-run-n8n-concurrency/README.md):** Claude Code with
only the FVA tools and skill got the unfixed n8n queue code and a one-line
question. In 8 minutes and for $1.39 it found the bug, proved it for every limit,
proved the fix, and confirmed the bug against the real TypeScript. All five
proofs pass an independent recheck.

**[A defensive run](examples/agent-run-n8n-path-util/README.md):** an agent proved
that n8n's path-containment check, which its file-access restrictions use, is
sound for every path and working directory. It also proved that an allowed path
of `/` blocks every file, and proved a one-line change exact for all inputs.

[The hand-written n8n ConcurrencyQueue example](examples/n8n-concurrency/README.md) models the
queue that caps concurrent production executions in the n8n workflow engine. The
proofs show that the shipped `remove()` can run more executions than the limit.
They also prove that a one-line fix keeps `running ≤ limit` in every reachable
state, without stalling the queue.

## Scope and limits

This is a working bounded proof-search system, not a guarantee that arbitrary
Lean theorems will be solved. The generic policy is deliberately small. Case
goals coupled by shared metavariables can make a proposed bullet layout stale;
the runner conservatively rejects those branches. Context retains all visible
local hypotheses and their dependencies; it does not guess which mathematical
premises are dispensable.

Lean, pinned Mathlib artifacts, the observation bridge, and the configured local
proposer command belong to the trusted computing environment. Lean runs proofs and
models in an operating-system sandbox on macOS and Linux, and does not start
without one unless you set `FVA_ALLOW_UNSANDBOXED=1`. The proposer command is not
sandboxed. See [Kernel replay](formal/docs/kernel-replay.md) for the exact limits. Process-group timeout handling is tested on Linux and
macOS; Windows process-family cleanup has not been validated.

## Layout and licenses

- [formal/](formal/): the JavaScript orchestration, proposers and CLI.
- [FormalVerify/Bridge.lean](FormalVerify/Bridge.lean): Lean goal observations and the in-process audit.
- [FormalVerify/Export.lean](FormalVerify/Export.lean) and [FormalVerify/Checker.lean](FormalVerify/Checker.lean): the proof export and the separate checker that decides.
- [benchmarks/](benchmarks/): the v1 and v2 suites, protocols, results and full run traces.
- [examples/security/](examples/security/): the atomic-token model and its proof tasks.
- [examples/n8n-concurrency/](examples/n8n-concurrency/): the n8n ConcurrencyQueue model, its proofs and proof tasks.
- [site/](site/): sources for the [website](https://allsmog.github.io/Formal-Verify-Anything/); `node site/build.mjs` writes the published pages to `docs/`.
- [i18n/](i18n/): translations of this README.
- [SECURITY.md](SECURITY.md): how to report a vulnerability and what the runner does not protect against.
- [LICENSE](LICENSE): MIT. Benchmark statements keep their miniF2F notices in
  [benchmarks/licenses/](benchmarks/licenses/).
