# Kani provider (experimental)

The decoder and fixture CLI run offline without executing imported code.
The separate local benchmark in `formal/scripts/kani-live.mjs` uses Kani
0.68.0 standalone, CBMC 6.11.0, and nightly-2026-08-21 on Apple silicon.
All assessments remain experimental and ineligible for promotion.

Run `node formal/scripts/kani-live.mjs` at the repository root with the pinned
`kani-driver` and `rustc` on PATH, RUSTUP_TOOLCHAIN set to
`nightly-2026-08-21-aarch64-apple-darwin` and the driver libraries available.
Choose a private TMPDIR with executable storage. The script accepts no
external projects. It compiles five fixed harnesses in a disposable directory,
compares the native findings with exhaustive arithmetic enumeration and
replays the three witnesses against separate compiled Rust checks. It also
changes the optimization setting and checks that the old build identity is
stale. A successful experiment means the observed checks agreed.

Scope: FVA-040, 041, 042, 049, 050 and 052.

## Modules

| Path | Purpose |
|---|---|
| `src/providers/kani/types.mjs` | Fixed-width scalar types, little-endian bytes, Rust panic messages |
| `src/providers/kani/harness.mjs` | FVA-040 spec validation, typing and byte-reproducible Rust and Cargo generation |
| `src/providers/kani/decode.mjs` | FVA-041 strict bounded decoder for Kani text output and concrete playback |
| `src/providers/kani/evaluate.mjs` | Isolated replay evaluator over the typed fragment |
| `src/providers/kani/witness.mjs` | FVA-052 width-correct decoding of assignments into validated observations |
| `src/providers/kani/replay.mjs` | FVA-042 counterexample replay and run assessment |
| `src/providers/kani/oracle.mjs` | Finite oracle, a second evaluator with exhaustive enumeration |
| `src/providers/kani/compare.mjs` | FVA-050 side-by-side comparison of oracle, Kani and an Anneal record |
| `../workers/kani/record.mjs` | FVA-040 harness record and FVA-049 changed-build staleness |
| `../workers/kani/pilot.mjs` | FVA-049 unsigned clamp pilot |
| `../workers/kani/fixtures.mjs` | Built-in specs, example settings and the synthetic output builder |
| `../workers/kani/cli.mjs` | Offline CLI |

## Harness spec `fva.kani.harness/1` (FVA-040)

The spec is a closed JSON fragment. Unknown keys, operators, modes and types fail closed.

- Types: `u8` through `u128`, `i8` through `i128`, and `bool`. `usize` and `isize` are refused because their width depends on the target.
- Expressions: `{var}`, `{lit, type}` (typed decimal string), `add`, `sub` and `mul` with mode `plain`, `wrapping` or `saturating`, plus `div`, `rem`, `min`, `max`, `cast` (integer to integer), `eq`, `ne`, `lt`, `le`, `gt`, `ge`, `and`, `or`, `not` and `if`. Operands of one operation must have one type. There are no implicit conversions.
- Limits: 8 parameters, 16 assumptions, 256 nodes, depth 32, unwind 1 to 1000.
- Settings (all required, none floating): `kaniVersion` (exact x.y.z), `rustToolchain` (`nightly-YYYY-MM-DD`), `target`, `edition`, `features` (sorted, unique), `overflow` (`panic` or `wrap`), `panicStrategy` and `optLevel`.

The generator writes `src/lib.rs` and `Cargo.toml` deterministically. The spec digest
is SHA-256 over RFC 8785 canonical JSON of the normalized spec, so key order does not
matter but every semantic setting does. `src/lib.rs` depends only on the function and
harness. A changed build therefore keeps byte-identical source. The harness declares
each input with `kani::any()`, applies `kani::assume`, records reachability with
`kani::cover!(true, "fva:reachable:<subject>")` and asserts the property with message
`fva:property:<subject>`. `<subject>` is the SHA-256 of the canonical function and harness.
Kani prints both messages back, so a transcript names the subject it was produced from.

`recordHarness` returns `fva.kani.harness-record/1` with input widths, signedness and
ranges, unwind bound, rendered assumptions and property, settings, file digests, the
check messages and panic checks a run must report, and a planned argv. The argv is marked `reviewed: false` and has not been checked against a
pinned Kani version. `overflow: wrap` carries the blocker `overflow-flag-unmapped`,
because Kani checks overflow by default and the matching flag has not been reviewed.

## Decoder (FVA-041)

`decodeKaniOutput(bytesOrText, { harness })` returns one of these outcomes:

| Outcome | Rule |
|---|---|
| `bounded-success` | Exactly one expected harness, one RESULTS and SUMMARY block, consistent counts and verdict, reachability cover `SATISFIED`, property `SUCCESS`, no failure, no unwind failure |
| `failure-reported` | At least one non-unwind check `FAILURE`. This is a counterexample candidate that still needs replay |
| `unwind-failure` | An unwinding assertion failed and nothing else did. **Never a success** |
| `vacuous` | Reachability cover unsatisfiable or unreachable, or the property is unreachable |
| `unknown` | Anything else, with reasons |

Inputs that decode as `unknown` include:
- Output over 4 MiB, malformed UTF-8, NUL bytes, or control and bidi characters. ANSI colour (SGR) sequences are stripped; other escape sequences are refused.
- A missing or repeated harness line, or a harness mismatch.
- Unrecognized lines inside RESULTS, duplicate or unknown statuses, or broken check numbering.
- Summary counts that disagree with the checks.
- A verdict that contradicts the checks, or a completion line that contradicts the verdict.
- Any `UNDETERMINED` check.
- A missing or repeated property or cover check, or a property and cover check that name different subjects.

The native dialect distinguishes a coverage example from the failing
assertion. Only one unambiguous assertion playback can become a witness.
Each vector holds at most 16 bytes. A comment must be followed by a value.

## Replay (FVA-042) and witnesses (FVA-052)

`assessKaniRun({ spec, run: { specSha256, argv, settings, exitCode, output } })` first compares
the run's settings field by field with the recorded settings. Any difference gives
`settings-mismatch` and the output is not read. A contradictory exit code gives `unknown`.

A transcript that decodes must also belong to this spec. Each of these gives `unknown`:

| Reason | Meaning |
|---|---|
| `transcript-not-bound-to-spec` | The check messages carry no subject digest. This covers every transcript captured before the digest was added, including the captures in `test/fixtures/kani-native`. They remain readable as history. Run Kani again on the current generated source to get a result |
| `transcript-subject-mismatch` | The transcript names another function or harness |
| `run-spec-digest-missing`, `run-spec-digest-mismatch` | `specSha256` is absent, or names other settings or another subject |
| `run-argv-missing`, `run-argv-not-accepted` | `argv` is absent, or is not exactly one of the reviewed command lines (`acceptedArgv`). An extra flag could disable a default check |
| `expected-check-missing:<function>:<kind>` | An overflow, zero-divisor or signed-division check that the spec requires is not in the output |
| `property-ignores-result` | The property never reads `result`, so it says nothing about the function |
| `dialect-not-native` | The output has no Kani version banner. Only offline tests and the demo admit the documented shape, through an explicit option that marks the assessment `synthetic: true` |

`specSha256`, `argv` and `settings` are statements by whoever recorded the run. They catch
mixed-up files, not a forged transcript.

Replay re-evaluates the recorded fragment in an isolated BigInt evaluator.
- It never compiles, loads, imports or executes the generated Rust or any user module.
- Evaluation is left to right with short-circuit `&&` and `||` and lazy `if`.
- `plain` overflow panics or wraps according to the recorded `overflow` setting.
- Division by zero, `MIN / -1` and `MIN % -1` always panic.

`counterexample-replayed` requires all of the following:
- width-correct decoding,
- every assumption holding,
- a failure whose kind (property assertion, or a specific arithmetic panic) Kani reported for this harness.

The resulting claim states that the compiled binary was not executed.

Width rules for an observation:
- Playback byte vectors must have exactly the declared byte width. They are decoded as two's complement only when the declared type is signed.
- A producer comment such as `// 255` must equal the decoded value under the declared type. For an `i8` it would have to be `-1`, so a misreading is rejected.
- SMT-style constants (`#x..`, `#b..`, `(_ bvN W)`) must have exactly the declared width. Unsized decimals are refused.
- Every value must re-encode to the identical bytes.

A decoded observation becomes a `witness` only if the original predicate holds on it:
every assumption is true and the property fails or panics.

## Finite oracle and comparison (FVA-050)

`runFiniteOracle` enumerates a bounded domain exhaustively. The default limit is 2^20 points and the hard limit is 2^22. The order is lexicographic with the first parameter outermost, so the first witness is stable. The oracle compiles the AST into closures and wraps with `BigInt.asIntN` and `BigInt.asUintN`. It is written separately from the replay evaluator, and a test compares the two at every point of four specs in both overflow modes. This diversity reduces shared mistakes, but it is not an independent verification.

Regression targets from the design (Section 10), reproduced by tests:

| Fixture | Result |
|---|---|
| `midpoint-wrapping` | 32,896 admitted pairs, 16,384 failures, first `(1, 255)` giving 0 vs 128 |
| `midpoint-widened` | 0 failures of 32,896 |
| `midpoint-plain` | 16,384 `add-overflow` panics |
| `clamp-i8-cap100` / `clamp-i8-cap99` | 0 of 256, and 28 of 256 first at 100 (99 vs 100) |

`compareCommonDomain({ spec, kani, anneal, restrict })` reports the oracle, Kani and Anneal
columns side by side. Each column states its semantics and coverage, and the oracle column
gives its denominators. Agreement is computed per pair:
- Kani against the oracle: `agree`, `agree-on-restricted-domain`, `disagree`, `witness-outside-domain`, `different-subject`, `not-comparable` or `not-run`.
- Anneal against the oracle: `agree-on-domain`, `disagree`, `consistent-rejection`, `rejection-without-oracle-failure`, `unsupported`, `different-subject` or `not-run`.

The comparison also lists unsupported cases and coverage notes. The Anneal input is a closed
`fva.anneal.comparison-input/1` record bound to the spec digest. A record that is not
supported must document its blocker. Qualification is passed through separately and never combined.

## Pilot (FVA-049)

`runClampPilot()` uses `clamp-u8-cap100` and records its exact supported inputs (`x: u8 in [0, 255]`, 256 points). It then changes one build setting (target by default) with byte-identical source, and requires the result to be `stale` first. Without a supported Anneal record for the same subject, the pilot reports `expansion: stopped` with the Anneal blocker.

## CLI

```sh
node workers/kani/cli.mjs fixtures
node workers/kani/cli.mjs record builtin:midpoint-wrapping
node workers/kani/cli.mjs emit builtin:midpoint-wrapping src/lib.rs
node workers/kani/cli.mjs decode spec.json kani-output.txt
node workers/kani/cli.mjs assess spec.json run.json kani-output.txt
node workers/kani/cli.mjs witness spec.json model.json
node workers/kani/cli.mjs oracle builtin:midpoint-wrapping --range a=0:10
node workers/kani/cli.mjs compare spec.json --run run.json --output kani-output.txt --anneal anneal.json
node workers/kani/cli.mjs pilot
node workers/kani/cli.mjs demo
```

`run.json` holds `specSha256`, `argv`, `settings` and `exitCode`. `record` prints the first
three (`argv` under `plan`). A standalone run of a spec without features may instead use
`["kani-driver", "lib.rs", "-Z", "concrete-playback", "--concrete-playback", "print"]`.

Files are opened with `O_NOFOLLOW`, must be regular files and are size-capped. JSON is strict
(duplicate keys rejected). Output is JSON on stdout. Input errors exit with code 2.

## Tests

```sh
cd formal && node --test test/kani*.test.mjs
```

## Limitations

- A property that reads `result` can still be trivial, such as `result == result`. The check for `result` is a floor, not a review of the property.
- The live script was last run before the subject digest was added. No capture of a digest-bound transcript is retained. Tests derive one from the older captures and label it as derived.
- Live checks cover the standalone 0.68.0 transcript dialect on macOS arm64. Cargo mode and other platforms need separate validation.
- Arithmetic check descriptions are matched against Rust panic messages. A Kani version that words overflow checks differently yields `failure-kind-not-reported-by-kani`, not a false replay.
- `EXAMPLE_SETTINGS` are fixture values, not a reviewed provisioning lock.
- Replay agrees with the recorded semantic profile, not with a compiled binary. Executing the binary under matching flags needs a separate supervised worker.
- FVA-052 lives under `providers/kani/witness.mjs`, not the `providers/smt/` path named in the register. It can move once an SMT provider exists.
- The FVA-049 Anneal side is consumed as a record only. This checkout does not establish Anneal support for input-dependent Rust.
