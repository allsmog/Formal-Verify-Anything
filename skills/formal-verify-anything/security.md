# Security mode

Use this mode for any claim about a security boundary, and for any finding that
may go to a vendor, a bug bounty or a vulnerability disclosure program (VDP).

A VERIFIED counterexample is a fact about a model. A vendor accepts a finding only
when a real attacker, through a real entry point, in a configuration the vendor
supports, gets something they could not get before. Each step below checks one of
these conditions. The filing gate (`fva_record_finding`, or
`node formal/src/cli.mjs gate <finding.json>`) holds any finding that skips one.

## Why this mode exists

Findings that are true about a model are rejected for these reasons:

| Rejection | What went wrong | Step that prevents it |
| --- | --- | --- |
| "Not a vulnerability": the attacker can already do this | The model let any caller call anything. It did not ask what that role can do with ordinary features. | S1 |
| "Not a vulnerability": needs an admin setting | An operator setting was modelled as attacker input. | S3 |
| "Informational": defense in depth | The prover wrote a guarantee that is stronger than what the vendor promises. | S2 |
| "Not a vulnerability": input cannot occur | The model accepted values (for example non-strings) that the entry point never delivers. | S4 |
| "Theoretical" | The evidence was a model and a reading of the source. Nothing ran. | S6 |
| "Duplicate" | No one checked advisories and recent commits. | S7 |

## S1. Threat model, before you model

Write this block in the report before you write a model:

- **Attacker:** the role, and the permissions that role has. Say if the role is an
  operator or administrator. An operator already controls the system, so an
  operator is not an attacker.
- **Baseline:** what this role can already do with ordinary, intended features.
  For example, a user who may write code or queries in the product already runs
  code or queries. Read the vendor's documentation for the role.
- **Entry point:** where the attacker's input enters, and the **input type** that
  entry point delivers (a string from a text field, a JSON body, a file).
- **Gain:** what the attacker gets that is **not** in the baseline. If you cannot
  name a gain, there is no vulnerability.
- **Vendor threat model:** quote the vendor's security documentation, advisory or
  disclosure policy that says this boundary matters.

## S2. Take the claim from the vendor

State the property in the vendor's terms. Quote its source: an advisory, the
documentation, a code comment or a test. If you write a stronger property, for
example "every value is escaped exactly once" when the vendor promises only "no
value reaches the query unescaped", label it `prover`. A stronger property that
fails is a hardening note, not a vulnerability.

## S3. Separate configuration from attacker input

Model operator and administrator settings (environment variables, instance
settings, allowlists, admin-only forms) as fixed parameters. Record the default
value of each one, and who controls each precondition:

| `controlledBy` | Meaning | Gate |
| --- | --- | --- |
| `attacker` | The attacker sets it. | passes |
| `default` | The shipped default. | passes |
| `license` | A feature of a paid plan. It is a supported configuration. | passes, with a note |
| `normal-use` | An ordinary, documented action of a privileged user that the finding relies on, for example the owner changing a role or configuring a feature. | passes, with a note |
| `operator`, `admin` | A non-default, security-relevant choice, for example enabling an unsafe mode or allowlisting extra modules. | holds as `CONFIG_DEPENDENT` |

Report a `CONFIG_DEPENDENT` finding as hardening or documentation, unless the
vendor says that setting is untrusted. Do not use `normal-use` for a setting the
vendor documents as unsafe.

## S4. Type the input at the entry point

Quantify over the inputs that the entry point delivers, not over every value that
the sink accepts. If a counterexample needs a value of another type (an object, a
number, a value with its own methods), show the real path that produces that value
from the entry point. Prove the path in the model, or read and run it in the real
code. Without such a path the finding is `UNREACHABLE_INPUT`.

## S5. Prove the counterexample

Verify the counterexample theorem with `fva_verify` and `role: "counterexample"`.
The receipt is marked `evidence: model-only`.

## S6. Reproduce it harmlessly against the real code

Run the real code (an existing unit test, a new unit test, or a small harness over
the exact released package version) with a **harmless** input that shows the
**wrong decision**. Examples:

- A validator accepts a value that its own contract rejects.
- A check computes a different host from the one the client connects to.
- A rewrite leaves a name unrewritten, so evaluation raises an error instead of
  returning the value.

Rules:

- Show the wrong decision, and stop there. Do not chain it to impact, and do not
  write a payload, an exploit, or input meant to cause harm.
- Do not test against live systems, other people's instances or third-party
  services. Use a local, current copy.
- Record the command, the expected result and the observed result.
- If you cannot reproduce it under these rules, the evidence stays `source-read`
  or `model-only`, and the finding stays held.

## S7. Search for prior reports

Search the vendor's published advisories, the changelog, the commits after the
revision you analysed, and open pull requests. List what you searched. A match
makes the finding `POSSIBLE_DUPLICATE`.

## S8. Record the finding and run the gate

Call `fva_record_finding` with the finding record. It writes
`<exportDir>/findings/<id>.json`. Only a `FILEABLE` finding leaves the project as a
vulnerability report. A held finding goes out, if at all, as what its
classification says: a hardening note, a documentation fix or a configuration
note.

The record:

```json
{
  "id": "F-1",
  "title": "One sentence",
  "claim": { "text": "the property", "source": { "kind": "vendor-advisory | vendor-docs | code-comment | test | prover", "reference": "where", "quote": "exact words" } },
  "threatModel": { "attacker": "role", "attackerIsOperator": false, "entryPoint": "where input enters", "inputType": "what it delivers",
    "baseline": "what the role can already do", "gain": "what it gets beyond that", "exceedsBaseline": true,
    "vendorThreatModel": "quote and source" },
  "configuration": { "defaultConfiguration": true, "preconditions": [ { "setting": "NAME", "value": "v", "controlledBy": "attacker | default | license | normal-use | operator | admin" } ] },
  "reachability": { "path": "entry -> ... -> sink", "inputDomainMatchesEntryPoint": true, "evidence": "model-only | source-read | reproduced" },
  "counterexampleReceipts": [ "relative/path/to/receipt.json" ],
  "reproduction": { "level": "model-only | source-read | reproduced", "benign": true, "command": "", "expected": "", "observed": "", "environment": "version" },
  "priorArt": { "searched": [ "what you searched" ], "matches": [] }
}
```

## Wording

| Evidence | You may write |
| --- | --- |
| `model-only` | "The model predicts ..." |
| `source-read` | "The source suggests ...", and name what is unchecked |
| `reproduced` | "Confirmed: ...", with the command and the observed result |

In a report to a vendor, lead with the reproduction and the affected version. Put
theorem names and models in an appendix: a triager cannot run Lean.

## Severity

Set severity only for a `FILEABLE` finding:

- Start from the gain: code execution or secrets is critical or high, other
  users' data is high or medium, and a weaker check with no shown gain is low.
- Lower it one step when the attacker needs an authenticated role with broad
  rights, and another step when a common but non-default setting is needed.
- Never raise severity for a configuration the vendor documents as unsafe.
