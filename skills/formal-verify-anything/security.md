# Security mode

Use this mode for any claim about a security boundary, and for any finding that
may go to a vendor, a bug bounty or a vulnerability disclosure program (VDP).

A VERIFIED counterexample is a fact about a model. A vendor accepts a finding only
when a real attacker, through a real entry point, in a configuration the vendor
supports, gets something they could not get before. This mode makes each of those
conditions a **claim**, and each claim is settled by **evidence that a tool
produced**, never by your own answer. The design is in
`formal/docs/evidence-fidelity-design.md`.

## The rule: tools produce evidence, you cite it

Every piece of support is an Evidence record sealed into the FVA ledger. Each
record carries its authority (what kind of process made it) and its confidence:

| Confidence | Meaning | Produced by |
| --- | --- | --- |
| `inferred` | true of a model only | `fva_verify` (a proof or counterexample) |
| `derived` | read from the real source, not run | `fva_cite_source`, `fva_search_prior_art` |
| `observed` | the real code did it | `node formal/src/cli.mjs witness` |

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
| `counterexample-holds` | an `fva_verify` record with `role: "counterexample"` | |
| `model-matches-code` | an `fva_cite_source` record with `about: {model, definition}` for **every** model the counterexample imports, made for the same model version | Re-cite after you change a model. |
| `wrong-decision-reproduced` | a witness run whose output matched | Any `--decision`. |
| `claim-is-the-vendors` | a citation with `sourceKind` `vendor-advisory`, `vendor-docs`, `code-comment` or `test` | Set `claimSource: "prover"` if you wrote the property yourself; the finding is then hardening. |
| `attacker-below-baseline` | a citation of what the attacker's role may do | `attacker.isOperator: true` refutes it. The gate cannot read what the citation means; a reviewer can. |
| `gain-demonstrated` | a witness run with `--decision gain --gain <same as finding.gain>` whose output matched | `gain: "none"` refutes it. |
| `config-supported` | a citation per precondition (the default, the license gate, or the doc) | `operator` or `admin` choices make the finding hardening. |
| `no-prior-report` | a complete `fva_search_prior_art` record | Each declared match must be a hit of that search. |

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

For claims about database queries, such as SQL injection, also write a provenance
manifest that lists every database sink with its `file:line`, snippet, Lean
symbol and mode, then run `node formal/src/cli.mjs check-model <manifest.json>`.
It fails on any sink in the source that the manifest does not account for, and
on a sink claimed as parameterized that still interpolates input. See
`examples/security/sqli/` for a worked example.

### S5. Prove the counterexample

Verify it with `fva_verify` and `role: "counterexample"`. The result names the
sealed `evidenceId`.

### S6. Reproduce it with the witness

From your shell, run the real code through the witness:

```bash
node <fva-root>/formal/src/cli.mjs witness --decision gain --gain privilege-escalation \
  --expect 'HTTP 200' --target /abs/path/of/the/file/under/test --net loopback-only \
  --cwd /abs/work/dir -- node repro.mjs
```

- The witness runs the argv without a shell, records it exactly, and seals the
  exit code, a digest of the output and whether `--expect` matched.
- Your host approves the command as usual; the witness is not a way around that.
- `--net loopback-only` runs it in a fresh network namespace where only
  127.0.0.0/8 is reachable. Use it whenever the run needs no other host.
- Show the wrong **decision** or the **gain** with a harmless input, and stop
  there. No payloads, no exploit chains, no testing of live systems or other
  people's instances, no real secrets.
- The command must exercise the real code. A command that only prints the
  expected text is visible in the record, fails review, and proves nothing.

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

Then run `node formal/src/cli.mjs gate <exportDir>/findings/F-1.json --replay`
from your shell (with `FVA_ROOT` set): it re-runs every cited reproduction and
holds the finding if any no longer matches.

### S9. Review

A second agent, given the code, the vendor docs and the finding's claims (not
your reasoning), records `fva_record_review` verdicts. A contradiction must cite
evidence and marks the finding `DISPUTED` until a person decides.

## Wording

| Settling record | You may write |
| --- | --- |
| `inferred` only | "The model predicts ..." |
| `derived` | "The source suggests ...", and name what is unchecked |
| `observed` | "Confirmed: ...", with the command and the observed result |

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
