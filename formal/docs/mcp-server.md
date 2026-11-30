# MCP server

`formal/src/mcp-server.mjs` serves FVA's tools to an agent over stdio. It has no
npm dependencies. The agent proposes models and proofs; Lean checks them. Only
`fva_verify` can return `VERIFIED`.

## Register

The server needs a built checkout: Lean 4.24.0, the Mathlib cache and the FVA
bridge. See the [Quick start](../../README.md#quick-start). `fva_doctor` reports
what is missing.

| Client | Command |
| --- | --- |
| Claude Code | `claude mcp add --scope user fva -- node /abs/path/formal/src/mcp-server.mjs` |
| Codex | `codex mcp add fva -- node /abs/path/formal/src/mcp-server.mjs` |
| Any MCP client | Register `node /abs/path/formal/src/mcp-server.mjs` as a stdio server. See [`mcp.json`](../../mcp.json). |

`node formal/src/cli.mjs setup --agent claude --apply` runs the Claude Code
command and copies the skill to `~/.claude/skills/formal-verify-anything`. The
Claude Code plugin in `.claude-plugin/` does both through the plugin manager.

Set `FVA_ROOT` to use a different built checkout.

## Problems and proofs

A problem is the same object as in a manifest:

```json
{
  "id": "inc_le_limit",
  "statement": "theorem inc_le_limit (c : Counter) (h : c.value ≤ c.limit) : (inc c).value ≤ c.limit",
  "imports": ["FormalVerify.Models.Counter"],
  "opens": ["FormalVerify.Models.Counter"]
}
```

A proof is the tactic text after `:= by`, one tactic per line. The tactic guard
refuses comments, `#` commands, declarations, `set_option`, `sorry` and other
escapes, as it does for every proposer.

## Models

`fva_write_model` writes `FormalVerify/Models/<Name>.lean` and builds it with
Lake. A model may hold imports of `Init`, `Std`, `Mathlib` or other models, and
namespaces, inductive types, structures, `def`, `abbrev`, `instance` and
`deriving`. The model guard refuses theorems, lemmas, axioms, `sorry`, `opaque`,
`unsafe`, `partial`, `#` commands, macros and syntax extensions, `set_option`,
attributes other than `simp`, `reducible`, `inline` and `match_pattern`, and
references to the `IO`, `Lean`, `Meta`, `Elab` and `System` namespaces. Each
check and verification reads the model again and records its SHA-256.

A model is a trusted input. The kernel checks proofs about the model, not
whether the model matches the code. Each receipt says so and marks the model
`reviewed: false` until a person reviews it.

## Receipts

`fva_verify` compiles the standalone proof twice, in fresh Lean processes, and
runs the kernel dependency audit. It writes the proof, `receipt.json` and
`problem.json` to `.fva/receipts/<id>-<hash>/`. With `exportDir`, it also copies
them and the models into `<exportDir>/<id>/`. To recheck a proof later, put its
model back in `FormalVerify/Models/` and run
`node formal/src/cli.mjs verify problem.json <id>.lean`.

A receipt records the proof's `role`. The default is `property`: the theorem
states that the code keeps a rule. With `role: "counterexample"`, the theorem
shows the model breaking a rule, and the receipt adds `evidence: "model-only"`.
A counterexample about a model is not a confirmed defect until the real code
shows the same wrong decision.

## Findings and the filing gate

`fva_record_finding` takes a security finding record and an absolute
`exportDir`. It resolves the record's counterexample receipts against
`exportDir`, runs the filing gate, and writes `<exportDir>/findings/<id>.json`.
The gate returns `FILEABLE`, or `HELD` with the first blocking classification and
every reason:

| Classification | Meaning |
| --- | --- |
| `NO_COUNTEREXAMPLE` | No VERIFIED receipt with role `counterexample`. |
| `OUT_OF_THREAT_MODEL` | The attacker is an operator, or gains nothing beyond what the role can already do. |
| `CONFIG_DEPENDENT` | The finding needs an operator or admin setting, or does not hold in the default configuration. |
| `UNREACHABLE_INPUT` | The counterexample uses inputs the entry point does not deliver, or the path from the entry point is shown only in the model. |
| `HARDENING` | The broken claim was written by the prover, not promised by the vendor. |
| `NEEDS_REPRODUCTION` | No harmless reproduction against the real code with a command, an expected result and a different observed result. |
| `NEEDS_PRIOR_ART_CHECK` | No search of advisories, changelogs and recent commits. |
| `POSSIBLE_DUPLICATE` | The search found a possible prior report or fix. |

`node formal/src/cli.mjs gate <finding.json>` runs the same gate without the MCP
server. It exits 0 for `FILEABLE` and 1 for `HELD`. The record format and the
steps that fill it are in
[`skills/formal-verify-anything/security.md`](../../skills/formal-verify-anything/security.md).
