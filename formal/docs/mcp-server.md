# MCP server

`formal/src/mcp-server.mjs` serves FVA's tools to an agent over stdio. It has no
npm dependencies. The agent proposes models and proofs; Lean checks them. Only
`fva_verify` can return `VERIFIED`.

## Register

The server needs Lean 4.24.0, the Mathlib cache and the built FVA modules.
`fva_doctor` reports what is missing. `node formal/src/cli.mjs prepare` installs the
cache (about 6 GB) and builds. No MCP tool downloads anything.

| Client | Command |
| --- | --- |
| Claude Code | `claude mcp add --scope user fva -- node /abs/path/formal/src/mcp-server.mjs` |
| Codex | `codex mcp add fva -- node /abs/path/formal/src/mcp-server.mjs` |
| Any MCP client | Register `node /abs/path/formal/src/mcp-server.mjs` as a stdio server. See [`mcp.json`](../../mcp.json). |

`node formal/src/cli.mjs setup --agent claude --apply` runs the Claude Code
command and copies the skill to `~/.claude/skills/formal-verify-anything`. The
Claude Code plugin in `.claude-plugin/` does both through the plugin manager.

A checkout uses itself for builds, models, receipts and the ledger. A plugin install
uses `~/.formal-verify-anything/workspace`. Set `FVA_ROOT` to use another folder. The
CLI follows the same rule. `fva_doctor` returns `root` and `cli`, the exact command
prefix for this install.

## Counterexample search

`fva_refute` tests a statement on generated values with Plausible, a Lean library that
Mathlib already includes. It takes the same problem object as `fva_check`, and optional
`setup` tactics, `tests` (1000), `maxSize` (100) and `seed` (1).

| Status | Meaning |
| --- | --- |
| `COUNTEREXAMPLE` | These values break the statement. Prove it with `fva_verify` and role `counterexample`. |
| `NONE_FOUND` | No tried value breaks it. This proves nothing. |
| `GAVE_UP` | The hypotheses almost never held, so little was tested. |
| `NOT_TESTABLE` | Lean cannot evaluate the statement, for example an existential. |
| `TIMEOUT`, `ERROR` | The search did not finish, or the statement did not elaborate. |

The search is never sealed in the ledger, and the filing gate cannot cite it.

## Test a model against the code

A proof is about the model. `test-model` checks that the model gives the same answers as
the code on shared inputs. It is a CLI command and not an MCP tool, like `witness`, so your
host approves the command that runs your code.

```bash
node formal/src/cli.mjs test-model clamp.json --target src/clamp.mjs -- node driver.mjs
```

```json
{
  "id": "clamp",
  "imports": ["FormalVerify.Models.Clamp"],
  "opens": ["FormalVerify.Models.Clamp"],
  "tests": 1000,
  "functions": [{
    "name": "clamp",
    "lean": "clamp",
    "inputs": [{ "type": "Nat", "max": 20 }],
    "planted": ["fun n => clamp (n + 1)"],
    "relaxations": []
  }]
}
```

- `lean` is one line of Lean. Inputs can be `Nat`, `Int`, `Bool`, `String`, `List T` and
  `Option T`. Build other values in the expression: `fun u a => handler ⟨u, a⟩`.
- An input can set `max` (numbers), `pieces` (the strings that text is built from),
  `maxLength`, and `values` (extra values to try). Boundary values come first, then random
  values from `seed`.
- `planted` lists wrong versions of the function. At least one is required. If the run does
  not catch each of them, the inputs could not have noticed a wrong model.
- `relaxations` states in words each way in which the comparison is looser than equality.

The command reads one line for each input, `{"function": "clamp", "args": [7]}`, and prints
one line for each: `{"value": 5}`, or `{"refused": true}` when the code throws or says no.
A refusal equals `none` in the model.

| Status | Meaning |
| --- | --- |
| `AGREED` | Every answer was the same, and each planted error was caught. Exit code 0. |
| `DIFFERENT` | At least one answer differs. The report shows the shortest inputs, each run again alone. |
| `WEAK` | The answers agree, but a planted error was not caught. |

This is testing. Agreement covers only the inputs that were tried. The report goes to
`.fva/comparisons/<id>.json`. It is never sealed, and the filing gate cannot cite it.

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
Lake. A model may hold imports of `Init`, `Std`, `Mathlib`, other models or
`FormalVerify.Security.Sql` (definitions for query models), and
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
model back in `FormalVerify/Models/`, build it with
`lake build FormalVerify.Models.<Name>`, and run
`node formal/src/cli.mjs verify problem.json <id>.lean`.

The status is `VERIFIED`, `REJECTED`, or `UNAVAILABLE` when Lean could not run, ran
out of time, or found an import that is not built. `UNAVAILABLE` says nothing about the proof.

A receipt records the proof's `role`. The default is `property`: the theorem
states that the code keeps a rule. With `role: "counterexample"`, the theorem
shows the model breaking a rule, and the receipt adds `evidence: "model-only"`.
A counterexample about a model is not a confirmed defect until the real code
shows the same wrong decision.

## Findings and the filing gate

`fva_record_finding` takes a security finding record and an absolute
`exportDir`. It resolves the record's counterexample receipts against
`exportDir`, runs the filing gate, and writes `<exportDir>/findings/<id>.json`.
Only a version-2 finding, which cites [sealed evidence](#evidence-ledger-finding-schema-version-2),
can pass. A version-1 record is always `HELD`, with the first blocking
classification and every reason:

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
| `UNSEALED_EVIDENCE` | Nothing else blocks it, but its evidence is typed into the record. Record it as version 2. |

`node formal/src/cli.mjs gate <finding.json>` runs the same gate without the MCP
server. It exits 0 only for a version-2 finding that is ready to report. The record format and the
steps that fill it are in
[`skills/formal-verify-anything/security.md`](../../skills/formal-verify-anything/security.md).

## Evidence ledger (finding schema version 2)

Every evidence-producing tool seals a record into `<FVA_ROOT>/.fva/ledger/`:
`records/<evidenceId>.json` and an append-only `chain.jsonl`. Each chain entry
carries an HMAC over the record digest and the previous entry, keyed by
`<FVA_ROOT>/.fva/ledger.key` (created on first use, mode 0600). A record's ID is
derived from its content digest, so an edited record is a different record; an
entry written without the key fails its MAC. `head.json` seals the number of
entries, so removing the newest ones is noticed. `fva_ledger` (or
`node formal/src/cli.mjs ledger verify`) checks the length, every link, MAC and
digest. While a ledger does not verify, no new entry is added and every finding is
`NOT-ESTABLISHED`. A ledger made before head files needs one manual step after you
have checked its entries: `node formal/src/cli.mjs ledger adopt`. Restoring an older
copy of the whole ledger cannot be detected from these files.

| Producer | Predicate | Authority | Confidence |
| --- | --- | --- | --- |
| `fva_verify` (VERIFIED only) | `fva.proof` | `lean-kernel` | `inferred` |
| `fva_cite_source` | `fva.source-citation` | `filesystem-read` | `derived` |
| `fva_cite_source` with `about` | `fva.model-fidelity` | `filesystem-read` | `derived` |
| `fva_search_prior_art` | `fva.prior-art` | `corpus-search` | `derived` |
| `cli.mjs witness` | `fva.reproduction` | `process-execution` | `observed` (if the run completed) |
| `fva_record_review` | `fva.review` | `agent-assertion` | `inferred` |

`fva_cite_source` and `fva_search_prior_art` read only files inside the folders
that the client reports as open (MCP `roots`), the server's current directory, and
`FVA_SOURCE_ROOTS` (a path-delimited list).

The witness is deliberately a CLI command, not an MCP tool: an MCP tool that runs
arbitrary commands would bypass the host's approval of shell commands. Run it from
the agent's shell. It never uses a shell itself, records the exact argv, and with
`--net loopback-only` lets the command reach only this machine. On Linux it uses a
fresh user and network namespace (`unshare -rn`, loopback brought up), on macOS a
`sandbox-exec` profile that refuses other addresses and name lookups. A command
that does not start is an error and is not recorded.

A version-2 finding (`fva_record_finding` with `schemaVersion: 2`) lists claims
and evidence IDs; the gate in `formal/src/claims.mjs` holds the requirements and
returns `tier` (`VULNERABILITY`, `HARDENING`, `NOT-ESTABLISHED`) and `fileableAs`.
`node formal/src/cli.mjs gate <finding.json> --replay` re-runs every cited
reproduction. A proof record counts only if it was made with the
[kernel replay](kernel-replay.md); verify older proofs again.

## Checking the gate itself

- `node formal/scripts/bench-gate.mjs` runs the gate over labelled cases (the
  synthetic public split by default, or `--cases DIR` for a private split) and
  exits 1 on any case whose tier or readiness changed.
- `node formal/scripts/mutate-gate.mjs` flips one operator at a time in the gate,
  ledger and evidence code and reports any mutant the tests do not kill.

## Opt-in offline review

Set `FVA_REVIEW_ROOT` to an absolute, host-controlled directory of review bundles. Place each package in a direct child directory with a short alphanumeric ID (hyphen and underscore may follow the first character). Keep this registry separate from candidate-controlled files. Without this option the tool list stays unchanged.

- `fva_inspect` takes `{"bundleId":"case01"}`.
- `fva_explain` takes `{"receiptId":"case01"}`.
- `fva_replay` takes `{"receiptId":"case01","profile":"finite-local"}` and returns a plan.

The host maps these names to directories. Use the returned receipt digest to pin the actual record. The interface refuses execution, arbitrary paths, grants and custom profiles. Review tools return bounded summaries. Producer text is untrusted data. No tool approves a contract. Keep write access to the local trust store outside agent processes.
