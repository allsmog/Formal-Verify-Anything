# Rust closure live example

Requires an installed `rustc`. No network access and no Cargo.

```
node formal/scripts/rust-closure.mjs demo
```

The script stages copies of `demo/` in temporary directories, compiles them
with rustc to dep-info and metadata only, and prints the conservative and
reduced decisions for these scenarios:

| Scenario | Expected decision |
| --- | --- |
| unchanged | reuse |
| docs-only (`README.md`) | reuse (conservative tree says stale) |
| hidden-definition (`src/hidden.rs` constant) | stale |
| hidden-doc-comment (`src/hidden.rs` comment) | stale (byte-exact) |
| data-table (`include_str!` input) | stale |
| missing-input (`data/table.txt` removed) | stale |
| env-dependency (`FVA_DEMO_PROFILE` set) | stale |

See `formal/docs/rust-closure.md` for the record format and limitations.
