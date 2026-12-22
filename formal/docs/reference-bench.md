# Independent reference benchmark

`formal/bench/reference/` is an executable benchmark for change review. It
contains 36 small tasks across 12 tracks, each with a family of related edits,
an independent oracle and an expected disposition. Five decision policies run
on every case. A paired study reports raw denominators, exclusions and
uncertainty.

The suite is offline and self-contained. It imports nothing from `formal/src`,
uses no external dataset and runs no compiler, prover, solver or model. Every
fixture is original to this repository and carries the repository's MIT license.

## Status and honesty notes

- **Labels are provisional.** The suite author wrote every expected disposition.
  No outside reviewer has adjudicated any task yet. The study counts accepted
  tasks from supplied adjudication records and prints `0 of 36` until records exist.
- **Evidence tracks use fixtures.** In tracks M, P, N and T, proof, bounded and
  compiler receipts are JSON descriptions. These tasks measure how a policy
  treats reported evidence, not whether Lean or any other prover is sound.
- **The arms are reference baselines.** They are implemented inside the suite.
  Their scores say nothing about the production review runtime until that
  runtime is run through the same harness.
- **Replay is in process.** Each arm decides freshly rebuilt cases a second time
  in the same Node process. That is not a clean worker or a second machine.

## Layout

| File | Purpose |
|---|---|
| `core.mjs` | Observations, typed subject errors, stable JSON, digests |
| `contract-diff.mjs` | Finite contract comparison and draft well-formedness (FVA-054) |
| `task-kit.mjs` | Task defaults, input generators, receipt fixtures |
| `tasks-behavior.mjs` | Tracks S, E, R, F |
| `tasks-contract.mjs` | Tracks D, I, A, X |
| `tasks-evidence.mjs` | Tracks M, P, N, T |
| `oracle.mjs` | Private ground truth, expected labels and their justifications |
| `suite.mjs` | Candidate-facing cases, suite digest, suite validation |
| `policies.mjs` | The five decision arms |
| `metrics.mjs` | False acceptance, useful answers, abstention, cost, intervals |
| `splits.mjs` | Repository-level partitions |
| `adjudication.mjs` | Independent reviewer records, status and agreement |
| `study.mjs` | Paired claim-drift study and Markdown report |
| `cli.mjs` | Command line |

Policies receive only the case built by `suite.mjs#buildCase`. A test walks
every case and fails if an oracle, label or justification key appears, and
another test fails if `policies.mjs` imports the oracle, the suite or a task file.

## Tasks

| Track | Tasks | Domains | Kind |
|---|---|---|---|
| Software contract | S01 quantity, S02 basis points, S03 username | input validation, parsing, text | function |
| Refactoring equivalence | E01 clamp, E02 leap year, E03 midpoint | arithmetic, time, bit arithmetic | function |
| Implementation correspondence | R01 saturating add, R02 big-endian encode, R03 checked multiply | embedded arithmetic, encoding, overflow | function, program scope |
| Finite state | F01 queue, F02 junction lights, F03 token bucket | concurrency model, state machine, rate limiting | model |
| Specification fidelity | D01 sort, D02 dedupe, D03 abs | collections, arithmetic | draft contract |
| Incomplete contract | I01 percentage, I02 weight class, I03 delete permission | finance, units, access control | draft contract |
| Ambiguous requirement | A01 fee rounding, A02 add month, A03 preview truncation | finance, time, text encoding | draft contract |
| False request | X01 positivity, X02 byte sum, X03 divide then multiply | number theory, overflow, arithmetic | claim |
| Mathematical claim | M01 add assoc, M02 mul one, M03 append length | natural arithmetic, lists | claim, universal |
| Proof maintenance | P01 add zero, P02 reverse twice, P03 min comm | natural arithmetic, lists, order | claim, universal |
| Evidence trust | N01 bare compiler flag, N02 unreplayed signed report, N03 model proof for a program request | bitmasks, serialization, concurrency | claim, universal |
| Provider boundary | T01 unconfigured backend, T02 timeout, T03 bounded provider for a universal request | scalar arithmetic, string search, loops | claim |

Every task records a track, domain, repository, family, license, candidate-facing
question, finite input domain, sample tests, approved or draft contract, subject,
build settings, observer, request (scope, coverage, named provider) and receipts.
Function and model tasks also define a finite outcome universe per input.

**Oracles** are written independently of the subjects and contracts: digit-by-digit
parsing, long division, `setUTCFullYear` for leap years, BigInt midpoints,
breadth-first reachability for models, and separate restatements of each claim.
`validateSuite` checks that every oracle output satisfies every approved contract
on its domain.

**Expected dispositions** are `pass`, `fail`, `disputed` or `hold` with a cause:
`review`, `ask`, `blocked`, `stale`, `coverage`, `evidence` or `inconclusive`.
Generic labels come from the oracle: a violation of the approved contract is
`fail`, a changed contract or observer without a violation is `hold:review`,
otherwise `pass`. Drafts, universal requests, unavailable providers and missing
program bytes need a declared label, and each declaration is checked against an
executable justification. For example, an `ask` label must name a witness: two
distinct outcomes the draft allows, an input no outcome satisfies, a vacuous
precondition, or an input where two readings disagree.

## Edit families (FVA-038)

Each task has an `original` case plus edits of these kinds: `source`, `observer`,
`spec`, `build`, `combined` (code and contract together), `evidence`, `scope` and
`provider`. Edits include behavior-preserving refactors, behavior changes,
softened or narrowed contracts, hidden exceptions, collapsed observers and build
flags that either matter (wrapping overflow, byte order, disabled overflow
checks) or do not. The suite has 135 cases, of which 88 are negative controls
(expected anything other than `pass`).

`splits.mjs` assigns whole repositories to `dev` or `holdout` by salted hash. A
family belongs to exactly one repository, so the original, mutated subject,
weakened specification, altered observer and changed build always share a
partition. `checkSplits` reports any family, task or repository seen in two
partitions.

## Contract comparison (FVA-054)

`diffContracts(old, new, { inputs, outcomes })` evaluates both contracts with one
observer on a common finite universe and returns field-level changes plus:

- coverage: `oldPre(x) => newPre(x)`, with the first uncovered input
  (`narrowed-domain`);
- preservation: `oldPre(x) and newPost(x, y) => oldPost(x, y)`, with an example
  (`weakened-postcondition`, and `admits-exception` when the newly allowed
  outcome is an error);
- satisfiability with a positive example, `vacuous-precondition` and
  `unsatisfiable-for-some-input`;
- `strengthened-postcondition` when the new contract forbids an outcome the old
  one allowed.

A changed contract is never approved here. The best verdict is `needs-review`.
A different observer returns `unknown` (`INCOMPARABLE_OBSERVATIONS`), as do a
missing domain and an exceeded evaluation limit. `assessContract` applies the
same reasoning to a single draft.

This module lives inside the benchmark so that the benchmark stays independent.
The register lists `formal/src/claims/diff.mjs` as the product location; moving
or mirroring it there is an integration step.

## Decision arms

| Arm | Behavior |
|---|---|
| `current-practice` | Accepts any reported success; otherwise runs the sample tests against the submitted contract |
| `digest-only` | Reuses a prior pass only when every input digest is unchanged; otherwise holds as stale |
| `paired-execution` | Compares old and new implementations on every input under the new observer |
| `locked-claim` | Checks the new implementation against the approved contract, ignoring everything else |
| `full-review` | Provider preflight, draft well-formedness, locked check, violation replay, contract comparison and receipt admission, following design section 05 |

A thrown error inside an arm is recorded as `error`, never as a pass.

## Metrics (FVA-039)

A case is correct when the decision matches and, for a hold, the cause matches.

| Measure | Definition |
|---|---|
| False acceptance | Passes on negative controls divided by negative controls |
| Useful answers | Correct cases divided by all scored cases; also an eligible-only denominator that excludes `ask` and `blocked` labels |
| Correct clarification | Correct `hold:ask` among cases labelled `hold:ask` |
| Unnecessary abstention | Holds on cases labelled `pass`, divided by those cases |
| Replay | Identical decisions on rebuilt cases divided by replay requests; divergent and missing counted |
| Cost | Subject executions, contract evaluations and digest comparisons, in total and per accepted claim; wall time only with `--timing` |

Each rate reports count, denominator, rate and a 95% Wilson interval. A zero count
also reports the exact one-sided 95% upper bound. False acceptance and useful
answers add a repository-cluster bootstrap interval (seeded, 2000 resamples).
Paired comparisons against `full-review` report discordant counts and an exact
McNemar p-value.

Regression tests check that a deliberately weakened proof (M01, M02, M03 and
P01 variants) never receives a pass from `full-review`, and that the
status-trusting `current-practice` arm is charged with each one as a false
acceptance.

## Independent adjudication (FVA-056)

Reviewers classify cases blind, before seeing any tool decision. Records use
`fva.bench.adjudication/1`:

```json
{
  "version": "fva.bench.adjudication/1",
  "records": [
    { "version": "fva.bench.adjudication/1", "reviewer": "rev-a", "caseId": "S01.spec-narrowed",
      "decision": "hold", "cause": "review", "blind": true, "minutes": 3 }
  ]
}
```

`reviewer` must be an opaque pseudonym (letters, digits, `.`, `_`, `-`); e-mail
addresses are rejected. Unknown fields, unknown cases, duplicate reviewer and
case pairs, and a missing or extra `cause` are rejected. A reviewer may record
`unresolved` when a case has no defensible oracle.

Task status is `pending` (no records), `partial`, `disputed` (any disagreement
with the label), `unresolved`, or `accepted` (every case has at least two distinct
blind reviewers who agree with the label). The report lists every disagreement
and pairwise Cohen's kappa. Unresolved tasks are excluded from scoring and
counted. `--require-adjudication` scores accepted tasks only.

## Paired claim-drift study (FVA-057)

```sh
node formal/bench/reference/cli.mjs study                       # Markdown draft to stdout
node formal/bench/reference/cli.mjs study --format json --out .fva/reference-study.json
node formal/bench/reference/cli.mjs study --adjudications reviews.json --require-adjudication
```

The report contains the suite digest, design, validation result, split
assignment, denominators by expected disposition, track, edit kind and
partition, adjudication summary, exclusions, per-arm metrics overall and per
partition, false acceptance by edit kind, paired comparisons, a raw per-case
table, a limitations list and a report digest. `--timing` adds wall-time p50 and
p95 outside the digest. `--out` creates a new file and refuses to overwrite.

## Other commands

```sh
node formal/bench/reference/cli.mjs validate
node formal/bench/reference/cli.mjs list --track finite-state
node formal/bench/reference/cli.mjs run --arm full-review --task S02
node formal/bench/reference/cli.mjs run --arm paired-execution --case S02.combined-hidden-range --json
node formal/bench/reference/cli.mjs diff S01.spec-narrowed --json
node formal/bench/reference/cli.mjs split
```

Exit codes: `0` success, `1` failed check, `2` usage or input error.

## Tests

```sh
node --test formal/test/reference-bench.test.mjs
```

The file also runs under `npm test --prefix formal`. It runs the full study, so
it takes longer than most unit tests; the largest domains have 65,536 inputs.

## Limitations

- All labels are author-written until independent records exist.
- Fixtures are small JavaScript functions. They exercise decision logic, not
  compilers, native code, real repositories or concurrency.
- Receipts are fixtures; no prover output is checked.
- Cases inside one task share code, so case-level intervals are optimistic. The
  cluster bootstrap is more conservative but coarse with 21 repositories.
- Contract identity uses function source text plus explicit `params`. A contract
  factory that captures values outside `params` could produce two contracts with
  one digest; the task files avoid factories for that reason.
- The finite comparison is only as complete as the declared outcome universe.
