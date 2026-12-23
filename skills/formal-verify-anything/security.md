# Security mode

Use this mode for any claim about a security boundary, and for any finding that
may go to a vendor, a bug bounty or a vulnerability disclosure program (VDP).

A VERIFIED counterexample is a fact about a model. A vendor accepts a finding only
when a real attacker, through a real entry point, in a configuration the vendor
supports, gets something they could not get before. This mode makes each of those
conditions a **claim**, and each claim is settled by **evidence that a tool
produced**, never by your own answer.

In the commands below, `<cli>` is the `cli` value that `fva_doctor` returns.

## The rule: tools produce evidence, you cite it

Every piece of support is an Evidence record sealed into the FVA ledger. Each
record carries its authority (what kind of process made it) and its confidence:

| Confidence | Meaning | Produced by |
| --- | --- | --- |
| `inferred` | true of a model only | `fva_verify` (a proof or counterexample) |
| `derived` | read from the real source, not run | `fva_cite_source`, `fva_search_prior_art` |
| `observed` | the real code did it | `<cli> witness` |

You cite records by `evidenceId`. The gate reads the sealed records and decides.
Its requirements are fixed in the gate; a finding cannot lower them. Your own
judgement can be recorded with `fva_record_review`: it can **block** a claim, but
never satisfy one. Never edit ledger files; an edit breaks the chain and the gate
reports it.

## Why this mode exists

Findings that are true about a model get rejected for these reasons. Each one is
now a claim the gate checks against evidence:

| Rejection | Claim that catches it |
| --- | --- |
| "Not a vulnerability: the attacker can already do this" | `attacker-below-baseline`, `gain-demonstrated` |
| "Not a vulnerability: needs an admin setting" | `config-supported` |
| "Informational: defense in depth" | `claim-is-the-vendors` |
| "Not a vulnerability: the input cannot occur" | `wrong-decision-reproduced` (run from the real entry point) |
| "Theoretical" | `gain-demonstrated` needs an observed run |
| "Duplicate" | `no-prior-report` |
| A wrong model | `model-matches-code` |

## The claims

| Claim | Settled by | Notes |
| --- | --- | --- |
| `counterexample-holds` | an `fva_verify` record with `role: "counterexample"` | Its statement must use a definition of the model. A result with a `VACUOUS`, `SAYS NOTHING ABOUT THE MODEL` or `REDEFINED NOTATION` warning does not count. |
| `model-matches-code` | an `fva_cite_source` record with `about: {model, definition}` for **every** model the counterexample imports, made for the same model version | The linked definition must be one that the counterexample uses. Re-cite after you change a model. |
| `wrong-decision-reproduced` | a witness run whose output matched | Any `--decision`. The command must end with exit code 0, or the code given with `--expect-exit`. `--target` must be the source file that the model is linked to, unchanged. A command that only prints its input, or that already contains the expected text, does not count. |
| `claim-is-the-vendors` | a citation with `sourceKind` `vendor-advisory`, `vendor-docs`, `code-comment` or `test` | Set `claimSource: "prover"` if you wrote the property yourself; the finding is then hardening. |
| `attacker-below-baseline` | a citation of what the attacker's role may do | `attacker.isOperator: true` refutes it. The gate cannot read what the citation means; a reviewer can. |
| `gain-demonstrated` | a witness run with `--decision gain --gain <same as finding.gain>` whose output matched | `gain: "none"` refutes it. The same rules for the target and the command apply. |
| `config-supported` | a citation per precondition (the default, the license gate, or the doc) | `operator` or `admin` choices make the finding hardening. |
| `no-prior-report` | a complete `fva_search_prior_art` record | Each declared match must be a hit of that search. A search that skipped a file, a link or an unreadable folder, or cut its hit list, is not complete. At least one whole word of a term must come from the finding or the code it cites. |

`gain` is one of `host-code-execution`, `other-users-secrets`, `account-takeover`,
`privilege-escalation`, `cross-tenant-data`, `denial-of-service`,
`named-info-leak`, `none`.

## Tiers

The gate returns what the finding **is** (`tier`) and whether it is **ready to
report** (`fileableAs`):

| Tier | Meaning |
| --- | --- |
| `VULNERABILITY` | counterexample, model link, vendor claim, attacker below baseline, demonstrated gain and supported configuration all verified |
| `HARDENING` | a real defect (counterexample and model link verified), but not a vulnerability: say which claim failed |
| `NOT-ESTABLISHED` | no verified counterexample, no model link, or a claim is `DISPUTED` by a reviewer; a person decides |

`fileableAs` is `vulnerability`, `hardening`, or `null`. It needs a matched run
(gain or wrong decision), a complete prior-art search with no match, and no
evidence problems.

## Steps

### S1. Threat model, before you model

Name the attacker's role, say whether it is an operator, write what the role can
already do (baseline) and what it would gain. Cite the vendor's description of
the role with `fva_cite_source` (for `attacker-below-baseline`). If the attacker
gains nothing beyond the baseline, stop: there is no vulnerability.

### S2. Cite the vendor's claim

Find the vendor's own statement of the rule (advisory, docs, code comment or test)
and cite it. If you can only state a stronger property than the vendor promises,
set `claimSource: "prover"`; a failure is then a hardening note.

### S3. Cite each configuration precondition

For each setting the finding needs, cite its default or license gate and say who
controls it: `attacker`, `default`, `license` (a paid-plan feature), `normal-use`
(an ordinary admin action the finding relies on, such as changing a role),
`operator` or `admin` (a non-default, security-relevant choice). Do not use
`normal-use` for a setting the vendor documents as unsafe.

### S4. Model the code and link it

Model the code with `fva_write_model`. For every definition that matters, call
`fva_cite_source` with `about: {model, definition}` on the source lines it models.
Type each input as the entry point delivers it, not as the sink accepts it.

For claims about database queries, such as SQL injection, import
`FormalVerify.Security.Sql` in the model. It defines `QueryCall`, `SqlPart`
(`literal`, `placeholder`, `interpolated`), `Payload` (`benign`, `sqlBreakout`) and
`hasInjectedClause`. Write one definition per query, named after the function:

```lean
import FormalVerify.Security.Sql
namespace FormalVerify.Models.OrdersSql
open FormalVerify.Security.Sql

/-- src/orders.mjs:12, `text` is concatenated into the LIKE pattern. -/
def searchOrders (text : Payload) : QueryCall :=
  { parts := [.literal 0, .interpolated text, .literal 1], params := [] }

end FormalVerify.Models.OrdersSql
```

State `¬ hasInjectedClause (searchOrders text)` for every `text` to prove a query
safe, or `∃ text, hasInjectedClause (searchOrders text)` for a counterexample.
Give an allowlisted fragment `.literal`, and only after you have read that every
outcome is a fixed string.

Then write a provenance manifest in the user's project:

```json
{
  "schemaVersion": 1, "bugClass": "sqli", "claim": "counterexample",
  "sourceRoot": "src",
  "modelFile": "FormalVerify/Models/OrdersSql.lean", "modelSha256": "<sha256 from fva_write_model>",
  "sourceFiles": [ { "path": "src/orders.mjs", "sha256": "<sha256 of the file>" } ],
  "sinks": [ { "id": "searchOrders", "file": "src/orders.mjs", "line": 12, "api": "db.prepare.all",
    "leanSymbol": "searchOrders", "mode": "interpolated", "snippet": "<that exact line, trimmed>" } ],
  "exclusions": [ { "file": "src/orders.mjs", "line": 3, "snippet": "<exact line>", "reason": "fixed schema, no input" } ],
  "assumptions": [ "The driver binds placeholders as data." ]
}
```

`mode` is `parameterized`, `allowlist` or `interpolated`. Source paths are relative
to the manifest's folder, or to `--project DIR`. `modelFile` is relative to the FVA
root. Run `<cli> check-model <manifest.json> --project <the user's project>`. It
names every database call that the manifest leaves out, so start with an empty
`sinks` list and add what it reports.

Set `claim` to `no-injection` (the default) or `counterexample`. For
`no-injection`, the check fails when:

- a listed source file has a database call, or a use of the database handle that
  the check cannot follow, that is neither a sink nor an exclusion with a reason;
- a `parameterized` sink has a SQL argument that is not a plain string literal;
- an `allowlist` sink interpolates anything except a `const` whose every outcome
  is a string literal;
- a sink is `interpolated`.

**A passing check does not show that the model matches the code, and it does not
prove that the application is free of SQL injection.** It is a lexical check of the
files that the manifest lists. Read every sink, exclusion and warning against the
source yourself, and do not add an exclusion only to make the check pass. In your
report, say "the query model has no injection", say that `check-model` is lexical,
list the exclusions, and ask a person to confirm that the model matches the code.

### S5. Prove the counterexample

Verify it with `fva_verify` and `role: "counterexample"`. The result names the
sealed `evidenceId`.

### S6. Reproduce it with the witness

From your shell, run the real code through the witness:

```bash
<cli> witness --decision gain --gain privilege-escalation \
  --expect 'HTTP 200' --target /abs/path/of/the/file/under/test --net loopback-only \
  --cwd /abs/work/dir -- node repro.mjs
```

- The witness runs the argv without a shell, records it exactly, and seals the
  exit code, a digest of the output and whether `--expect` matched.
- `--expect` is matched against standard output. Use `--expect-stderr` when the
  proof of the bug is printed to standard error, and `--expect-exit N` when the
  command is meant to fail. An error message from a broken script is no result.
- Your host approves the command as usual; the witness is not a way around that.
- `--net loopback-only` lets it reach only this machine (Linux and macOS). Use it whenever the run needs no other host.
- Show the wrong **decision** or the **gain** with a harmless input, and stop
  there. No payloads, no exploit chains, no testing of live systems or other
  people's instances, no real secrets.
- The command must exercise the real code. A command that only prints the
  expected text is visible in the record, fails review, and proves nothing.
- A command that does not start is an error and leaves no record.

### S7. Search for prior reports

Call `fva_search_prior_art` over the vendor's advisories, changelog and the
commits after the revision you analysed. If a hit is a prior report of the same
issue, list it in `priorArt.matches` with the record's ID, file and line.

### S8. Record and gate the finding

Call `fva_record_finding` with a version-2 finding:

```json
{
  "schemaVersion": 2,
  "id": "F-1",
  "title": "One sentence",
  "gain": "privilege-escalation",
  "claimSource": "vendor",
  "attacker": { "role": "clerk", "isOperator": false, "baseline": "cannot approve invoices", "gainBeyondBaseline": "approves invoices" },
  "evidence": {
    "counterexample-holds": ["ev_..."],
    "model-matches-code": ["ev_..."],
    "wrong-decision-reproduced": ["ev_..."],
    "claim-is-the-vendors": ["ev_..."],
    "attacker-below-baseline": ["ev_..."],
    "gain-demonstrated": ["ev_..."],
    "no-prior-report": ["ev_..."]
  },
  "configuration": { "preconditions": [ { "setting": "NAME", "value": "v", "controlledBy": "default", "evidence": ["ev_..."] } ] },
  "priorArt": { "matches": [] }
}
```

Then run `<cli> gate <exportDir>/findings/F-1.json --replay`
from your shell: it re-runs every cited reproduction and
holds the finding if any no longer matches.

### S9. Review

A second agent, given the code, the vendor docs and the finding's claims (not
your reasoning), records `fva_record_review` verdicts. A contradiction must cite
evidence in `citations`, and list in `disputes` the evidence IDs that the finding
cites for the claim. It marks the claim `DISPUTED` until a person decides, also in
any other finding that uses the same evidence. Do not record a disputed finding
again under a new ID.

### S10. Hand it to a person

`fileableAs` means that the records are complete. No tool can tell whether a
command exercises the real code, whether the theorem describes the bug, or who
wrote a file that is cited as the vendor's. The result lists those questions in
`humanReview`. Show every one to the user and let them decide.

## Wording

| Settling record | You may write |
| --- | --- |
| `inferred` only | "The model predicts ..." |
| `derived` | "The source suggests ...", and name what is unchecked |
| `observed` | "Observed: ...", with the command and the result. "Confirmed" only after the user has read the command in `humanReview` and agrees that it runs the real code |

In a report to a vendor, lead with the reproduction and the affected version. Put
theorem names and models in an appendix: a triager cannot run Lean.

## Severity

Set severity only for a finding that is ready to report as a vulnerability:

- Start from the gain: host code execution or other users' secrets is critical or
  high, cross-tenant data is high or medium, a named information leak is medium or
  low.
- Lower it one step when the attacker needs an authenticated role with broad
  rights, and another when a paid-plan feature or ordinary admin action is needed.
- Never raise severity for a configuration the vendor documents as unsafe.

## Version 1 findings

`fva_record_finding` still accepts the earlier free-text record (no
`schemaVersion`). It is kept only to re-read old records; do not use it for new
findings, because its answers are your own and the gate cannot check them.
