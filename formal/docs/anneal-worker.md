# Guarded native Anneal worker (scalar pilot)

Status: experimental. Nothing in this worker qualifies Anneal, the scalar fixture or any
host. A completed run is recorded as "inspection completed" at best and is never
promotable. Base B (FVA-024), the separate correspondence audit (FVA-026) and an outside
reviewer remain required.

## Scope

- One subject only: the reviewed scalar fixture `zero() -> u64` at the research pin
  `5dfc2027737adab6685d99bdaa37ea2b63fb5503`, with the four input digests and the one-digit
  variant digest in `formal/src/providers/anneal/schema.mjs`.
- One host profile only: x86_64, glibc 2.17 or later, Linux, unprivileged user.
- Two native stages only, taken verbatim from `SCALAR_ARGV` in
  `formal/src/providers/anneal/plan.mjs`: `cargo-anneal verify` and `cargo-anneal inspect`.
  The correspondence audit is out of scope here and is never run by this worker.
- No caller-supplied commands, arguments, paths or environment reach a child process.

## Files

| File | Role |
|---|---|
| `workers/anneal-linux/run.mjs` | CLI: `--preflight` (never executes) and `--execute` |
| `workers/anneal-linux/native-config.mjs` | Pure validation of the administrator configuration and file ownership |
| `workers/anneal-linux/native-preflight.mjs` | Host probe, file hashing, resource checks. No process creation |
| `workers/anneal-linux/native-exec.mjs` | Bounded stage runner, process-group kill, host-side diagnosis |
| `formal/test/anneal-native.test.mjs` | Offline negative and behavior tests with an injected fake spawn |

## Administrator provisioning

A local administrator writes `/etc/fva/anneal-worker.json` (kind
`fva.anneal.worker-config/1`). Execution reads only this path. The file, every executable,
the launcher, both input roots and every input file must be owned by uid 0, must not be
group or other writable, must be regular files or directories reached without following a
final symbolic link, and executables must not carry set-id bits.

Every directory above those paths, up to `/`, must be a real directory owned by uid 0 that no
other user can write. A sticky directory such as `/tmp` is accepted. A symbolic link anywhere
in the path is refused, so write `/usr/bin/...` and not `/bin/...` where `/bin` is a link. The
directories above `outRoot` may also belong to the worker's own uid.

Required fields, with no extras permitted:

- `workerId`: lowercase identifier.
- `lock`: the provisioning lock accepted by `workers/anneal/pins.mjs`
  (`checkProvisioningLock`). The worker additionally refuses any revision other than the
  research pin, including a separately qualified later revision, because only the research
  pin has a reviewed policy.
- `executables`: absolute paths for exactly `cargo-anneal`, `anneal-audit` and `lean`.
  Each file is hashed and compared to `lock.executables`.
- `launcher`: `{ name, path, args }` for the administrator's sandbox launcher. Its digest
  must also appear in `lock.executables` under `name`. `args` must contain exactly one
  `{input}` and one `{out}` argument; the worker substitutes the read-only input root and
  the fresh per-run output directory. Options that visibly share the network, IPC or PID
  namespace are refused. The launcher must expose the executables at the same absolute
  paths, map `{input}` read-only at `/input` and `{out}` at `/out`, and enforce the budget.
- `inputRoots`: `{ base, variant }`, disjoint, each holding exactly the four fixture files.
- `outRoot`: a directory owned by the worker's own uid with mode 0700, disjoint from the
  inputs and executables.
- `controls`: every name in `REQUIRED_CONTROLS` from `workers/supervisor/controls.mjs`
  set to `true`. These are the administrator's declared supervisor guarantees. A missing
  or false control fails closed.
- `budget`: `wallSeconds`, `memoryBytes`, `cores`, `scratchBytes`, `processes`, each at or
  below `SCALAR_BUDGET`.

## What execution checks before spawning

`--execute` recomputes the full preflight on the current host and refuses unless all of
the following hold:

1. Runtime host is Linux, x64, glibc detected, and the process is not root.
2. Configuration is administrator owned, strictly parsed (duplicate keys rejected) and valid.
3. Every executable and the launcher hash to the locked digests.
4. All four inputs hash to the pinned fixture digests (or the reviewed variant `lib.rs`
   with `--variant`) through `planScalarPilot`.
5. Total memory, available cores and free space under `outRoot` meet the budget.
6. A single-run lock `outRoot/.fva-anneal.lock` is created exclusively. A leftover lock
   after a crash blocks further runs until an administrator removes it.

Only a preflight report produced by `collectPreflight` in the same process can authorize
`executeRun`; a hand-built object is refused.

## During and after the run

- Children start through the launcher with `shell: false`, a new process group and an
  environment of only `PATH`, `LANG`, `LC_ALL` and `TZ`. Nothing is inherited.
- One wall clock deadline covers both stages. Timeout, cancellation (SIGINT or SIGTERM)
  and output over 4 MiB per stream kill the whole process group. The stage then ends within
  two seconds, even when a process that left the group still holds the output open. Only the
  launcher's PID namespace can end such a process.
- Inputs, executables and the launcher are rechecked after the run. Any change records
  `inspection_failed`.
- Outputs under `outRoot/<run-id>/out` are hashed without following links. Logs go to
  `outRoot/<run-id>/logs`. The record goes to `outRoot/<run-id>/record.json`
  (`fva.anneal.native-run/1`), written exclusively.
- The journal from `createJournal` records `recorded` or one non-pass terminal.
- `diagnose` reports what the host can establish. For the variant, a verified status is
  reported as `variant-certified-zero` and a `proof_failed` status only as needing
  attribution, since a rejection alone is inconclusive (FVA-021).
- A verified receipt counts only when its root, expected claim, `lib.rs`, `Spec` and `Proof`
  digests equal what this host hashed. Otherwise the finding is `receipt-subject-mismatch`.
- `classifyBaseRun` is applied with provisioning and supervisor manifest marked not
  established, so a base run remains `incomplete` until image, compiler build IDs and
  system libraries are self-reported and a trusted supervisor manifest exists.

## Exit codes of `--execute`

| Code | Meaning |
|---|---|
| 0 | A base run was recorded with finding `native-run-completed` |
| 1 | Any other finding, including `variant-certified-zero`, or a run that did not finish |
| 2 | Refused before any process started |
| 3 | The variant was rejected and the cause still needs the edit control (`variant-rejected-needs-attribution`) |
| 64 | Usage error |

A variant run never exits 0. Code 3 is the expected result of a variant run, and it is not a
pass until `evaluateEditControl` attributes the rejection.

## Preflight from macOS

```text
node workers/anneal-linux/run.mjs --preflight --config <path-to-a-copy-of-the-config>
```

This creates no process and writes nothing. On macOS it always reports `wrong-host`, and
it still reports configuration, ownership, digest and plan problems. Exit code 0 means
ready, 2 means refused, 64 means a usage error.

## Limitations

- Network isolation, memory, core, process and scratch limits are enforced by the
  administrator's launcher, not by Node. The worker relies on the declared controls and
  the sandbox probe digest in the lock and does not itself probe for network access.
- Ownership checks of input files and the rehash after the run detect modification of
  the snapshot but do not make it immutable.
- Native inspect output is checked only for being a strict JSON object. Its fields are not
  yet mapped, so policy violations from the native inspector are recorded as unknown.
- The retained-artifact audit in `formal/src/providers/anneal/inspect.mjs` needs a role
  inventory that this worker does not yet build.
- No end-to-end execution test exists offline, because the pinned input bytes are not in
  this repository. Execution has not been run on an admitted Linux host.

## Offline recheck

Use [the retained run check](anneal-postflight.md) on completed worker output.
It can compare a separate pin and can run without a Linux execution host.
A direct upstream tool invocation has no FVA supervisor record. Inspect such
a receipt with `node bin/fva.mjs inspect-anneal receipt.json --json` and keep
it separate from worker evidence.
