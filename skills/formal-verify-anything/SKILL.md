---
name: formal-verify-anything
description: Formally verify a claim about real code with Lean 4 through the Formal Verify Anything (FVA) MCP tools. Model a component (a queue, a limiter, a state machine, an access check, a token flow) as definitions-only Lean, state the properties it must keep, prove them or prove a concrete counterexample, check the counterexample against the real code, and prove the fix. Use when someone asks to verify, prove, or formally check code, to hunt a logic bug in stateful code, or to show that a fix is correct. Skip it for style review, performance work, or claims that a test run settles.
metadata:
  version: "1"
---

# Formal Verify Anything

You are the prover. FVA gives you Lean 4 and Mathlib as a checker, and Lean
decides. A claim is proved only when `fva_verify` returns `VERIFIED`. Report
every other result as unproved, never as true or false.

## Tools

| Tool | Use |
| --- | --- |
| `fva_doctor` | Once per session. If it reports `NOT_READY`, show the user each remedy. The Mathlib cache is a large download, so ask before you run it. |
| `fva_write_model` | Write or replace a definitions-only model. It builds the model and returns Lean's messages. |
| `fva_read_model` | Read a model back, with its hash. |
| `fva_check` | Your interactive loop. Send the theorem and a partial proof. You get `OPEN` with the remaining goals, `CLOSED`, or `ERROR` with messages located by proof line. Send an empty proof to see the first goal. |
| `fva_solve` | The built-in bounded search. It finds easy proofs, such as concrete computations, at no model cost. |
| `fva_verify` | The final gate: two fresh compilations and a kernel axiom audit. It writes a receipt. Pass `exportDir` to copy the proof, receipt and model into the user's project. |

A problem is `{ id, statement, imports, opens }`. The statement is the full
declaration through its type, without `:=`. `id` is the theorem name.

## Workflow

### 1. Pick a target and its claims

Choose one component with state and a rule it must keep. Good targets are
counters and limits, queues and schedulers, caches, retry and backoff logic,
token and session lifecycles, permission checks, and parsers with a clear
contract. Read the code, its tests and its callers.

Write down each claim in one sentence before you model anything. Take claims
from the names, comments, docs and tests, for example "never more than `limit`
executions run" or "a reset token works only once". Look at the tests: a test
that asserts strange behavior can hide a bug.

### 2. Model the code faithfully

Call `fva_write_model` with one model for each component.

- Put the definitions in `namespace FormalVerify.Models.<Name>`.
- Write one Lean function for each method. Keep its branches and the order of
  its updates the same as in the code. Give each definition a doc comment that
  names the source file and the lines that it models.
- Model the stored fields as a `structure`. When a claim is about something the
  code does not store, such as the number of running jobs, add it as a ghost
  field and say so in its doc comment.
- Add an inductive `Step` relation with one constructor for each call that a
  caller can make. Put caller preconditions on the constructors, for example
  "only a running job calls `release`".
- Add `Reachable` from the initial state through any number of steps.
- Add a `Call` type and a `runCalls` function, so you can evaluate a concrete
  sequence of calls.
- When you have a fix, add it as a second variant of the same model, so the
  same theorems cover both versions.

Models cannot contain theorems, `sorry`, axioms, `#` commands, macros or
`set_option`. Proofs go in proof tasks, where the final gate audits them.

### 3. State the properties

Write each claim as a theorem about the model:

- **Safety:** `∀ q, Reachable ... q → property q`. Prove a stronger invariant
  first if the property alone is not inductive.
- **A concrete bug:** `(runCalls v [calls...] initial).field = value`. Lean
  computes this, so `rfl` or `decide` usually proves it.
- **A reachable bad state:** `∃ q, Reachable ... q ∧ ¬ property q`.
- **No vacuous fix:** a fix that refuses all work also keeps a limit. Prove a
  progress property as well, such as "no job waits while a slot is free".

Check your hypotheses. A theorem whose hypotheses cannot all hold proves
nothing. Prove one witness where it helps.

### 4. Prove

1. Try `fva_solve` first. It often proves concrete computations.
2. Call `fva_check` with an empty proof to see the goal. Build the proof one
   tactic at a time and read the goals after each step.
3. For safety, use `induction reach with` and then `cases step with`. Take the
   constructor names from your model; read it again if you are not sure.
4. When a case fails, read the goal. It shows you either a missing invariant
   or a real counterexample. Strengthen the invariant, or build the
   counterexample as a concrete call sequence.
5. Call `fva_verify` on each finished proof with `exportDir` set to a directory
   in the user's project, for example `<project>/formal-verification/<target>`.

Proof text rules: one tactic per line, no comments, no `#`, and no `def`,
`theorem` or `set_option`. Put a helper lemma inside the proof with `have`.

Useful tactics: `unfold f`, `simp only [f]`, `dsimp only` (to reduce record
fields), `split`, `cases h : q.field with`, `omega` (with `push_cast` for
`Int` and `Nat` casts), `simp_all`, `decide`, `rfl`, `refine ⟨_, ?_, ?_⟩`,
`exact .step (...) (.ctor ...)` to build a reachable witness.

### 5. Confirm a counterexample against the real code

The model can be wrong. Before you report a bug, run the real code on the same
call sequence: an existing unit test, a new test, or a small harness. Report the
bug only if the real code behaves as the model predicts. Say how you checked.

### 6. Report

Write `REPORT.md` next to the exported receipts. Include:

- A table with one row for each theorem: name, claim in plain words, and
  status (`VERIFIED`, or `UNPROVED` with the last error or open goal).
- The model, with each definition mapped to its source lines.
- The bug, if any: the call sequence, what the model predicts, what the real
  code did, and the fix.
- Limits: what the model leaves out, and its assumptions, such as "each method
  runs atomically on the Node.js event loop".
- The trust statement: Lean checked the proofs about the model, and a person
  must still review that the model matches the code.

## Honesty rules

- Never call a claim proved without a `VERIFIED` receipt.
- A search that runs out of budget, or a proof you could not find, shows nothing
  about whether the claim is true.
- Do not weaken a theorem to make it pass without saying so in the report.
- Do not edit a model after a proof to make the code look correct. If the model
  was wrong, fix it, verify again and say what changed.
