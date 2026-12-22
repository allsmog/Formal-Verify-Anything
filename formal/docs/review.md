# Change review preview

FVA review answers one question about a change: does it still satisfy the promise that was reviewed?
The preview covers a closed finite queue model. Everything runs offline in Node 22 with no Lean,
Lake, model account, network or subprocess. `node bin/fva.mjs` is a local shim for the intended `fva`
binary; `node formal/src/cli.mjs` accepts the same commands.

## Five minutes

```text
$ node bin/fva.mjs demo queue
Can job six start while the first five are still running?
No in this model. Visited all 6 reachable counts and 10 enabled transitions.
Assumes a single atomic check and increment. No production scheduler checked.
...
STALE   guard changed from < to <=
SAME    approved invariant  0 <= active <= 5
...
COUNTEREXAMPLE   model   first violation after action 6
active     0 -> 1 -> 2 -> 3 -> 4 -> 5 -> 6
action          +    +    +    +    +    +
why        the last admission now succeeds at active = 5
```

The demo computes every line live from built-in fixture data (`queue.base`, `queue.edited`,
`queue.weakened`, `queue.restored`, `queue.zero`, `queue.stricter`) and writes nothing. Its approval is
a labeled fixture approval that applies only inside the demo.

## Real directories and edited files

A target is a single `queue.model/1` file, or a directory containing `fva-review.json`:

```json
{ "version": "fva.review.project/1", "repository": "example.queue", "entry": "admission",
  "propertyId": "queue.capacity", "question": "Can job six start while the first five are still running?",
  "model": "queue.model.json", "proposedInvariant": "queue.invariant.json" }
```

`examples/queue/{base,edited,weakened,restored}` are ready-made targets.

```sh
fva check examples/queue/base --contract examples/queue/base --out /tmp/q.base   # 0, writes a bundle
fva inspect /tmp/q.base                                                         # 0, data only
fva compare /tmp/q.base --against examples/queue/edited                         # 2, STALE guard < to <=
fva check examples/queue/edited --contract /tmp/q.base                          # 1, six-admit trace
fva check examples/queue/weakened --contract /tmp/q.base                        # 1, old contract violated,
                                                                                #    proposal weaker at 6
fva compare /tmp/q.base --against examples/queue/restored                       # 0, identical request
```

Edit any hashed file in a target directory and `compare` reports it. The whole tree is the closure, so a
nested file edit makes the stored result stale. Links, special files, case or Unicode collisions and
over-deep trees are unresolved inputs: freshness becomes `unknown` and reuse is blocked. `.git`, `.hg`,
`.svn`, `.fva`, `.lake` and credential-like names (`.env`, `*.pem`, `id_rsa`, ...) are excluded.
Their contents are not hashed, so an edit inside them is not detected and can still read as `CURRENT`.
`inspect --json`, `compare`, `check` and `gate` list them. Built-in names resolve only when no file of that name exists; `builtin:queue.base`
is always the fixture.

## Commands and exits

| Command | Behavior | Exit |
|---|---|---|
| `demo queue` | Built-in before and after story | 0 |
| `inspect <bundle>` | Strict read; shows claim, subject, limits, replay state. Never admits. | 0, 64 malformed |
| `compare <base> --against <target>` | Freshness, changed model fields and files, contract relation. Never executes. | 0 current, 2 stale or unknown |
| `check <target> --contract <base> [--out DIR] [--scope S]` | Fresh finite check, base contract first, proposal separately | 0 established, 1 refuted, 2 inconclusive, 3 disputed; never the decision |
| `explain <bundle> [--against T]` | Reasons with next steps, trace, assumptions, missing evidence | 0 |
| `replay <bundle> --profile finite-local [--execute] [--out DIR]` | Plan by default; fresh linked receipt with `--execute` | as check; 2 when not executed |
| `export <bundle> --out <new-dir>` | Verified copy with privacy preflight; refuses occupied destinations; no upload | 0 |
| `gate --base <bundle> --head <target> [--scope S]` | Required base claim plus optional proposal row | 0 pass, 1 fail, 2 hold, 3 disputed |
| `approve <bundle> --reviewer ID --confirm <contract-sha256> [--self-review]` | Human approval in the trust store | 0 |
| `revoke --revocation-id ID` | Revoke the approval with this exact revocation ID | 0, 64 unknown ID |
| `doctor --task inspect\|compare\|check\|demo\|replay\|export\|gate\|lean` | Task-scoped readiness, PATH lookup only for `lean` | 0 ready, 2 missing tool |

All review commands use 64 for invalid input and 70 for internal failure. `--json` prints one
`fva.review.cli/1` object on stdout. A `check` exits 0 for an established result even when its decision is
`HOLD`, for example while review is pending or the scope does not match. Use `gate` in CI. Plain `doctor` and `gate <finding.json>` keep their legacy behavior.

## Contracts and the softened promise

The contract (`fva.review.contract/1`) is built from the approved `queue.invariant/1` and fixed meaning,
observer and build-policy objects. It never depends on the model under review. `check` always evaluates
the base contract against the new subject first. A proposal in the candidate is compared over a common
finite universe: `weaker` (with the first newly allowed value, such as `active = 6`), `stronger`,
`incomparable` or `wording-changed`. A changed guard is a subject change (`STALE`); a widened bound is a
contract change (`CONTRACT_WEAKENED`). A proposal's success never clears the base failure and is never
auto-approved.

## Identity and storage

SHA-256 over raw file bytes; structured objects over RFC 8785 canonical JSON. The strict parser rejects
duplicate keys, invalid UTF-8, byte order marks, lone surrogates, non-integer or unsafe numbers, `-0`,
`__proto__` and nesting deeper than 64. Every schema is closed (`additionalProperties: false`).

A bundle is `manifest.json` plus `objects/sha256/<digest>` (and optional `attestations/<digest>`, shown as
unverified). The reader rejects stray entries, links, unlisted or missing objects, wrong lengths, digest
mismatches, noncanonical structured objects, ambiguous roles, broken references between receipt,
request, contract, subject and artifacts, and a model object that differs from the model file in the closure. Limits: 4 MiB manifest, 10,000 objects, 256 MiB per object,
1 GiB total. Unknown manifest versions are reported as metadata only. Writes create a new directory,
write objects create-if-absent with fsync, then publish the manifest last by rename.

## Decisions

`formal/src/review/policy.mjs` is pure. Evidence is admitted only when checked here (or authenticated, a
future capability), artifacts verified and the request digest matches the current target. Imports and
fixture data are shown but not admitted. Established plus refuted admitted evidence for the same request,
or a diverged replay, is `disputed` and keeps both receipt digests. A refutation fails only an approved
contract; a model trace never fails a `program` scope gate. Required rows combine as
`disputed > fail > hold > pass`; an empty set holds.

Approvals live in `FVA_TRUST_DIR` (or `--trust-dir`, default `$XDG_DATA_HOME/fva/trust`) and must be
outside every reviewed path. An approval binds repository, property, entry, contract digest, policy digest
and scope, with issue time, optional expiry and a revocation ID. `approve` requires typing the full
contract digest.

The base supplies the repository, entry, property and model path. A head that declares different values
holds with `SUBJECT_MISMATCH`, and the output names each changed field. Make a new base bundle and approve it
to move a model file or rename an entry. A bare model file or invariant file names no repository or entry, so
it can be checked but not approved or passed (`SUBJECT_UNIDENTIFIED`).

`revoke` needs the revocation ID printed by `approve`, in the same case. Any other ID, including the approval
ID, exits 64 and changes nothing. `REVOKED` is printed only after the store is read back. Agents must not run `approve`; no MCP tool exposes it.

## Service API

`formal/src/review/index.mjs` exports `demoQueue`, `inspect`, `compare`, `check`, `explain`, `replay`,
`exportBundle`, `gate`, `approve`, `revoke`, `doctor`, plus `readBundle`, `writeBundle`,
`evaluateClaim`, `combineDecisions`, `parseStrictJson`, `canonicalize` and `digestObject`. Each operation
returns one plain object; `formal/src/review/render.mjs` turns it into text. `formal/src/policy.mjs`,
`requests.mjs` and `scope.mjs` re-export the register entry points.

## Known limits

Only the closed queue model is supported. No `draft` command yet. Receipts from bundles are never
authenticated (no signature verification), so only fresh local checks are admitted. The finite checker
runs in-process under the `finite-local` profile; there is no isolated worker. The input-race retry is
implemented but not exercised by a deterministic test.

## Tests

```sh
cd formal && node --test --test-concurrency=1 test/review-core.test.mjs test/review-store.test.mjs test/review-cli.test.mjs test/review-identity.test.mjs
```

## Local advisory summary

From a trusted checkout, run `node formal/scripts/report-review.mjs BASE_BUNDLE HEAD_DIRECTORY`.
Supply full hexadecimal revisions in `FVA_BASE_ID` and `FVA_HEAD_ID`. Optionally supply `FVA_MERGE_ID`.
The protected caller is responsible for associating these IDs with the actual inputs.
Set `FVA_TRUST_DIR` to a host-controlled approval directory. A positive decision also requires
`FVA_EXPECTED_REQUEST` from an independently pinned candidate request. Missing or superseded
bindings cannot produce a pass. The output separates a stale historical receipt from fresh results,
retains the original requirement when a proposal succeeds and includes the policy and contract
digests. Only fixed labels, validated IDs and checker-derived fields are rendered. The script
writes Markdown to stdout and has no posting or enforcement integration.

## Read-only review service

For a dedicated review client, set `FVA_REVIEW_ONLY=1` and `FVA_REVIEW_ROOT` to the absolute path of a trusted host directory. Each registered receipt must occupy its own direct child directory. Run `node formal/src/mcp-server.mjs` over stdio. This mode offers only `fva_inspect`, `fva_explain` and `fva_replay`. The last one returns a plan with execution disabled. Setting only the root retains the legacy tool set. Keep unpublished data and approval records outside the registered tree.

For a local HTML view, use `node bin/fva.mjs trace BUNDLE --against TARGET` and direct stdout to a new private file. Tab through the changed inputs, recorded trace, assumptions and receipt identity. The HTML contains no scripts or remote dependencies. Treat it as a disclosure of evidence and file names.

## Reproducibility

- `node bin/fva.mjs --version --json` shows the product, plugin, package, protocol and worker metadata. Check them with `node formal/scripts/release-check.mjs`. When preparing an approved change, `--sync` updates the static citation and plugin fields. Rebuild the site with `node site/build.mjs` in a clean staging directory. The site generator replaces its output tree.
- [Protected revision review](revision-review.md) reads two local Git trees. The job templates are examples. A host must supply independently trusted approvals.
- [Setup and rollback](setup.md) covers the agent configuration workflow. [Portable evidence](portable.md) covers independent builder policy, omissions and migration.
- [Bounded arithmetic](kani.md), [the finite pilot](finite-pilot.md), [the Lean experiments](lean-experiment.md) and [the reference suite](reference-bench.md) are experimental. Their results are separate from release qualification.
