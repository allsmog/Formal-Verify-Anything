# Live Lean proof search experiment

This experiment covers FVA-043, FVA-044, FVA-045 and FVA-061 (design section 08). It runs actual Lean on a small fixed set of safe arithmetic theorems. It is separate from the simulator in `formal/src/experiments/lean-experiment.mjs` and does not change it.

## Run

From the repository root:

```sh
node formal/scripts/lean-live.mjs --expect-lean 4.24.0
```

Options: `--budget N` (Lean calls per job and arm, default 8), `--timeout-ms N` (per process, default 20000), `--deadline-ms N` (whole run, default 600000), `--runner lake|lean` (default `lake`, which runs `lake env lean --json FILE`), `--lake PATH`, `--lean PATH`, `--phases arms,retrieval,reuse`, `--out FILE`, `--scratch DIR`, `--project-root DIR`.

The command prints a summary table and writes `evidence.json`. Every rendered `.lean` source stays in the scratch directory (a new temporary directory unless `--scratch` is given). Exit codes: 0 completed, 1 usage or internal error, 2 Lean could not be started, 3 version differs from `--expect-lean`.

## What is fixed

- Theorems, proposal lists, the deterministic prefix and the lemma theory are constants in `formal/src/experiments/live-lean-core.mjs`. The files import nothing beyond Lean core, so no Mathlib build is needed.
- One admission rule (`fva-lean-live-admission-v2`) for every arm: the process completes, no errors, no warnings, exit status 0, exactly one `#print axioms` report for the target and only `propext`, `Classical.choice` and `Quot.sound`.
- A candidate counts as solved only after two more fresh-process checks of the same source pass that rule. Failed exploratory checks, repair checks and both final checks are charged to the budget. Guard refusals (for example `sorry`, `native_decide`, `set_option`, comments, new declarations) cost no Lean call and are counted separately.
- No external proposer is used. Proposals come only from the fixed lists, the prefix and local lemma lookup.

## Phases

1. `arms` (FVA-043, FVA-044). For each theorem, three arms run with the same budget: `baseline` (current proposal order), `prefix` (`omega`, `decide`, `rfl`, then the current order without duplicates) and `baseline_lint_repair`. The arm order rotates per theorem so one arm does not always run on warmer file caches. The repair arm allows one deletion-only edit when every warning is the recognized unused simp argument lint. The edit removes that single argument from its simp list. The statement line, prelude and audit footer stay byte-identical, and the repaired source is checked with the same rule. Each repair records the superseded and new source digests.
2. `retrieval` (FVA-061). An ordered theory of lemmas and targets. A target may see only lemmas declared before it, and only those are rendered into its file. The last lemma would prove the last target but comes after it, so the run must not propose it. If it does, the run throws. The three arms are `tactics_only`, `deterministic_match` (exact abstracted goal shape) and `retrieval` (top-k shape bigram overlap). Lookup time and Lean calls are logged per target.
3. `reuse` (FVA-045). For each proof the baseline arm admitted, an exploratory check goes through a cache partitioned by project identity, job, toolchain, import digest, options and source digest. The first lookup is cold and calls Lean. The second is warm and does not. The two are logged separately. A lookup with another project identity is refused, and a separate project cache misses. Cached results are never used for admission.

## Evidence

`evidence.json` holds the pinned identity: toolchain file, the `lean --version` output from the invoked runner, and digests of `lake-manifest.json`, the lakefile and the resolved project root (stored only as a digest). It also holds per-arm summaries and one record per Lean process: phase, arm, job, kind, tactic, source file, source SHA-256, exit code, timeout flag, duration, parsed diagnostics and the admission decision.

## Tests

```sh
cd formal && node --test test/lean-live.test.mjs
cd formal && FVA_LEAN_LIVE=1 node --test test/lean-live.test.mjs   # also runs one real Lean case
```

The default tests use an offline fake executor. The live case needs `lake` on `PATH`. Set `FVA_LEAN_RUNNER=lean` to call `lean` directly.

## Limitations

- The fixture is tiny, with 7 theorems and 3 retrieval targets. Results show the mechanics work. They are not evidence about proof search in general.
- Lint recognition assumes the core `linter.unusedSimpArgs` message shape: header `This simp argument is unused:`, the argument on the next line and a note naming the option. If Lean 4.24.0 words it differently or does not emit it, no repair is attempted and the evidence shows `unrecognized_warning` or no warning. Confirm this against the native output in `evidence.json`.
- Reuse here caches exploratory results. It does not keep a live Lean session, and it does not measure peak memory.
- `lake env` resolves the workspace. If the Mathlib dependency is not already present, lake may try to fetch it. Use `--runner lean` with a toolchain `lean` on `PATH` to avoid that.
- Timing includes process start-up. Each check is a fresh process, so wall-clock comparisons mostly reflect call counts.
