# Agent run: n8n path containment

This example records a defensive verification run. An agent with the FVA MCP
tools, the `formal-verify-anything` skill and its usual file and shell tools proved
that a POSIX model of n8n's path-containment check is sound.

## Setup

- **Agent:** Claude Code in headless mode (`claude -p`), model Claude Opus 5.5.
- **Project:** `packages/@n8n/backend-common/src/utils/path-util.ts` and its unit
  test, from n8n-io/n8n@5ddb1317d (the latest master on 2026-11-29).
- **Tools:** Read, Write, Edit, Glob, Grep, Bash, Skill and the six `fva_*` MCP
  tools. Web search, web fetch and subagents were off. No tool input names the
  FVA repository.
- **Task:** state and prove the guarantees of `isContainedWithin`,
  `safeJoinPath` and `pathSegmentsBetween`, which n8n's file-access restrictions
  use. Report a case that cannot be proved as a hardening item. Model POSIX only.

## Result

| Measure | Value |
| --- | --- |
| Wall time | 19.0 minutes |
| Cost reported by Claude Code | $3.51 |
| Tool calls | 46 (15 `fva_check`, 9 `fva_verify`) |
| Theorems verified | 9 of 9 |

The main theorems quantify over every raw path string and every working directory:

| Theorem | Guarantee |
| --- | --- |
| `isContainedWithin_sound` | A `true` result means that the resolved child is the resolved parent or lies below it, component by component. A shared string prefix is never enough. |
| `isContainedWithin_complete_nonroot` | For a parent that is not `/`, every contained path is accepted. |
| `safeJoinPath_sound` | A returned path is inside the parent, whatever `path.join` does. |
| `safeJoinPath_progress` | For a non-root parent and arguments without `..` segments, the join succeeds, so the check does not just refuse everything. |
| `pathSegmentsBetween_correct` | Returned segments rebuild the descendant exactly, and none is empty, `.`, `..` or contains `/`. |
| `resolve_canonical` | Resolution leaves only well-formed segments. |
| `root_parent_false_negative` | **Hardening item:** a parent that resolves to `/` contains only `/` itself. |
| `isContainedWithinFixed_iff` | A one-line change makes the check exact for every input, root included. |
| `conformance_jest_cases` | The model gives the same answers as the cases in n8n's own unit test. |

The spec, `Contained`, compares resolved segment lists with a list prefix. The
implementation compares strings with `startsWith`. The soundness theorem relates
the two, so it is not true by definition.

## The hardening item

When the parent resolves to `/`, the code appends a separator and compares with
`"//"`, which no resolved path starts with. Every child except `/` is refused.
This fails closed: it refuses access and never grants it. An operator who sets
an allowed path of `/` gets "Access to the file is not allowed" for every file,
and `safeJoinPath('/', 'etc')` throws "Path traversal detected". The report
proposes a one-line change that is proved exact for all inputs.

## Checks against the real code

The agent's `output/confirm-real-code.cjs` runs the function bodies from
`path-util.ts` with Node.js `path.posix`. Over 200,000 random path pairs it found
0 wrong accepts. All 38,552 wrong refusals had a root parent, and the proposed
change matched the spec on every pair. Each of the 9 proofs was rechecked outside
the agent's session with `node formal/src/cli.mjs verify` and returned
`VERIFIED`. The model has the same SHA-256 in all exports.

## Limits

Windows paths, symbolic links, case-insensitive or Unicode-normalizing file
systems, and changes between a check and the file operation are out of scope.
n8n handles symbolic links and the time of use in other code. The model is a
trusted input that a person must review. The report maps each definition to its
source lines.
