<div align="center">

# Formal Verify Anything

### Find bugs in your code with proofs, not just tests.

**AI agents propose. Lean checks. The kernel decides.**

[![Lean proof integrity](https://github.com/allsmog/Formal-Verify-Anything/actions/workflows/formal.yml/badge.svg)](https://github.com/allsmog/Formal-Verify-Anything/actions/workflows/formal.yml)
[![Release](https://img.shields.io/github/v/release/allsmog/Formal-Verify-Anything?style=flat-square)](https://github.com/allsmog/Formal-Verify-Anything/releases)
[![Lean 4.24.0](https://img.shields.io/badge/Lean-4.24.0-0f4c81?style=flat-square)](lean-toolchain)
[![Mathlib pinned](https://img.shields.io/badge/Mathlib-pinned-5c4ee5?style=flat-square)](lake-manifest.json)
[![MIT license](https://img.shields.io/badge/license-MIT-f4c430?style=flat-square)](LICENSE)
[![GitHub Discussions](https://img.shields.io/github/discussions/allsmog/Formal-Verify-Anything?style=flat-square&label=discussions&color=2aa198)](https://github.com/allsmog/Formal-Verify-Anything/discussions)

**English** · [简体中文](i18n/README.zh-CN.md) · [日本語](i18n/README.ja.md) · [한국어](i18n/README.ko.md) · [Español](i18n/README.es.md) · [Deutsch](i18n/README.de.md)

**[Website](https://allsmog.github.io/Formal-Verify-Anything/) · [Guides](https://allsmog.github.io/Formal-Verify-Anything/guides/) · [Showcase](https://allsmog.github.io/Formal-Verify-Anything/showcase/) · [Discussions](https://github.com/allsmog/Formal-Verify-Anything/discussions)**

[n8n example](#n8n-example) · [Quick start](#quick-start) · [Use it with your agent](#use-it-with-your-agent) · [How it works](#how-it-works) · [Results](#results) · [Security examples](#security-examples)

<img src="assets/n8n-agent-run.gif" alt="Replay of a recorded run: an agent models n8n's concurrency queue in Lean, proves that it can exceed its limit, proves a one-line fix, and sees the same bug in the real code" width="1000" />

</div>

---

## n8n example

A Claude Code agent with the FVA tools and skill was given four files from
[n8n](https://github.com/n8n-io/n8n) and asked whether its concurrency queue
keeps its limit. In **8 minutes and for $1.39** it:

- found that removing a waiting job starts another one, even when no slot is free,
- proved that this can happen for **every** limit, not just in one test,
- proved that deleting one line fixes it without stalling the queue, and
- ran the real method code and saw the same numbers as the model.

[Read the full run](examples/agent-run-n8n-concurrency/README.md), with its
report, proofs and tool calls. FVA was not the first to find this bug: someone
had already reported it to n8n as
[#44720](https://github.com/n8n-io/n8n/issues/44720) on November 20, 2026. The
prompt did not mention the bug, and web search was off.

**What is proved:** Lean checks proofs about a *model* of your code, not the code
itself. A person still has to check that the model matches the source.

More from n8n: [a defensive run](examples/agent-run-n8n-path-util/README.md)
proves that its path-containment check is sound for every POSIX path and working
directory, and [a hand-written version](examples/n8n-concurrency/README.md)
models the same queue.

## What it does

FVA works in two ways. Your agent can use it to
[check code](#use-it-with-your-agent), as above. It can also search for proofs of
theorems that you state in Lean 4 and Mathlib.

An agent (Claude through the Claude Code CLI, or Codex through the Codex CLI) or a
deterministic tactic policy proposes proof
steps. Lean compiles every step and reports the new goals, failed branches roll
back to the exact parent plan, and a proof is accepted only after two fresh
compilations and a [separate kernel replay](formal/docs/kernel-replay.md) that never runs it. Every attempt, goal state and
receipt is saved, so you can see how each proof was found and check it yourself.

On a frozen 24-problem miniF2F holdout, the Codex agent solved **17/24** and the
deterministic baseline, a fixed list of simple tactics, **11/24**. Each method ran
once per theorem. The problems are public, so the model may have seen them in
training. Every accepted proof passed a kernel audit and an independent recompile.
See [Results](#results).

**The default solver is a deterministic tactic-search baseline.** It makes no
model calls. An explicit Claude or Codex CLI adapter, or a trusted local command, can supply
model-generated proposals with scoped goal context and compiler feedback; those
proposals receive the same validation. Deterministic scores and fixture tests
are never presented as measured model performance.

The search includes final-verification-aware repair and an optional persistent Lean
exploration worker. The repository holds a frozen 24-problem holdout comparison and
an audited atomic-token security model.

For a worked example that you can adapt, the [SQL injection example](examples/security/sqli/README.md)
models the query-building code of a small app and proves that the vulnerable model
admits an injection and the fixed model does not. A lexical check compares file
hashes, quoted lines and database calls with the source. A person must confirm that
the model matches the code. The example comes with a
[guide for your own repo](https://allsmog.github.io/Formal-Verify-Anything/guides/prove-no-sqli-in-your-repo/).

[Cite Formal Verify Anything](CITATION.cff)

## Security fix in 0.3.1

Versions up to 0.3.0 could report a false theorem as VERIFIED. A crafted proof or model
could run code while Lean checked it and print its own approval. In 0.3.1 a separate
process replays every proof and model through the kernel, and only its answer counts.
Update, then check older results again with `node formal/src/cli.mjs verify`. Details:
[Kernel replay](formal/docs/kernel-replay.md).

## Quick start

### Review a change offline

Change review is still a preview. Run it from the repository root with Node.js 22 or later.

```sh
node bin/fva.mjs demo queue
node bin/fva.mjs check examples/queue/edited --contract examples/queue/base
```

A queue can hold five jobs. Replacing the strict admission check with an inclusive check lets a sixth job start. The second command exits 1 and prints the counterexample. Widening the invariant to six leaves the original failure visible. The claim covers the atomic queue model only.

See [directory review and replay](formal/docs/review.md), [arithmetic controls](benchmarks/software/README.md), [contract changes and Lean statement checks](formal/docs/claim-review.md), [local Lean replay](formal/docs/lean-replay.md) and [agent tools](formal/docs/mcp-server.md#opt-in-offline-review).
Run `node bin/fva.mjs inspect-anneal formal/test/fixtures/anneal/receipt.json` for [experimental receipt inspection](formal/docs/anneal.md). Exit 2 means verification remains on hold. Invalid receipts exit 64.

### Lean proof search

Prerequisites: Node.js 22 or later, Git, and [elan](https://github.com/leanprover/elan).
The repository pins Lean 4.24.0 and an exact Mathlib commit.

```sh
git clone https://github.com/allsmog/Formal-Verify-Anything.git
cd Formal-Verify-Anything
node formal/src/cli.mjs prepare    # downloads Lean and the Mathlib cache (about 6 GB), then builds
node formal/src/cli.mjs doctor
node formal/src/cli.mjs solve benchmarks/tier1.json --id conjunction_commutation
```

The `formal/` runtime is plain JavaScript with no npm dependencies. `prepare` is the
only command that downloads anything. It runs `lake exe cache get` and `lake build`.
On Linux, also install `bubblewrap`: Lean runs in a sandbox and does not start
without one.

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

The plugin needs Node.js 22 or later, Git and [elan](https://github.com/leanprover/elan).
On first use, `fva_doctor` tells your agent the one `prepare` command to run. The
plugin keeps the build, your models, the receipts and the evidence ledger in
`~/.formal-verify-anything/workspace`, so a plugin update does not remove them.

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

The server gives your agent twelve tools:

| Tool | What it does |
| --- | --- |
| `fva_doctor` | Checks that Lean, Mathlib and the bridge are ready. |
| `fva_write_model` | Writes and builds a definitions-only Lean model of your code. Theorems, axioms, `sorry`, `#` commands and macros are refused. |
| `fva_read_model` | Reads a model back with its hash. |
| `fva_refute` | Tests a statement on generated values and returns the ones that break it. This is testing, so finding nothing proves nothing. |
| `fva_check` | Elaborates a partial proof and returns the open goals, or the errors by proof line. |
| `fva_solve` | Runs the built-in bounded search on easy goals. It can unfold the definitions of your model. |
| `fva_verify` | The final gate: two fresh compilations, then a separate process that replays the proof through the kernel and decides. Writes a receipt and can export it into your project. A counterexample receipt is marked as evidence about the model only. |
| `fva_cite_source` | Records that a real file holds a quote on given lines, and links model definitions to the source they model. |
| `fva_search_prior_art` | Searches advisories, changelogs or commit logs and records what was covered. |
| `fva_record_finding` | The filing gate. A finding cites sealed evidence IDs per claim; the gate decides whether it is a vulnerability, a hardening note, or not established, and whether it is ready to report. |
| `fva_record_review` | A reviewer's verdict on one claim. A contradiction blocks it. |
| `fva_ledger` | Verifies the evidence ledger or reads one record. |

One more check runs from a shell, because it runs your code: `cli.mjs test-model` gives
the Lean model and the real code the same inputs and compares the answers. See
[Test a model against the code](formal/docs/mcp-server.md#test-a-model-against-the-code).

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
run, each method got one bounded invocation per theorem under the same compiler
limits. Codex also had a limit of 60 seconds per request and 50,000 tokens per
theorem:

| Method | Solved (pass@1) | Compiler calls | Model tokens |
| --- | ---: | ---: | ---: |
| Codex CLI proposer | **17/24** (70.8%) | 97 | 471,764 reported |
| Deterministic policy | **11/24** (45.8%) | 979 | 0 |

Codex solved every theorem the deterministic policy solved, plus six more. On the
eleven theorems that both solved, Codex used 47 compiler calls and the policy 173.
Our 60-second request limit stopped four Codex invocations. They reported no token
usage, so the token total is a lower bound. The Codex CLI did not report which model
it used. One run on 24 public problems is a small sample. The [v2 report](benchmarks/v2/results.md) breaks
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
`file:line` sink provenance with `node formal/src/cli.mjs check-model`. That check
is lexical. It fails on database access that it cannot follow, unless the manifest
excludes it with a reason. It does not prove that an application is free of SQL
injection, and a person must confirm that the model matches the code. Custom
user models can be admitted explicitly with `--allow-model` after hash and
definition-only checks. These proofs establish properties of the extracted Lean
model; they do not verify the JavaScript runtime, database driver, or SQLite C
parser.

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
