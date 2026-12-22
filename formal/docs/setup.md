# Agent setup

`node formal/src/cli.mjs setup --agent <claude|codex|other> [--apply]` connects
FVA to an agent. It registers the MCP server through the client's own CLI and,
for Claude Code, installs the skill folder. The code is in
[`formal/src/setup.mjs`](../src/setup.mjs). The tests are in
[`formal/test/setup.test.mjs`](../test/setup.test.mjs).

## Dry run (default)

Setup registers the server of this checkout. Run
`node formal/src/cli.mjs prepare` first, or when `next` in the report says so.

Without `--apply`, setup launches no client and changes no file. It returns
the plan and a read-only `preview`:

| Field | Meaning |
| --- | --- |
| `plan.register` | The exact registration command. |
| `plan.probe`, `plan.unregister` | The commands used to check and to undo the registration. |
| `plan.config.location` | The file that the client CLI writes. Setup never reads or writes this file itself. |
| `plan.skill.to` | The explicit skill destination (Claude Code only). |
| `plan.skill.backupRoot` | Where a previous skill copy goes before it is replaced. |
| `preview.skill.action` | `install`, `replace`, `unchanged`, `refuse` or `manual`. |

The preview reads the skill source and the current destination to decide the
action. It does not run `claude` or `codex`. Readiness still runs the existing
`doctor` checks.

## Apply as a transaction

With `--apply`, setup runs these steps in order. The report lists each one in
`steps` with `ok`, what it changed and, on failure, a reason code.

| Step | What it does |
| --- | --- |
| `preflight` | Validates the skill source and destination, then asks the client whether an `fva` server exists (`mcp get fva`). |
| `register MCP server` | Runs `mcp add` only when the client reports no `fva` server. |
| `stage skill` | Copies the skill to `<workspace>/staging-<id>/` and checks the copy against the source digest. |
| `back up existing skill` | Moves a different existing copy to `<backupRoot>/<time>-<id>/formal-verify-anything`. |
| `install skill` | Moves the staged copy into place. |
| `verify` | Checks the installed copy against the source digest and asks the client again for the `fva` server. |

For Claude Code the workspace is `~/.claude/fva-setup`. It is outside
`~/.claude/skills`, so a backup is never loaded as a second skill. Codex has no
skill steps. Point Codex at `skills/formal-verify-anything/SKILL.md`, for
example from `AGENTS.md`.

### Rollback

Any failed step, or an interruption reported through the `onStep` callback,
undoes the completed steps in reverse order:

1. Remove the newly installed skill copy.
2. Move the backup back to the original destination.
3. Remove the staging copy and the empty backup folder.
4. Remove folders this run created, only if they are empty.
5. If this run attempted a registration, ask the client whether `fva` is present,
   run `mcp remove`, and confirm that it is gone. A registration that timed out
   after writing is removed too.

The report then has `status: "FAILED"`, `error` (`code`, `step`, `message`) and
`rollback` (`complete` and each action). When an action fails, `manualRecovery`
lists the exact command or move to finish by hand. The CLI exits 1.

### Rules that keep existing configuration safe

- An existing `fva` registration is never changed or removed, even on failure.
  If it points to another checkout, the report shows the removal command for
  you to run.
- If the client cannot be launched, times out, or answers the probe in an
  unrecognized way, setup stops in `preflight` with
  `REGISTRATION_PROBE_FAILED`. Nothing has changed at that point.
- A destination that is a symbolic link to this checkout counts as installed and
  is left alone. Any other link, including a dangling link, stops setup with
  `SKILL_DESTINATION_SYMLINK`. Setup never writes through a link.
- A skill source that contains links or special files stops setup with
  `SKILL_SOURCE_SYMLINK` or `SKILL_SOURCE_SPECIAL_FILE`. A source that overlaps
  the destination stops with `SKILL_PATH_OVERLAP`.
- A second run with nothing to change adds no registration, makes no backup and
  changes no file.
- Client output that reaches the report is limited to 600 characters, stripped
  of control characters and redacted for values that look like keys, tokens or
  passwords. The output of a successful probe is never reported, because it can
  list the server's environment.
- After a successful replacement the backup stays in place. The report gives its
  path. Delete it when you no longer need it.

### Reason codes

`REGISTRATION_PROBE_FAILED`, `REGISTER_FAILED`, `SKILL_SOURCE_MISSING`,
`SKILL_SOURCE_INVALID`, `SKILL_SOURCE_SYMLINK`, `SKILL_SOURCE_SPECIAL_FILE`,
`SKILL_TREE_TOO_LARGE`, `SKILL_PATH_OVERLAP`, `SKILL_DESTINATION_SYMLINK`,
`SKILL_DESTINATION_NOT_DIRECTORY`, `SKILL_DESTINATION_CHANGED`,
`SKILL_STAGE_MISMATCH`, `VERIFY_SKILL_MISMATCH`, `VERIFY_REGISTRATION_MISSING`,
`INTERRUPTED` and `STEP_FAILED`.

## What was tested and what was not

The tests run every path against temporary folders and fixture client adapters
that imitate `mcp get`, `mcp add` and `mcp remove` for both clients. They cover
the dry run, a fresh install, a second idempotent run, an interruption after
every step (with and without an existing skill, an existing registration or an
existing `~/.claude` folder), a failed and a timed out registration, a missing
client, a failed rollback, backup restoration, symbolic links and redaction. No
test launches a real client or touches a real home folder.

Not yet tested against the real `claude` and `codex` CLIs:

- The probe treats exit code 0 from `mcp get fva` as present, and a non-zero exit
  whose output says no server was found as absent. These output formats come
  from the clients' behavior as of this change and have not been recorded here
  against pinned client versions. If a client changes its message, setup stops
  safely in `preflight` rather than guessing.
- Concurrent edits by the client itself between steps are detected only where
  noted above (`SKILL_DESTINATION_CHANGED`, and the `already exists` answer to
  `mcp add`).

## Other clients (`--agent other`)

Setup does not edit configuration for other clients. The plan includes a
generic stdio profile in `plan.profile`, in the shape many MCP clients accept:

```json
{
  "mcpServers": {
    "fva": {
      "command": "node",
      "args": ["/absolute/path/to/Formal-Verify-Anything/formal/src/mcp-server.mjs"]
    }
  }
}
```

The same shape is in [`mcp.json`](../../mcp.json). Give the agent
`skills/formal-verify-anything/SKILL.md` separately.

### Client validation record

A client is listed as supported only after someone runs it with the profile
above and records the result here. `plan.profile.validatedClients` stays empty
until then. No additional client has been validated yet.

| Client | Version | OS | Date | Registered | Tools listed | `fva_doctor` call | Error recovery observed | Unsupported surfaces |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| (none yet) | | | | | | | | |

For each validation, record:

1. The exact client name, version and operating system.
2. Where the profile was placed and whether the client needed a restart.
3. Whether the client listed the FVA tools and completed one `fva_doctor` call.
4. What happened when the server path was wrong and when Lean was missing, and
   how the client showed the error.
5. Which surfaces did not work, for example skills, resources, prompts or
   capability negotiation. Without capability negotiation, offer read-only tools
   only.
6. How to remove the profile again.
