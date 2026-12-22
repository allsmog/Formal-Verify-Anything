# Lean provider, portable bundle and trusted replay

This covers register items FVA-015, FVA-016, FVA-017 and FVA-032. Fresh checks share the
[Lean statement comparison](claim-review.md) used by the engine and the CLI.

| Module | Role | Runs a process |
|---|---|---|
| `src/providers/lean.mjs` | Typed final-check provider: describe, prepare, two fresh checks, kernel replay | Yes, sandboxed Lean only |
| `src/receipts/lean-bundle.mjs` | Deterministic export and inspection | No |
| `src/receipts/lean-replay.mjs` | Trusted clean replay of one bundle | Yes, through the provider |
| `scripts/replay-v2.mjs` | Recheck all 28 archived v2 successes | Yes, through replay |

## Authority model

Three operations have different authority:

- **Inspect** (`inspectLeanBundle`) reads only the bundle directory. It checks
  the inventory, canonical manifest bytes, sizes and digests. It never spawns a
  process, loads code, follows a symlink or fetches a URL. A linked bundle,
  `objects/` or `objects/sha256/` directory is refused as `malformed`.
- **Export** (`exportLeanBundle`) reads the proof, the approved problem and the
  local pin files. It refuses secret-like strings and host home paths.
- **Replay** (`replayLeanBundle`) is the only operation that compiles. It
  trusts only three inputs:
  1. an exact manifest SHA-256 supplied by the caller over a separate channel,
  2. approved problem records loaded locally by the caller, and
  3. the locally installed pinned environment (`lean-toolchain`,
     `lakefile.toml`, `lake-manifest.json`, `FormalVerify/Bridge.lean`) and
     local `FormalVerify.*` model sources.

Everything the bundle says about itself is either compared against those
trusted inputs or ignored. `producerClaims` is display text only, and every
receipt records `producerClaimsUsed: false`.

## Bundle layout

```text
bundle/
  manifest.json             canonical JSON plus a trailing newline
  objects/sha256/<64 hex>   exact original bytes
```

Exactly two object roles exist: `problem` (canonical JSON of id, statement,
imports and opens) and `proof-source` (the exact standalone `.lean` bytes). A
compiled module, cache, script or any other role is malformed, so it cannot be
smuggled in. The single root is the proof source digest. Export contains no
timestamps or absolute paths, so the same inputs always yield the same manifest
digest. Inspection rejects unlisted files, missing objects, symlinks,
non-canonical manifests (which also rules out duplicate keys), oversize input
(4 MiB manifest, 10,000 objects, depth 64, 256 MiB per object, 1 GiB total) and
digest mismatches. An unknown `version` is returned as metadata only with
`admissible: false`.

## Replay procedure

1. Require a lowercase 64-hex trusted digest. Otherwise `REFUSED trusted_digest_required`.
2. Inspect. Any failure is `REFUSED inspection_<reason>`. A digest other than
   the trusted one is `REFUSED manifest_digest_mismatch`.
3. Look up the theorem in the approved records (`unapproved_theorem`) and
   re-run `validateProblem`. The bundled problem, statement digest, imports
   and opens must equal the approved record exactly
   (`statement_binding_mismatch`). The heartbeat budget must equal the
   approved one (`budget_mismatch`).
4. Compare the bundle's environment claims with local pin digests
   (`environment_pin_mismatch`, `dependency_unavailable`). Re-digest local
   model modules and run the existing model source guard
   (`model_binding_mismatch`, `model_guard_rejected`).
5. Re-run `validateStandalone` on the exact proof bytes against the approved
   statement (`guard_rejected`).
6. Run two fresh, sandboxed Lean processes, each over its own read-only scratch
   file with the approved signature and guarded theorem, with an allowlisted
   environment (`COMPILER_ENV_ALLOWLIST`). Each result goes through
   `assessBoundFinal`. A missing or duplicate binding marker, errors, non-benign
   warnings, a missing audit and any axiom outside `propext`,
   `Classical.choice` and `Quot.sound` reject. The first failure stops.
7. Decide with the [separate kernel replay](kernel-replay.md) of the second run's
   export. The two compilations can only reject.
8. Re-digest pins and models. Any change is `REJECTED environment_changed_during_replay`.

The receipt status is `VERIFIED`, `REJECTED` or `REFUSED`, with a reason, both
check records (native stdout with scratch paths replaced by `<scratch>`), the
local environment digests and the limitations list.

## Public functions for CLI wiring

```js
import { describeLeanProvider, prepareLeanFinal, checkLeanFinal, admitLeanFinal,
  compileLeanFresh, readPinnedEnvironment } from './src/providers/lean.mjs';
import { exportLeanBundle, buildLeanBundle, inspectLeanBundle } from './src/receipts/lean-bundle.mjs';
import { replayLeanBundle } from './src/receipts/lean-replay.mjs';
import { replayV2Successes, parseReplayV2Args } from './scripts/replay-v2.mjs';

const { bundleDir, manifestSha256 } = await exportLeanBundle('out/bundle', {
  problem, source, heartbeats, projectRoot });            // deliver manifestSha256 separately
const view = await inspectLeanBundle('out/bundle');      // no subprocess
const receipt = await replayLeanBundle({ bundleDir: 'out/bundle',
  trustedManifestSha256, trustedProblems, heartbeats, projectRoot });
```

`compile` is injectable on `checkLeanFinal`, `admitLeanFinal`,
`replayLeanBundle` and `replayV2Successes` with the `compileLean` signature.
Tests use this; production callers should leave it unset.

## Historical v2 recheck

```sh
node formal/scripts/replay-v2.mjs --output /tmp/v2-replay.json
node formal/scripts/replay-v2.mjs --only codex/mathd_algebra_176 --timeout-ms 300000
```

The script loads the frozen holdout through `benchmarks/v2/suite.mjs` (hash
checked), the pinned run `2026-11-25T17-54-58-148Z-paired-24-b529a43c` and its
retained proof files. It does not import any proposer, model or network code.
For every SOLVED row (28 across both arms) it checks the recorded source hash,
exports a bundle into a temporary directory, replays it with the digest it just
computed and records `VERIFIED`, `REJECTED`, `REFUSED` or `UNAVAILABLE` with a
reason. Rejected rows keep native output. The summary is `VERIFIED` only when
all 28 were attempted and all passed; `--only` runs are `PARTIAL`. Exit code is
nonzero otherwise. `--output` never overwrites an existing file.

## Tests

```sh
cd formal && node --test test/lean-replay.test.mjs
cd formal && FVA_INTEGRATION=1 node --test test/lean-replay.test.mjs
```

The offline suite uses synthetic fixtures and a fake compiler that emits real
JSON diagnostics through `parseLeanOutput`. The integration test replays
`mathd_algebra_176` from both arms with real Lean and confirms a false synthetic
theorem is rejected.

## Limitations

- Fresh checks compare exact source text and separately elaborated types.
  Both declarations use the same imported definitions and Lean installation.
- Mathlib and the toolchain are bound by pin-file digests. Installed bytes under
  `.lake` and the elan home are trusted rather than rebuilt or hashed. Local
  modules must be built from the source on disk; a stale one is refused.
- Lean runs in a sandbox. Lake itself does not, and `lake env` is assumed not to
  fetch when packages are installed. Resource ceilings need an outer profile.
- The compilations and the replay use one Lean kernel on one machine. They are not
  independent checkers.
- A bundle exported under an older validation policy is refused as malformed.
  Export it again from its proof source.
- There is no signature or attestation. Authenticity rests on the separately
  supplied digest. In `replay-v2.mjs` that digest is computed by the same
  process from repository bytes, so it proves bundle round-trip integrity and
  fresh acceptance, not provenance.
- The per-bundle wall-clock budget (15 minutes by default) is checked between
  calls; each call keeps its own stricter timeout (30 s default).
- Counterexample evidence, redaction manifests, attestations and job journals
  are out of scope.
