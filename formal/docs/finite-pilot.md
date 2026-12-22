# Finite protocol and certificate pilot

Status: experimental. This covers register rows FVA-051, FVA-053, FVA-054 and FVA-055.
Nothing here is in the supported provider set. Every result says which semantics it used
and what it does not cover.

The pilot is offline and deterministic. It does not invoke TLC, Quint, cvc5, Carcara or any
other native tool, and it does not download anything. Native qualification is a separate
step (see [Native qualification](#native-qualification)).

## Run it

```sh
node formal/src/experiments/finite/run.mjs            # JSON summary on stdout
node formal/src/experiments/finite/run.mjs --out DIR  # also write TLA+ exports per case
```

The exit code is 0 when every expression claim reaches its expected status, 1 otherwise, and
64 for a usage error.

Tests:

```sh
cd formal
node --test --test-concurrency=1 test/finite-pilot*.test.mjs
```

## Files

| File | Purpose |
|---|---|
| `src/experiments/finite/retry.mjs` | Retry model, FIFO explorer, independent enumeration, trace and lasso replay, two fairness algorithms |
| `src/experiments/finite/tla-export.mjs` | TLA+ module and TLC config export, strict read-back, survival check |
| `src/experiments/finite/lia.mjs` | Linear integer formula reader, strict proof checker, box oracle, certificate status ladder |
| `src/experiments/finite/fm-prover.mjs` | Untrusted Fourier-Motzkin proof generator |
| `src/experiments/finite/expr.mjs` | `integer-exact/1` expression fragment, lowering, oracle, claim pipeline |
| `src/experiments/finite/contract-diff.mjs` | Finite pre/post comparison over a shared universe |
| `src/experiments/finite/fixtures.mjs` | Benign offline fixtures |
| `src/experiments/finite/run.mjs` | Runnable summary |
| `src/experiments/finite/shape.mjs` | Closed-object validation helpers |

## FVA-053 retry protocol

### Model `fva.pilot.retry/1`

```json
{ "version": "fva.pilot.retry/1", "dedup": "volatile" | "durable",
  "filter": null | { "maxApplied": 0..64 },
  "fairness": [ { "action": "deliver" | "restart", "kind": "weak" | "strong" } ],
  "checkDeadlock": false }
```

The property is a separate record, `fva.pilot.retry-property/1`, with either
`{ "kind": "safety", "maxApplied": n }` (always `applied <= n`) or
`{ "kind": "liveness", "minApplied": n }` (eventually `applied >= n`).

State is `applied` (how many times the side effect ran) and `seen` (whether the
deduplication memory holds the message id). The initial state is `applied = 0, seen = false`.

| Action | Enabled | Effect |
|---|---|---|
| `deliver` | always (the sender retries without bound) | if `seen`, unchanged; else `applied + 1`, `seen = true` |
| `restart` | always | volatile: `seen = false`; durable: unchanged |

Durability is an assumption of the durable variant, not a result. The model has one message,
one handler and one memory.

### Filter semantics

A successor outside the filter is recorded as a filtered edge. It is checked against the
safety invariant (so a violation one step past the filter is still reported) but it is never
added to the state set or expanded. Any filtered edge sets `coverage: "filtered"` and
`scope: "filtered-instance"`. An established result with `coverage: "complete"` is the only
complete-instance claim. These semantics are this pilot's own. Whether TLC's `CONSTRAINT`
treats excluded states the same way has not been qualified here.

Liveness under a filter that removes any edge from the non-goal region is `inconclusive`
with `FILTER_TRUNCATES_BEHAVIORS`, because truncation can make a behavior look stuck.

### Fairness semantics

Fairness is used only by `checkLiveness`. Safety results always carry `liveness: "not-checked"`;
no liveness verdict is inferred from a safety run.

- Every state has an implicit stuttering self-loop (TLA+ `[Next]_vars`).
- Action A is *enabled* at s only when A changes s (`ENABLED <<A>>_vars`). A step that leaves
  the state unchanged, such as `deliver` when `seen`, is a stutter and does not count as taking A.
- Weak fairness of A: a behavior is unfair if A is eventually always enabled and never taken.
- Strong fairness of A: a behavior is unfair if A is enabled infinitely often and taken only
  finitely often.

`checkLiveness` explores only the non-goal region, then looks for a fair strongly connected
set in it. Two independent algorithms must agree:

1. `findFairComponent`: SCC decomposition with Streett-style refinement (remove states where a
   failing action is enabled and recurse).
2. `fairSubsetSearch`: tries every nonempty subset of the region (at most 20 states, default
   limit 16) and checks strong connectivity and fairness directly.

A refutation also needs a lasso (prefix plus cycle) that replays step by step with the second
successor implementation, never reaches the goal and satisfies every fairness condition on the
cycle. Disagreement or a failed replay yields `inconclusive`.

### Independent checks

- Safety refutation: the trace replays from the initial state with a second successor function
  over string keys. Intermediate states must satisfy the invariant and lie inside the filter;
  the final state must violate the invariant.
- Safety establishment: a certificate (`fva.pilot.retry-certificate/1`) lists states,
  transitions, filtered edges, coverage and edge count. It is compared with a fixpoint
  enumeration of an explicit bounded universe. A missing, extra or swapped edge is rejected
  even when the edge count matches. An unfiltered model that reaches the universe bound is
  refused (`UNIVERSE_BOUND_REACHED`).

### Expected outcomes (regression targets)

| Case | Result |
|---|---|
| durable, `applied <= 1` | established, 2 states, 4 transitions, complete |
| volatile, `applied <= 1` | refuted by `deliver, restart, deliver` |
| volatile, filter 2, `applied <= 3` | established for the filtered instance: 5 states, 9 transitions, 1 filtered edge |
| volatile, filter 2, `applied <= 2` | refuted at `applied = 3`, one step outside the filter |
| durable, eventually `applied >= 1`, no fairness | refuted by stuttering at the initial state |
| durable, eventually `applied >= 1`, WF(deliver) | established |
| durable, eventually `applied >= 1`, WF(restart) only | refuted: durable restart is a stutter |
| volatile, eventually `applied >= 2`, WF(deliver) | refuted: stalls at `applied = 1, seen = true` |
| volatile, eventually `applied >= 2`, WF(deliver) and WF(restart) | established: fair crashes force a duplicate |

### TLA+ export

`exportTla(model, property)` returns `{ tla, cfg, manifest }` for module `FvaRetry`. Constants
(`Durable`, `FilterMax`, `SafetyMax` or `GoalMin`) are assigned in the config. Fairness is the
`Fairness` conjunct of `Spec`, written as `WF_vars(A)` or `SF_vars(A)`. A filter is exported as
`CONSTRAINT StateFilter`. The deadlock option is `CHECK_DEADLOCK`. Both files carry the model
digest and the manifest carries SHA-256 digests of the exact bytes. Output is printable ASCII.

`verifyExportSurvival(model, property, exported)` reads the export back with a parser that
accepts only the exporter's own subset, reconstructs the model, regenerates the text and
compares bytes. It reports `FAIRNESS_CHANGED`, `FAIRNESS_MISSING`, `FILTER_CHANGED`,
`FILTER_INCONSISTENT`, `DEDUP_CHANGED`, `DEADLOCK_OPTION_CHANGED`, `PROPERTY_CHANGED`,
`TEXT_MISMATCH` or a parse error such as `UNRECOGNIZED_CONFIG_LINE` (for example `SYMMETRY`).

The export has not been run with TLC in this pilot. Quint export is not implemented.

## FVA-051 linear arithmetic certificates

### Formula `fva.pilot.lia-formula/1`

```json
{ "version": "fva.pilot.lia-formula/1", "vars": ["x", "y"],
  "atoms": [ { "op": "le" | "lt" | "ge" | "gt" | "eq", "terms": { "x": "2" }, "bound": "-1" } ] }
```

Integers are decimal strings (at most 256 bits). Zero coefficients, `-0`, undeclared variables
and unknown fields are rejected. Atoms normalize to `sum <= bound` with integer semantics:
`lt` subtracts one, `ge` and `gt` negate, `eq` yields its `le` side then its `ge` side.

### Proof `fva.pilot.lia-proof/1`

| Rule | Fields | Check |
|---|---|---|
| `assume` | `index`, `conclusion` | conclusion equals normalized atom `index` |
| `combine` | `premises: [{step, coeff}]`, `conclusion` | positive integer multipliers; conclusion equals the exact sum |
| `tighten` | `premise`, `conclusion` | divide by the coefficient gcd, floor the bound |
| `contradiction` | `premise` | premise has no variables and a negative bound; must be last |

The checker rejects, with a stable code and path: any other rule (`UNSUPPORTED_RULE`, for
example `lia_generic`, `hole`, `trust`), any `skipped`, `admitted`, `trusted`, `hole`,
`sorry` or `unchecked` marker (`SKIPPED_STEP`), a missing or forward premise
(`MISSING_PREMISE`), a stated conclusion that differs from the recomputed one
(`CONCLUSION_MISMATCH`), a non-positive multiplier, a step after the contradiction and a proof
without one. `checkProof` never throws.

`fm-prover.mjs` generates proofs by Fourier-Motzkin elimination with tightening. It is
untrusted: every proof goes through `checkProof`. `no-certificate` is not a satisfiability
result. `searchBox` is an independent oracle that enumerates an integer box; a checked
refutation must have no model in any box.

### Certificate status ladder

`certificateStatus(internal, native, pin)` returns:

- `blocked`: the internal check failed, or a native record reports unsupported rules, skipped
  steps, non-strict mode, a non-valid outcome or no proof and problem digests.
- `pilot-checked` means the internal checker accepted. An imported result that
  names the wrong proof or problem is blocked even when the checker pin matches.
  A matching public pin and matching subjects still cannot authenticate a native run.
  This interface never issues certificate status.

## FVA-055 pure expression fragment

Fragment `integer-exact/1`: named integer inputs with declared closed ranges (at most four
inputs, magnitude at most 2^20, at most 200,000 domain points); integer nodes `const`, `var`,
`add`, `sub`, `neg`, `scale` (constant factor); boolean nodes `true`, `and`, `le`, `lt`, `ge`,
`gt`, `eq`. Arithmetic is exact over mathematical integers with no widths and no wrapping.
Every other node, including `mul`, `div`, `mod`, `or`, `not`, `ite`, shifts, calls and wrapping
operators, fails closed with `UNSUPPORTED_OPERATOR` and the path of the node. A boolean node in
integer position (or the reverse) is `TYPE_ERROR`.

A claim `fva.pilot.expr-claim/1` states: for every input in the domain, `pre` implies `post`.
`checkClaim`:

1. Lowers each comparison to a linear atom and builds one refutation obligation per negated
   `post` conjunct (two for `eq`), including the domain bounds and `pre`.
2. Runs the untrusted prover and the strict checker on each obligation.
3. Evaluates the source tree directly over the whole domain, compares every lowered atom with
   its source comparison at every point and searches every obligation over the domain box.

Statuses: `admitted` (every obligation checked, zero violations, zero translator mismatches,
satisfiable precondition), `refuted` (first violating input, confirmed against the source),
`vacuous` (including a postcondition with nothing to prove), `inconclusive` (no checked certificate), `disputed` (oracle and certificate disagree
or the translator mismatches), `unsupported`. Admitted claims carry
`certificate.status = "pilot-checked"` and apply only to the stated fragment and domain. No
claim is transferred to Rust, Lean or any other source automatically.

## FVA-054 finite contract comparison

Contract `fva.pilot.finite-contract/1` has `question`, `semantics` (`integer-exact/1`),
`observer` (`int-or-error/1`), `vars` (its own domain), `pre`, `result` range, `ok` (a
predicate over inputs and `result`, or `null`), `errors` (`[{code, when}]`) and `assumptions`
(an unordered set of strings).

`compareContracts(old, new)` builds a common universe from the union of both input boxes, both
result ranges and both error code sets, and enumerates it in a fixed order so the first example
is stable. Findings carry a count and one concrete example:

| Kind | Severity | Meaning |
|---|---|---|
| `NARROWED_DOMAIN` | blocking | an old input lies outside the new domain |
| `STRONGER_PRECONDITION` | blocking | an old input fails the new `pre` |
| `HIDDEN_EXCEPTION` | blocking | the new contract permits an error the old one did not |
| `WEAKER_RESULT` | blocking | the new contract permits an ok value the old one did not |
| `VACUOUS` | blocking | no input and outcome satisfy the new contract |
| `UNREALIZABLE_POSTCONDITION` | review | a precondition input has no permitted outcome |
| `ERROR_CASE_REMOVED` | review | an error the old contract permitted is now forbidden |
| `ASSUMPTION_ADDED` | review | a new free-text assumption |

Preservation is checked where both preconditions hold; inputs dropped by the new precondition
are reported by the coverage findings instead. The result always has `autoApprove: false`. Any
change, including a wording-only edit, gives `decision: "review-required"` and a field-level
diff in stable path order. Different observers, renamed inputs or a universe over two million
pairs give `status: "unknown"` with `blocking: true`. Termination is not compared.

## Native qualification

Kept separate on purpose. Before any of this leaves experimental status, a maintainer would
need to locate and pin TLC or Quint and a proof checker, run the exported files and recorded
proofs with those exact binaries, compare state counts, traces and verdicts with this pilot's
results, and record that as a `fva.pilot.native-check/1` record or an equivalent receipt.
None of that has been done.

## Limitations

- One message, one handler, one memory. No network loss, reordering, acknowledgements or
  bounded retry budgets.
- Fairness is per action. No fairness over parameterized action instances and no symmetry.
- The LIA checker covers conjunctions only. No disjunctions, no quantifiers, no Alethe input.
  The prover is incomplete for integers (no dark shadow or branching).
- The expression fragment has no widths. Fixed-width or wrapping semantics are unsupported, not
  approximated.
- Contract comparison is finite and exhaustive only within its size limit, uses one observer
  and does not compare termination or resource use.
- No result here has been reviewed by an outside party or replayed with a native tool.

## Independent retry check

The optional script `node formal/scripts/check-retry-tlc.mjs /path/to/tla2tools.jar`
checks only the five built-in retry cases. Use a trusted Java installation and
a temporary directory outside the checkout. It requires the
[1.8.0 release asset](https://github.com/tlaplus/tlaplus/releases/tag/v1.8.0)
with SHA-256 `b6cd3c359d6b9f5ee8af6699fb8e0e87606cbbff644954fbe79fd8f4b68da6f7`.
The script checks the bytes before writing a private temporary copy. It regenerates
the model and configuration for each case, with one worker and a 30-second
deadline. Its scope is those instances and their configured filters and fairness.
Unexpected tool failures are inconclusive. The script leaves network isolation
to the host and does not promote a proof or production provider.

The separate `run.mjs --out DIR` export requires a new directory with an
existing parent. A previous export remains intact.
