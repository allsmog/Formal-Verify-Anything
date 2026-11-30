# Evidence fidelity: a design for REA-parity in FVA

Status: implemented (milestones 1-4), with the corrections in §0. Author: design round, 2026-11-30. Scope: the FVA security
pipeline (`formal/src/findings.mjs`, `tools.mjs`, `mcp-server.mjs`, `cli.mjs`,
and `skills/formal-verify-anything/`).

## 0. Review corrections (applied in the implementation)

A review before building found five defects in the first draft of this design.
The implementation follows the corrected version; where a later section still
reads otherwise, this section wins.

1. **A content hash does not stop forgery.** An agent with a shell can recompute a
   SHA-256 and write a "valid" record. Each chain entry now carries an HMAC over
   the record digest and the previous entry, keyed by `<FVA_ROOT>/.fva/ledger.key`.
   Forging an entry requires reading the key, which an audit of the agent's
   actions shows. The key protects provenance, not confidentiality.
2. **`fva_run_reproduction` must not be an MCP tool.** An MCP tool that runs
   arbitrary commands bypasses the host's approval of shell commands, which is
   oversight the host relies on. Reproductions are the CLI command
   `cli.mjs witness ... -- <argv>`: the agent runs it from its own shell (so the
   host approves it), and the witness records and seals what the run did. It
   never uses a shell and records the exact argv, so a faked command is visible.
   `--net loopback-only` uses `unshare -rn` and brings loopback up with one
   ioctl; only 127.0.0.0/8 is reachable.
3. **Requirements are constants of the gate, not fields of the finding.** In the
   draft, each claim carried its own `requiredConfidence`, which an agent could
   lower. `formal/src/claims.mjs` holds the requirements.
4. **What a finding is and whether it is ready are separate.** The draft would
   have demoted a real vulnerability to hardening for a missing prior-art search.
   The gate returns `tier` (`VULNERABILITY`, `HARDENING`, `NOT-ESTABLISHED`) and
   `fileableAs` (`vulnerability`, `hardening` or `null`) separately.
5. **Version-1 records cannot feed the new benchmark.** They hold free-text
   answers, not evidence IDs. The benchmark starts from synthetic cases built
   with the real producers, and grows with new runs.

### Implementation map

| Design section | Code |
| --- | --- |
| §3 Evidence record | `formal/src/evidence.mjs` |
| §5 Ledger | `formal/src/ledger.mjs`; `fva_ledger`; `cli.mjs ledger verify\|show` |
| §4.1 Source citation, model link | `formal/src/sources.mjs`; `fva_cite_source` (`about: {model, definition}`) |
| §4.2 Reproduction | `formal/src/witness.mjs`; `cli.mjs witness`; `cli.mjs gate --replay` |
| §4.3 Prior art | `formal/src/sources.mjs`; `fva_search_prior_art` |
| §4.4 Proofs as evidence | `fva_verify` seals VERIFIED proofs and returns `evidenceId` |
| §6-7 Claims and gate | `formal/src/claims.mjs`; `fva_record_finding` with `schemaVersion: 2` |
| §8 Review | `fva_record_review`; contradictions are found in the ledger, cited or not |
| §9 Self-evaluation | `test/evidence.test.mjs`, `test/gate-v2.test.mjs`, `scripts/bench-gate.mjs`, `bench/gate/synthetic.mjs`, `scripts/mutate-gate.mjs`, CI |

### Known limits

- `attacker-below-baseline` is settled by any matching citation: the gate cannot
  read what the cited text means. The synthetic case `baseline-gain-disputed`
  shows a finding the gate alone would pass and the reviewer holds. Review (§8)
  is therefore required before filing, not optional.
- A witness run is only as specific as its `--expect` pattern and only as honest
  as its command. Both are in the record for review and replay.
- The ledger key sits in the FVA root. An agent that can read the FVA root can
  forge; the protection is that doing so is an auditable act.

## 1. Why

FVA proves theorems about models soundly: every receipt rechecks, every
counterexample is a real fact about its model. The weakness is the step from
"Lean proved this about a model" to "this is a vulnerability." Measured against
one vendor's verdicts on 26 reports, the current filing gate:

1. **Trusts what the agent types.** The threat model, the reproduction, and the
   prior-art search are free-text fields the agent fills in. The gate cannot
   tell a real reproduction from a claimed one.
2. **Was hand-editable.** Findings were relabelled by a person to change the
   verdict, and nothing recorded that.
3. **Let a self-declared "gain" through.** One finding passed because the agent
   answered "the attacker gains something"; the gate had no way to check it.
4. **Held real bugs on mislabels.** A precondition the agent typed as an
   "operator setting" blocked findings that were genuine.
5. **Had an un-covered code path.** A folder-resolution bug shipped because no
   test ran the whole record→gate path.
6. **Rests on thin evidence.** 26 verdicts, one vendor, labels that must stay
   private.

REA (Reverse Engineer Anything) does not have these problems, because of one
architectural decision: **tools produce evidence; the agent only cites it.** An
analysis tool returns a sealed Evidence record carrying its own authority,
confidence, environment, and coverage. The agent writes conclusions that
reference evidence IDs, and the system refuses to call anything verified unless
a qualifying record backs it. This document ports that architecture to FVA.

### Parity target

| REA mechanism | FVA today | This design |
| --- | --- | --- |
| Every analysis tool emits an Evidence record | Only `fva_verify` emits a receipt | §4 evidence-producing tools for source citation, reproduction, prior art |
| Evidence carries authority / confidence / environment | Receipt has `role` + `evidence: model-only` | §3 evidence schema |
| Sealed, hash-chained ledger; imports validated | Receipts are loose files; records are hand-editable | §5 the ledger |
| Residual unknowns with required authority/confidence/env | None | §6 claims & requirements |
| `verify_unknown_resolution`: a tool decides, not the agent | Gate reads agent's yes/no answers | §7 the gate rebuilt on evidence |
| Contradicting evidence blocks a verified resolution | No second opinion | §8 adversary review + DISPUTED |
| Mutation + conformance + evaluation suites | Unit tests only | §9 self-evaluation |
| "observed" ≠ "inferred" ≠ "unknown" in every conclusion | Wording table in the skill, unenforced | §3.2 + §7 enforced by evidence level |

Non-goals: FVA is not becoming a binary-analysis tool. We copy REA's evidence
*discipline*, not its analyzers. We also keep FVA's core guarantee unchanged:
Lean is the only thing that can call a proof `VERIFIED`.

## 2. Design principles (adopted from REA)

1. **The producer is a tool, never the agent.** A claim's support is a record
   written by code that did the work (ran Lean, read a file, ran a command,
   searched a corpus). The agent's prose cites record IDs.
2. **Every record self-describes its strength.** authority (who could have
   produced it), confidence (`inferred` < `derived` < `observed`), and the
   environment it ran in travel *with* the record.
3. **The ledger is append-only and sealed.** A record's content is hashed; the
   ledger chains revisions; an edit is a new revision the gate can see, not a
   silent overwrite.
4. **Absence is not proof.** Every record states its coverage. A bounded search
   that found nothing proves nothing beyond its bound.
5. **A verdict is derived, not asserted.** The gate computes the classification
   from the records present and their strength. No field says "this is
   fileable"; the gate decides and can always explain which record is missing.
6. **Running code is evidence, under scope.** A reproduction is a first-class
   record tied to the environment it ran in, produced by a tool that enforces
   the scope (loopback only, workspace only, timeout), not by an arbitrary
   shell command.
7. **Observed beats inferred, and the text must say which.** A conclusion drawn
   from a run is `observed`; one drawn from reading source is `derived`; one
   drawn from a model alone is `inferred`. The gate forbids "confirmed" below
   `observed`.

## 3. The Evidence record

### 3.1 Schema

A single record type carries every kind of evidence. New file
`formal/src/evidence.mjs`.

```json
{
  "evidenceId": "ev_<sha256-of-content>[:12]",
  "schemaVersion": 1,
  "predicateType": "fva.proof | fva.source-citation | fva.reproduction | fva.prior-art | fva.model-fidelity | fva.review",
  "producer": { "tool": "fva_verify", "toolVersion": 2 },
  "authority": "lean-kernel | filesystem-read | process-execution | corpus-search | agent-assertion",
  "confidence": "inferred | derived | observed",
  "environment": {
    "id": "<opaque run id>",
    "platform": "linux | darwin | ...",
    "isolation": "none | loopback-only | sandbox",
    "targetDigest": { "sha256": "<hash of the artifact under test>" }
  },
  "claimRef": "<id of the claim/unknown this supports, or null>",
  "stance": "supports | contradicts",
  "payload": { "...": "predicate-specific, see 3.3" },
  "coverage": {
    "complete": false,
    "scope": "the Postgres v1 Update path for all string inputs",
    "excluded": ["QuestDB", "the multiple-row mode"]
  },
  "limitations": ["model abstracts the heap as flow-insensitive"],
  "producedAt": "<iso8601>",
  "contentDigest": { "sha256": "<hash of the canonical record minus this field>" }
}
```

`evidenceId` is derived from `contentDigest`, so a record cannot be edited
without changing its ID — the REA property that an edited record is a different
record, enforced by construction.

### 3.2 Authority and confidence

`authority` answers "what kind of process produced this, at most?" It is set by
the producing tool, never by the agent:

| authority | Produced by | Example |
| --- | --- | --- |
| `lean-kernel` | `fva_verify` after two compiles + axiom audit | a proof or counterexample |
| `filesystem-read` | `fva_cite_source` reading a file in the workspace | "line 142 of X contains this quote" |
| `process-execution` | `fva_run_reproduction` | "the validator returned 200 for this input" |
| `corpus-search` | `fva_search_prior_art` | "no advisory matched these terms" |
| `agent-assertion` | the agent, explicitly | a threat-model judgement with no tool behind it |

`confidence` is the REA rank, `inferred (1) < derived (2) < observed (3)`:

- `inferred` — true of the model only (a counterexample receipt).
- `derived` — read from the real source but not executed (a source citation).
- `observed` — the real code did it (a reproduction).

An `agent-assertion` record is capped at `inferred` and is only admissible where
the gate explicitly allows an assertion (e.g. naming the attacker role); it can
never satisfy a requirement that asks for `observed`.

### 3.3 Payloads by predicate

- **`fva.proof`** — wraps the existing receipt: `{ receiptId, status, role,
  statement, statementHash, sourceHash, models: [{module, sha256}], axioms }`.
  `role: "counterexample"` ⇒ `confidence: inferred`, `authority: lean-kernel`.
- **`fva.source-citation`** — `{ path, lineStart, lineEnd, quote, fileSha256,
  matched: true }`. Produced only if the file at `path` contains `quote` within
  the line range; `authority: filesystem-read`, `confidence: derived`.
- **`fva.reproduction`** — `{ command, argvHash, expectedPattern, exitCode,
  stdoutSha256, stdout (truncated), matched: true, decision: "accept|reject|
  value", environmentId }`. `authority: process-execution`,
  `confidence: observed` only when `matched` is true.
- **`fva.prior-art`** — `{ sources: [...searched], query, corpusDigest, hits:
  [...], coverage }`. `authority: corpus-search`, `confidence: derived`.
- **`fva.model-fidelity`** — links a model definition to the source lines it
  claims to model: `{ module, defName, sourcePath, sourceLines, sourceSha256,
  citedBy: <source-citation evidenceId> }`. Lets the gate check that a model's
  mapping to code was at least read (see §6.3).
- **`fva.review`** — the adversary agent's record (§8): `{ reviewer, verdict,
  disputedFields, citations }`.

## 4. Evidence-producing tools

Three new MCP tools plus changes to `fva_verify`. Each one does the work and
seals the record itself; the agent cannot forge the authority.

### 4.1 `fva_cite_source`

```
fva_cite_source({ path, lineStart, lineEnd, quote }) -> Evidence(fva.source-citation)
```

Reads `path` (must resolve inside the project or a declared source root),
checks that the text spanning `lineStart..lineEnd` contains `quote` after
whitespace-normalization, and records the file's sha256. If the quote is not
there, it returns `REFUSED` with the actual lines, so the agent cannot cite a
line that does not say what it claims. This is the REA "cite evidence_id, don't
retype the record" contract applied to source quotes, and it directly fixes the
mislabels in problems (3) and (4): a precondition's `controlledBy` must point at
a citation of the config default or the vendor doc, not a free-text label.

### 4.2 `fva_run_reproduction`

```
fva_run_reproduction({
  command, args, cwd, expectedPattern, decisionKind,
  network: "none" | "loopback-only", timeoutMs, targetPath
}) -> Evidence(fva.reproduction)
```

Runs `command` with `args` (never a shell string — argv only), under a wrapper
that:
- refuses any `cwd`/`targetPath` outside the workspace or declared roots;
- with `network: "loopback-only"`, blocks non-loopback connections (the runner
  binds the child into a network namespace / proxy deny-all except 127.0.0.0/8
  and the package registries; on a host without namespace support it refuses
  and says so rather than running unconfined);
- enforces `timeoutMs`;
- captures exit code and stdout, hashes stdout, and sets `matched` by testing
  `expectedPattern` against the output;
- records `targetDigest.sha256` of `targetPath` (the artifact the run exercised,
  e.g. the installed package or the source tree).

`decisionKind` names what the run demonstrates: `accept` (code accepted input
its contract rejects), `reject`, `value` (a computed value differs from the
reference), or `gain` (an observed capability — see §7.4). The record is
`observed` only if the process ran to completion and `matched` is true. A
timeout or a scope refusal yields a record with `confidence: derived` at most
and `matched: false`. This is the tool that makes a reproduction checkable
instead of claimed, fixing problem (1); and it is the sanctioned, scoped
replacement for the arbitrary shell command that the host blocked when we tried
to confirm F-1.

`--replay`: `cli.mjs gate --replay` re-executes every reproduction record in a
finding and fails the finding if any run no longer matches. A reproduction that
will not replay does not count.

### 4.3 `fva_search_prior_art`

```
fva_search_prior_art({ corpusPath, query, sources }) -> Evidence(fva.prior-art)
```

Runs the search over a declared corpus (the advisory folder, a commit log, a
changelog) and records exactly what was searched, the corpus digest, and the
hits. Coverage is explicit: "34 advisories + 70 commits, grep over these
terms." The gate can then distinguish "searched and found nothing" from "did not
search," which the current free-text `priorArt.searched` cannot guarantee.

### 4.4 `fva_verify` changes

`fva_verify` already produces a receipt. It gains: (a) it emits an
`fva.proof` evidence record into the ledger (§5) in addition to the receipt
file; (b) `role: "counterexample"` stamps `confidence: inferred`; (c) a new
optional `models` cross-check that each cited model has a matching
`fva.model-fidelity` record before it will mark a counterexample admissible for
filing (soft: a warning, not a refusal, in v1).

## 5. The ledger

New module `formal/src/ledger.mjs`, storage under `<exportDir>/.fva-ledger/`.

### 5.1 Properties (from REA's EvidenceLedger)

- **Append-only.** Records are added, never mutated. `addRecord` rejects an ID
  that already exists with different content.
- **Content-sealed.** Each record's `contentDigest` is verified on write and on
  read; a tampered record fails to load and the finding that cites it is held.
- **Revision-chained.** The ledger keeps a head digest; each append stores
  `previousDigest`, so the sequence of records is itself a hash chain. An
  out-of-band edit breaks the chain and `gate` reports `LEDGER_TAMPERED`.
- **Import-validated.** `cli.mjs gate <finding>` and `--replay` load the ledger
  and re-verify every content digest and the chain before gating. This is the
  REA "imports validate the complete graph" rule.

### 5.2 Why this fixes problem (2)

The hand-relabel that changed a verdict is now visible two ways: the relabel
would have to be a precondition backed by an `fva.source-citation` (so the agent
cannot just assert a different `controlledBy`), and any direct edit of a stored
record changes its digest and breaks the chain. A legitimate re-label is a new
citation record appended to the ledger, with provenance, not a silent field
change.

### 5.3 Layout

```
<exportDir>/
  .fva-ledger/
    chain.json              # ordered [{evidenceId, previousDigest, producedAt}]
    records/<evidenceId>.json
  findings/<id>.json        # a finding: claims + evidence IDs only, no inline records
  <theorem>/receipt.json    # unchanged, still the human-readable proof receipt
```

A finding no longer embeds threat-model prose with answers; it embeds a claim
graph (§6) whose leaves are evidence IDs.

## 6. Claims and residual unknowns

This is REA's `ResidualUnknown` applied to a security finding. A finding is a
small graph of **claims**; each claim states what evidence would settle it.

### 6.1 Claim schema

```json
{
  "claimId": "cl_attacker-gains-rce",
  "text": "A demoted member installs server-side code via the public API.",
  "requiredAuthority": "process-execution",
  "requiredConfidence": "observed",
  "requiredEnvironment": { "isolation": "loopback-only" },
  "supportingEvidence": ["ev_..."],
  "contradictingEvidence": [],
  "resolution": { "disposition": "verified | refuted | open", "evidence": ["ev_..."] }
}
```

### 6.2 The resolution rule (ported from `validateVerifiedResolution`)

A claim is `verified` iff:
1. `contradictingEvidence` is empty; and
2. at least one `resolution.evidence` id is in `supportingEvidence`, is not an
   `agent-assertion`, and **qualifies**:
   - `authority` matches `requiredAuthority` (or is stronger), and
   - `confidence >= requiredConfidence` by the `inferred<derived<observed`
     rank, and
   - the record's `environment` satisfies `requiredEnvironment`.

If no record qualifies, the claim is `open` with reason `resolution_unproven` —
the exact REA failure mode, now applied to "you asserted a gain but produced no
observed run."

### 6.3 Standard claims of a security finding

The gate requires this fixed claim set (each with its required evidence):

| Claim | requiredAuthority / confidence | Settled by |
| --- | --- | --- |
| `counterexample-holds` | lean-kernel / inferred | `fva.proof` role=counterexample |
| `model-matches-code` | filesystem-read / derived | `fva.model-fidelity` + citations |
| `claim-is-the-vendors` | filesystem-read / derived | `fva.source-citation` of advisory/doc/comment |
| `attacker-below-baseline` | (assertion allowed) / inferred | `agent-assertion` + role citation |
| `gain-demonstrated` | process-execution / observed | `fva.reproduction` decisionKind=gain |
| `default-or-named-config` | filesystem-read / derived | `fva.source-citation` of each precondition's config line |
| `no-prior-report` | corpus-search / derived | `fva.prior-art` |

The classification tiers (§7) are a function of which of these are `verified`.

## 7. The gate, rebuilt

`findings.mjs` is rewritten so `gateFinding` consumes claims + a ledger, not
free-text answers.

### 7.1 Algorithm

```
gate(finding, ledger):
  verify ledger chain + every cited record's digest   # else LEDGER_TAMPERED
  for each claim: resolve per 6.2 against the ledger
  tier = classify(resolvedClaims)
  return { tier, unresolvedClaims, missingEvidence, replayable }
```

### 7.2 Tiers (replacing the single HELD/FILEABLE axis)

The core fix for problems (1),(3),(4): one axis could not separate "is a real
defect" from "is a vulnerability." Three tiers:

- **`VULNERABILITY`** — every standard claim verified, including
  `gain-demonstrated` (observed) and `attacker-below-baseline`. Fileable to a
  VDP.
- **`HARDENING`** — `counterexample-holds` + `model-matches-code` verified, but
  the broken claim is prover-authored (`claim-is-the-vendors` refuted) or the
  attacker is already able to do it (`attacker-below-baseline` refuted) or no
  gain was demonstrated. A real defect, reportable as a low-priority / defense-
  in-depth note, not a vulnerability.
- **`NOT-ESTABLISHED`** — `counterexample-holds` or `model-matches-code` is
  open. Nothing to report yet.

Each tier carries the unresolved claims and the specific missing record, so the
output is actionable ("add an observed reproduction of the gain").

### 7.3 Configuration preconditions become citations

The `controlledBy` enum stays, but each precondition must carry a
`sourceEvidence` id — an `fva.source-citation` of the config default
(`enabled: boolean = true`), the license gate, or the vendor doc that calls the
setting unsafe. The gate derives the category from the cited line, so the agent
can no longer mislabel "the owner changes a role" as an operator setting: the
citation shows it is an ordinary admin action, and `normal-use`/`license` pass
with a note exactly as they do today — but now provably, not by the agent's
word.

### 7.4 "Gain" is a closed list, demonstrated

`gain` is drawn from a fixed enum: `host-code-execution`,
`other-users-secrets`, `account-takeover`, `privilege-escalation`,
`cross-tenant-data`, `denial-of-service`, `named-info-leak`, `none`. The
`gain-demonstrated` claim requires an `fva.reproduction` with
`decisionKind: "gain"` whose `expectedPattern` encodes the observed capability.
A finding whose gain is `none` cannot reach `VULNERABILITY` — which is exactly
what should have held the match-pattern finding that slipped through.

## 8. Adversary review

Port REA's "contradicting evidence blocks a verified resolution." After the
primary agent records a finding, a **separate reviewer agent** runs with a
deliberately adversarial brief, seeing the code, the vendor docs, and the
finding's claims — but not the primary agent's reasoning. For each claim it
either adds nothing or appends an `fva.review` record with `stance: contradicts`
and its own citations.

Because §6.2 fails any claim with non-empty `contradictingEvidence`, a disputed
claim drops the finding to `NOT-ESTABLISHED` with tier reason `DISPUTED`, and a
human decides. This gives FVA the independent second opinion that problem (3)'s
single-agent flow lacked, using the same resolution rule rather than a new one.

The reviewer is the most expensive piece, so it is milestone 4, gated behind the
cheaper evidence tools.

## 9. Self-evaluation

Problems (5) and (6): too few checks on our own code, too little labelled data.

### 9.1 Acceptance test (fixes the folder bug)

A new `formal/test/acceptance.test.mjs` runs the whole path against real files:
`fva_verify` (role counterexample) → ledger append → `fva_cite_source` →
`fva_run_reproduction` (a trivial local script) → `fva_record_finding` →
`cli.mjs gate --replay`, asserting tier transitions as each record is added and
removed. This exercises receipt-dir resolution end to end, which the folder bug
escaped.

### 9.2 Mutation testing of the gate

Adopt REA's practice for the one module that most needs it. Run Stryker (or a
minimal mutant runner) over `findings.mjs` + `evidence.mjs` + `ledger.mjs`; a
surviving mutant means the gate's logic is under-tested. Target: no survivors in
the resolution rule and the tier classifier.

### 9.3 Benchmark corpus

A labelled set the gate is measured against before any change:
- **Private split** — the 26 n8n verdicts, kept out of the public repo
  (`.fva-bench/` gitignored; a checksum manifest is committed, the data is not).
- **Public split** — synthetic findings + published advisories from several
  vendors as positives, and issues closed "informational / by-design / not a
  vulnerability" as negatives.

`scripts/bench-gate.mjs` reports, per split: of findings the vendor accepted,
how many the gate would file; of findings the vendor rejected, how many the gate
holds; and the confusion matrix by tier. A gate change must not regress the
rejection-hold rate on the private split, measured first, so the gate can never
again be tuned to a single case.

### 9.4 CI

Run the unit suite, the acceptance test, and `bench-gate` on the public split on
every push; mutation testing on a schedule.

## 10. Skill changes

`skills/formal-verify-anything/security.md` is rewritten around the evidence
tools. The step list becomes: write the threat model as claims; cite the
vendor's claim with `fva_cite_source`; prove the counterexample with
`role: "counterexample"`; cite each model definition's source; cite each
precondition's config line; demonstrate the gain with `fva_run_reproduction`
under scope; search prior art with `fva_search_prior_art`; record the finding;
run `gate --replay`. The wording table stays, now *enforced*: the report may
write "confirmed" for a claim only when its settling record is `observed`.

## 11. Milestones

1. **Evidence + ledger + `fva_verify` emits records.** `evidence.mjs`,
   `ledger.mjs`, content sealing, chain, import validation. Acceptance test
   skeleton. (Fixes 2, 5.)
2. **`fva_cite_source`, `fva_run_reproduction`, `fva_search_prior_art`; gate
   rebuilt on claims + tiers.** (Fixes 1, 3, 4.)
3. **Benchmark corpus + bench-gate + mutation testing; CI.** (Fixes 6.)
4. **Adversary review + DISPUTED.**

Milestones 1–2 are the core: they move FVA from "the agent answers the gate's
questions" to "tools produce the evidence and the gate reads it," which is the
REA property that every other improvement depends on. Each milestone keeps
Lean as the only path to `VERIFIED`, and ships with its own tests measured
against the benchmark before merge.

## 12. Open questions for a human

- Network isolation for `fva_run_reproduction`: namespace vs. proxy deny-all.
  The host already runs a loopback-capable n8n; confirm which mechanism is
  available in the target environments before milestone 2.
- Whether `model-matches-code` should be a hard requirement (refuse to file) or
  a strong warning in v1. Proposed: warning in v1, hard in v2, since model
  fidelity is the one claim Lean cannot check.
- Corpus for `fva_search_prior_art`: committing a periodically-refreshed
  advisory snapshot vs. fetching at run time. Proposed: committed snapshot with
  a dated digest, so prior-art records are reproducible.
