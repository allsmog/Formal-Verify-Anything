# Matched 50

Can three independent verification paths establish the same four input/output pairs for each of 50 programs? Do they refuse the same faulty variants? The benchmark gives each tool the property and a proof strategy. It measures checking supplied claims. It does not measure autonomous bug discovery, specification generation, or open-ended proof search.

## Results from December 19, 2026 UTC

All 300 outcomes matched the predeclared expectations. Each verifier accepted all 50 originals and accepted zero faulty variants. No cases were skipped. This corpus did not separate the tools on correctness. See the [per-trial results and digests](results.csv).

| Path | Originals accepted | Mutants refused | Median original | Median mutant |
|---|---:|---:|---:|---:|
| [FVA model](https://github.com/allsmog/Formal-Verify-Anything/actions/runs/50425810927) | 50/50 | 50/50 | 2.94 s | 1.47 s |
| [Anneal](https://github.com/allsmog/Formal-Verify-Anything/actions/runs/50425712952) | 50/50 | 50/50 | 17.91 s | 5.28 s |
| [Rattle](https://github.com/allsmog/Formal-Verify-Anything/actions/runs/50449242763) | 50/50 | 50/50 | 7.36 s | 6.04 s |

FVA had the shortest measured check time. Its proof covers a mathematical model. Anneal additionally checks captured Rust intermediate code and replays evidence. Rattle processes a source contract with its own compiler. These timings cannot establish a like-for-like speedup. The separate [stage 2 compiler build](https://github.com/allsmog/Formal-Verify-Anything/actions/runs/50425018503) took about 3 hours 46 minutes. An earlier harness run expected a single logic file and stopped before any candidate. The scored run checked the completed cache directory and used the same compiler.

Every original agreed with the reference on all 3,276,800 compiled Rust evaluations. The 50 mutants disagreed on 993,242 of their 3,276,800 evaluations. All 100 finite FVA vectors matched the corresponding Rust output digests, including the faulty variants.

| Group (10 pairs each) | Mutant mismatches out of 40 selected inputs | Mutant mismatches out of 655,360 byte pairs |
|---|---:|---:|
| Arithmetic | 19 | 336,668 |
| Bounds | 15 | 254,306 |
| Parsing | 19 | 158,096 |
| State transitions | 15 | 42,256 |
| Policy | 18 | 201,916 |
| Total | 86 | 993,242 |

Four edits changed only one byte pair each. These were `ascii_casefold`, `locked_login`, `maintenance_window` and `queue_admit`. The selected grids contain those inputs. This explains how the small proofs could catch rare differences. It also limits what the perfect score predicts for unseen defects.

For a stronger comparison, freeze the specifications and input selection before generating new mutants. Include loops, actual slices and multi-function calls. Score unsupported features, failed proof search and concrete counterexamples separately. For FVA, the most useful engineering test is whether an independent source check catches a correct model paired with a different implementation.

## Corpus

[Cases](cases.py) contains five groups of ten scalar programs. They cover arithmetic, bounds and allocation rules, byte parsing, state changes and policy decisions. Each has a Python reference function, a separate candidate expression and one deliberate edit. Every variant uses the original expected outputs. For example, `slice_fits` checks if a slice ends within 64 bytes. Its mutant changes `<=` to `<` and fails when offset 60 plus length 4 equals 64.

- Each function takes two Booleans selecting two values per operand. The four rows are false/false, false/true, true/false and true/true. Each result is an unsigned 64-bit integer. The chosen grid exposes each mutation by design.
- One hundred distinct wrappers cover 50 originals and 50 controls. The min and max cases have opposite mutations, so their expressions recur across variants with different grids.
- [The generator](generate.py) emits a common expression as Rust, an annotated Rattle function, a Lean natural-number expression and a typed FVA expression. A per-case truth table comes from the reference function.
- [The wide check](wide.py) separately compiles the kernels with overflow checks. It executes both bytes over the full 256 by 256 grid and compares each output with the reference. The Rust wrapper is checked against the four selected entries. An independent pass through FVA's finite evaluator compares the SHA-256 of the entire output stream in x-major order as little-endian 16-bit words. Values outside that range fail the check.

The bounds cases compute scalar decisions. They do not access memory. There are no pointers, loops in the functions under proof, shared state, external calls or production repositories. The byte sweep is exhaustive testing of these kernels. The proofs cover only the four selected inputs per program.

## Interpreting each result

| Path | What counts as a success on an original | What counts as an expected failure on a mutant |
|---|---|---|
| [FVA](fva.mjs) | Lean 4.24.0 accepts the generated Nat theorem twice in fresh checks, each bound to the statement | The bound theorem fails with a false proposition from `decide` |
| [Standalone Anneal](anneal/) | Direct `cargo-anneal verify` on captured Rust MIR, then receipt and artifact inspection, including kernel replay | Inspection agrees with an audit failure at the execution equality for `Spec.answer` |
| [Standalone Rattle](rattle/run.py) | The contract, theorem and typing stages complete for the annotated function | The theorem stage leaves a return obligation open |

An open obligation alone does not prove a bug. The compiled Rust run supplies a concrete mismatch for every mutant. Crashes, missing records, timeouts and unrelated proof failures fail the comparison. FVA uses its Lean admission and typed evaluation APIs directly. It does not ask the standalone tools for its answers. FVA's finite evaluator runs without the Kani binary, and the Lean theorem proves a model. The Rust correspondence check is empirical. Anneal's proof is about the captured body and the supplied postcondition. Rattle checks a library function with its own front end. The benchmark never links a verified executable.

Timings are single-run observations in milliseconds. FVA measures the prover checks, Anneal measures verification and inspection, and Rattle measures the per-candidate stages after core preparation. The runners and included work differ. None includes toolchain bootstrap, generation, the full byte sweep or queue time.

## Reproduce

Run from the repository root with Python 3.10 or newer, Rust with edition 2024, Node 24 and the pinned Lean toolchain. Use a new output directory on a volume with space for build products. Python assertions must be enabled.

```sh
set -eu
: "${OUT:?set OUT to an empty scratch directory}"
mkdir -p "$OUT"
python3 -B matched50/test_suite.py
python3 -B matched50/wide.py "$OUT/wide"
python3 -B matched50/generate.py "$OUT/data" --export
cp "$OUT/wide/rust.json" "$OUT/data/"
node matched50/fva.mjs "$OUT/data" finite > "$OUT/finite.log"
lake build FormalVerify.Bridge
node matched50/fva.mjs "$OUT/data" lean > "$OUT/lean.log"
```

The native jobs need fresh x86-64 Linux runners. The workflow files pin inputs and describe the precise commands. Use disposable machines for privileged setup.

- [Model job](../.github/workflows/matched-models.yml) runs both FVA checks.
- [Anneal jobs](../.github/workflows/matched-native.yml) use [this source revision](https://github.com/google/anneal/tree/5dfc2027737adab6685d99bdaa37ea2b63fb5503) and its pinned toolchain. Five shards cover ten pairs each. Each verification uses a read-only input and a new output directory inside the offline execution environment.
- [Compiler job](../.github/workflows/matched-compiler.yml) builds [this Rattle revision](https://github.com/anthropics/rattle/tree/3237c1496bb7566637d2bacf51c67d8c984d4e56) through stage 2, the first full compiler with a prover. Later optimization and compiler self-comparison stages are omitted. The compiler itself is trusted. [Contract job](../.github/workflows/matched-rattle.yml) checks the pinned compiler digest before use. To rebuild after cache expiry, update the run ID, attempt and SHA-256 from the new compiler job. The upstream bootstrap can take hours.

To regenerate the CSV, save plain job logs from the model job, all five native shards and the contract job. `gh run view RUN_ID --log` includes all shards. Use one copy of each result. The summarizer checks coverage, exact source and specification hashes, statuses, replay counts, timing presence and agreement with the local Rust vectors. It consumes log records, so it is a consistency check. It does not replay proofs.

```sh
python3 -B matched50/summarize.py "$OUT/wide/rust.json" "$OUT/results.csv" \
  "$OUT/models.log" "$OUT/native.log" "$OUT/contracts.log"
```
