# Compiler-derived Rust closure (FVA-005, FVA-034)

`formal/src/review/rust-closure.mjs` captures the dependency closure that
rustc itself reports through dep-info, and uses it to refine the conservative
whole-tree comparison from `scope.mjs` without weakening it.

## Scope and safety

- Only the bundled crate in `examples/rust-closure/demo` is ever compiled. It
  is copied into a fresh temporary directory, and the compile is refused
  (`UNTRUSTED_SOURCE`) unless every demo file matches the bundled bytes or one
  of the fixed variants in `DEMO_VARIANTS`. Caller-supplied Rust is never
  compiled.
- rustc runs via `execFile` without a shell, with emitted outputs limited to
  dep-info and metadata, a timeout, and an environment reduced to
  toolchain locators (`PATH`, `HOME`, `RUSTUP_HOME`, `CARGO_HOME`,
  `RUSTUP_TOOLCHAIN`, `TMPDIR`) plus the declared `FVA_DEMO_PROFILE`.
- No network access. `FVA_RUSTC` selects a specific rustc binary.

## Record (`fva.rust-closure/1`)

Fields: crate name, root, edition and type; toolchain release and SHA-256 of
`rustc -vV`; ordered logical flags (the private output directory appears as
`<out>`); environment dependencies reported by rustc (escaped value or `null`
when unset); inputs sorted by UTF-8 path with SHA-256 and byte count;
blockers; status. `closureSha256` is the RFC 8785 digest of the record
without that field. Host paths are not embedded, so the same crate staged
in different directories has the same identity.

Blockers mark the closure `incomplete`: `INPUT_MISSING`, `INPUT_OUTSIDE`
(reported by base name only), `INPUT_SYMLINK`, `INPUT_NOT_FILE`,
`INPUT_CASE_COLLISION`, `CRATE_ROOT_UNREPORTED`, `TOOLCHAIN_UNKNOWN`.
An incomplete closure never permits reuse.

## Recheck

`recheckRustClosure(record, root)` does not compile. It rehashes every
recorded input, compares environment dependencies by name against the
environment a build would receive (values are never echoed) and compares the
toolchain identity. Result: `reuse`, `stale` (changed or missing input, env
or toolchain change) or `blocked` (invalid record, incomplete closure,
symlink, unavailable toolchain).

## Integration with the conservative comparison

`compareWithConservative({ base, head, record, recheck, shadow, crateDir })`
runs in shadow mode against `diffClosures` from `scope.mjs`:

- Reduced `stale` if a changed tree path is a closure input, a build-control
  file changed (`Cargo.toml`, `Cargo.lock`, `build.rs`, `rust-toolchain`,
  `.cargo/`), or the recheck is stale.
- The optimization is enabled only if the record is complete and valid,
  every closure input is present in the head snapshot with the recorded hash, a
  recheck passed and a fresh `shadow` recapture reports the same inputs and env
  names. Without `shadow` the reason is `SHADOW_MISSING`.
  Any miss reports `MISSED_DEPENDENCY` and the conservative decision stands.
- Unresolved tree entries or an unknown closure with no tree change produce
  `blocked`, never `reuse`.

## Limitations

- Hashing is byte-exact. A doc comment edit inside a closure file stales the
  result; only edits to files rustc never read (such as `README.md`) reuse.
- Stable rustc dep-info lists source files, `include_*!` inputs and
  `env!`/`option_env!` variables. It does not list extern crate binaries,
  proc-macro reads, linker inputs or build-script outputs. The demo has
  none, and build-control changes stay conservative.
- No sandbox denies undeclared reads during compilation. The design requires
  that before compiler-derived closure replaces broad invalidation outside
  this fixed demo, so `models.mjs` invalidation is left unchanged.

## Running

```
node formal/scripts/rust-closure.mjs demo      # all scenarios
node formal/scripts/rust-closure.mjs capture   # one record
cd formal && node --test test/rust-closure.test.mjs
```

Live tests are skipped when `rustc -vV` fails.

## Pinned crate checks

On macOS run `python3 formal/scripts/crate-pilot.py CACHE_DIR` from the
repository root. Supply a Cargo archive directory containing itoa 1.0.18,
ryu 1.0.23 and memchr 2.8.3. The script checks each archive digest and
extracts regular files under src into private temporary directories.
It invokes rustc directly without Cargo build scripts. The compiled
observation runs with network, subprocesses and file writes denied.

Each crate gets 65,536 inputs. The checks compare signed integer formatting,
a finite set of f32 decimal round trips and byte search against a direct
reference. They also check unchanged input, an unrelated guide and an edit
to a compiler-reported source. A comment edit tests byte sensitivity only.
These results say nothing about other build configurations or inputs.
