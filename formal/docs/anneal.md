# Anneal reader and scalar pilot controls

The receipt reader has no execution path. A separate [Linux worker](anneal-worker.md)
checks the host, provisioning lock and launcher requirements before execution.
Native verification remains unqualified.

## Entry point

```js
import { inspectAnneal } from './src/providers/anneal/read.mjs';
const assessment = await inspectAnneal('/path/to/receipt.json');
```

`inspectAnneal(path)` returns a JSON-safe `fva.anneal.inspection/1` object. It never throws on
untrusted content. It throws `TypeError` only for a non-string or empty path.

| Field | Meaning |
|---|---|
| `input.sha256`, `input.bytes` | Digest and length of the exact bytes read |
| `native` | Parsed receipt, preserved field for field |
| `decoded` | Known v3 fields, the external claim, gaps, capture and correspondence |
| `unknownFields` | JSON pointers of fields outside the reviewed v3 shape (denied) |
| `findings` | `{severity: reject, block or note, code, path, message}` with display-safe text |
| `decision` | `reject` (malformed input) or `hold`. There is no `pass` |
| `admissible`, `approvalPath` | Always `false` and `null` |
| `replay.performed` | Always `false` |
| `presentation` | Separate external claim, compiler capture and reference correspondence sections |

## Reading rules (FVA-013)

- Opens with `O_NOFOLLOW`, regular files only, 4 MiB cap. Symlinks, directories, FIFOs and oversize input reject.
- Strict UTF-8 (no BOM) and strict JSON: duplicate keys, trailing data and nesting deeper than 64 reject. `__proto__` stays an ordinary key.
- `schema_version` other than integer 3 is metadata only (`unknown-dialect`, hold).
- A wrong type or a missing required field in a v3 receipt rejects.
- Every receipt holds on `host-identity-absent`, `producer-pin-unknown`, `not-replayed` and `retained-bytes-unverified`. Receipt v3 has no host identity or Anneal revision, so these must come from a supervisor manifest and provisioning lock.
- Single-character placeholder digests, unreviewed candidate features (allowlist for `5dfc202`: `capture_alpha, mir_ast, mir_semantics`), MIR profile other than 1, taint, stubs, deferred obligations, warnings, sorry, skipped kernels, unapproved axioms, envelope gaps, scope, census or source-set drift, internal binding mismatch and missing audit roles all block.
- These also block, and a missing field counts the same as a wrong one: a Lean toolchain other than the pin, a kernel outside the reviewed list (`lean4`, `con-ron`), no replayed declaration, a theorem other than `Proof.verify`, no toolchain identity, and a specification entry that is unsafe or does not state `terminates`, `no_unwind` and `no_abort`. Refutation entries and allowed foreign exports block too.
- Correspondence blocks: `correspondence-unbridged` when the producer says it is not applicable, and `correspondence-unaudited` even when it says it is.
- Untrusted text is escaped for display (control characters, ANSI, bidi overrides, `<`, `>`, backtick).

The supplied upstream fixture `test/fixtures/anneal/receipt.json` (the zerocopy `split_at` sample) is a permanent negative test. It holds on placeholder digests, unreviewed features, MIR profile v2, envelope gaps and unbridged correspondence, and its scalar pilot eligibility is false.

## Strict retained audit (FVA-022)

`auditRetained({ receiptPath, artifactsRoot, inventory })` in `src/providers/anneal/inspect.mjs`
hashes every file listed in a host inventory (`fva.anneal.inventory/1`). It rejects unsafe
inventory paths. It blocks on missing bytes, digest or size mismatch, unlisted content,
symlinks and special files. It links the receipt, normalized request, `capture/capture.json`
(schema 5, explicit `program.mir_profile_version = 1`), sources and Lean modules to the
receipt digests. The inventory is itself unverified host data. A fully consistent tree still
holds, so the decision alone does not show a match. `isRetainedConsistent(audit)` does: it is
true only when the audit found nothing beyond `retained-artifacts-consistent`, and the native `cargo-anneal inspect` is not run.

## Presentation (FVA-023)

`src/providers/anneal/present.mjs` shows compiler capture and reference correspondence as
separate sections. It lists what a selected-unit status does not imply: the deployed binary,
the crate, other targets or profiles, and unaudited correspondence. The register names
`src/reports.mjs` for this. That file is outside this worker's ownership and is not wired.

## Scalar pilot plan and controls

| Item | Module | What it does |
|---|---|---|
| 018 | `workers/anneal/pins.mjs` | Validates a fully digest-pinned provisioning lock. A worker report must match exactly; any substitution, missing or extra field refuses. The later revision `3f2abe5` needs separate qualification. |
| 019 | `workers/supervisor/controls.mjs` | Empty child environment from an allowlist that refuses credential and host-identity names. Required containment controls and budget ceilings. Direct argv arrays only. Job journal with a supervisor-only commit and cancellation that invalidates late success. `fva.worker/1` frame validation. |
| 020 | `src/providers/anneal/plan.mjs`, `workers/anneal/scalar/outcome.mjs` | Plan for the pinned scalar inputs, budgets and inert argv. Classifies a recorded Base A run as `upstream-blocker`, `incomplete`, `not-qualified` or `candidate-awaiting-base-b`. Never as a pass. An absent `policyViolations` list leaves the run `incomplete`. |
| 021 | `workers/anneal/controls/edit-control.mjs` | Checks that the variant changes only `lib.rs` to the reviewed digest. Staleness is decided first. A verified variant fails the control. Only the exact scalar audit diagnostic counts as the expected rejection. Requires the behavior harness to show 0 and 1. |
| 024 | `workers/anneal/replay.mjs` | Compares Base A and Base B: distinct run, worker, setup and storage, each stated by both runs; no credentials, model calls or inherited data; identical identity fields. Timing is reported, never compared. |
| 026 | `workers/anneal/reference/correspondence.mjs` | Separate correspondence audit record. Applies only when the profile and non-placeholder model identity match exactly. Otherwise `unbridged`, `missing`, `failed` or `incomplete`. |

## Local source control

Run `node formal/scripts/anneal-source.mjs PINNED_SOURCE_ROOT` from the
FVA checkout with the extracted research revision. It checks the four scalar
files and five lock files against pinned digests, then compiles only the exact
scalar and the reviewed one-byte variant with local rustc. The reference
observation changes from 0 to 1. This checks the inputs and behavior only.

## Gaps

- Linux provisioning and the full independent native inspector run still require an admitted host.
- Native Base A, the proof control, Base B and the correspondence audit remain open.
- `O_NOFOLLOW` protects the final path component only. The retained walk refuses links inside the tree, but a parent directory link on the receipt path is not detected.
- The v3 shape comes from the one supplied fixture. Real receipts with additional fields will hold on `unknown-field` until the shape is reviewed for that pin.

## Tests

```sh
cd formal && node --test test/anneal-inspect.test.mjs test/anneal-pilot.test.mjs
```

## Reading native scalar diagnostics

Use `node bin/fva.mjs inspect-anneal path/to/receipt.json --json` for a
single upstream receipt. For a directory saved by the FVA Linux worker,
use [inspect-anneal-run](anneal-postflight.md). Neither command executes
the project or admits its claims.

Two v3 forms appeared during the offline x86-64 scalar pilot.

- The success form contains structured module imports, hashes of compiled
  module parts, kernel identities, observed features and audit metrics.
  Older string import entries remain readable. A structured edge must
  supply the module and three Boolean flags. A producer's artifact path
  remains inert metadata.
- A short `proof_failed` record contains phase and diagnostic text. It
  has no successful scope or capture claim. The reader reports
  `presentation.producerFailure`, leaves `decoded` null and holds it.
  Attaching fields from a success receipt makes this envelope ambiguous
  and the reader rejects it.

For the pinned scalar only, the audit diagnostic must identify both
the return obligation in Proof.lean and its failed definitional equality
with the value one. Changing the proof source, losing the prior input
digests, or observing a different failure leaves the control incomplete.
Separate compilation and matching compiler captures remain necessary.

The first local pilot used an x86-64 Linux guest, an upstream CLI built
from `5dfc202` and the separately identified `30f745e` toolchain archive.
The baseline passed native strict artifact inspection. Changing only
the return digit failed the audited Lean proof. Failure receipts do not
provide a complete success inventory. The producer used
`ndjson_comparator`, outside the current FVA admission policy. A second
run on the same computer does not satisfy independent clean replay.

## Independent Linux control

The native workflow builds the checker from the research pin and verifies
the SHA-256 of both archives before extraction. The compiler bundle comes
from revision `30f745e`. This different source revision remains a separate
qualification question. Run the workflow on a disposable x86-64 host only.
Setup requires network access. Each check runs in a new network namespace
as an unprivileged user with an empty credential environment.

The workflow checks the upstream scalar example, then edits only the return
literal. The original must verify in Bubblewrap. The edited proof must fail
at the expected return obligation. A separate executable observes both return
values. The comparison checks the original control's normalized request,
both compiler captures, model manifest, generated claim, expected cone,
proof stream and kernel replay count. It also audits the retained files and
fails on any finding of that audit.
A different failure or an unrelated compiler error fails this check.

To recheck a retained pair, run
`node formal/scripts/check-anneal-pair.mjs /path/to/controls` with sibling
`base` and `changed` directories from the native script. Each directory
must include the inspection JSON, receipt, artifacts and observed output.
The hashes come from an earlier offline x86-64 guest. This is a regression
comparison. It cannot attest host identity or authorize a verified badge.

The final step runs the upstream correspondence audit separately. Even a
passing upstream audit does not bind a source-level claim to the selected
unit in this receipt. Retain the hold until the producer, correspondence
bridge, supervisor inventory and independent replay policy are qualified.
