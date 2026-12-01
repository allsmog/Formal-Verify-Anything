# SQL injection query-model example

This example demonstrates how Formal Verify Anything models query-building code, cross-checks the model against JavaScript source files, proves a kernel-checked SQL injection counterexample for a vulnerable store, and proves a universal absence-of-injection theorem for the fixed store.

## Example application

Both versions implement a three-method SQLite store backed by `node:sqlite`:

- [`app-vuln/store.mjs`](app-vuln/store.mjs):
  - `searchUsers(name)` calls `buildUserQuery(name)`, which interpolates `name` into a template string (`WHERE username = '${name}'`). Passing `' OR '1'='1` leaks all rows from `users`.
  - `getOrderById(orderId)` uses a bound parameter (`?`).
  - `listProducts(category, sortBy)` binds `category` with `?` and chooses the `ORDER BY` column from a two-branch static allowlist (`'price'` or `'name'`).
- [`app-fixed/store.mjs`](app-fixed/store.mjs):
  - Replaces `buildUserQuery(name)` with a bound parameter query (`WHERE username = ?`).

## Lean model and provenance

- [`FormalVerify/Security/Sql.lean`](../../../FormalVerify/Security/Sql.lean) defines `Payload` (`benign | sqlBreakout`), `SqlPart` (`literal | placeholder | interpolated`), `QueryCall`, `queryStructure`, `isParameterized`, and `hasInjectedClause`. It contains definitions only.
- [`FormalVerify/Examples/SqliModel.lean`](../../../FormalVerify/Examples/SqliModel.lean) defines the extracted store model (`appVuln` and `appFixed`) across all three endpoints (`searchUsers`, `getOrderById`, `listProducts`). It contains definitions only.
- [`sqli-vuln.provenance.json`](sqli-vuln.provenance.json) and [`sqli-fixed.provenance.json`](sqli-fixed.provenance.json) map every database sink to its `file:line`, snippet, and Lean symbol, record SHA-256 hashes of all source and model files, list excluded static DDL calls, and state explicit assumptions.

| Endpoint / call | Vulnerable mode | Fixed mode | Lean symbol |
| --- | --- | --- | --- |
| `searchUsers` | `interpolated` | `parameterized` | `buildUserQueryVuln` / `buildUserQueryFixed` |
| `getOrderById` | `parameterized` | `parameterized` | `getOrderByIdQuery` |
| `listProducts` | `allowlist` + `parameterized` | `allowlist` + `parameterized` | `listProductsQuery` |

## What this establishes and what it does not

The Lean proofs in [`SqliProofs.lean`](SqliProofs.lean) and the recorded search proofs establish properties **of the extracted Lean model**:

- **Vulnerable counterexample (`sqli_vuln_allows_injection`):** exhibits `Endpoint.searchUsers` with `Payload.sqlBreakout` and proves `hasInjectedClause (appVuln ep req)`. A second theorem (`sqli_vuln_breaks_structure_invariance`) proves untrusted input changes `queryStructure`.
- **Fixed universal safety (`sqli_fixed_no_injection`):** proves for all endpoints `ep` and all requests `req` that `¬ hasInjectedClause (appFixed ep req)`. A second theorem (`sqli_fixed_preserves_structure`) proves `queryStructure` depends only on `sortBy`, not on any untrusted `Payload` field.

These proofs do **not** verify the JavaScript runtime, `node:sqlite`, or the SQLite C parser. A proof about a model is only a proof about that model. `node formal/src/cli.mjs check-model` checks file hashes, `file:line` snippets, Lean definition-only rules, syntactic DB sink coverage, and obvious interpolation mismatches at claimed parameterized sinks, while cross-file dataflow and control-flow equivalence still require human review of the provenance table.

## Reproduce

1. Cross-check both provenance manifests against the source and Lean model:

```sh
node formal/src/cli.mjs check-model examples/security/sqli/sqli-vuln.provenance.json
node formal/src/cli.mjs check-model examples/security/sqli/sqli-fixed.provenance.json
```

2. Compile and audit the standalone proof file:

```sh
lake build FormalVerify.Security.Sql FormalVerify.Examples.SqliModel FormalVerify.Bridge
lake env lean --json examples/security/sqli/SqliProofs.lean
```

3. Run the guided proof-search demonstration (imports only definitions, never `SqliProofs.lean`):

```sh
node examples/security/sqli/run.mjs
```

The [recorded guided run](runs/2026-12-01T22-10-30-642Z-sqli-demo/results.md) solved both tasks with two fresh standalone Lean compilations and passing kernel audits:

| Task | Status | Compiler calls | Maximum depth | Runtime model tokens |
| --- | --- | ---: | ---: | ---: |
| `sqli_vuln_allows_injection` | SOLVED | 4 | 0 | 0 |
| `sqli_fixed_no_injection` | SOLVED | 10 | 1 | 0 |

4. Independently verify either saved proof against its locked manifest:

```sh
node formal/src/cli.mjs verify examples/security/sqli/sqli-vuln.json \
  examples/security/sqli/runs/2026-12-01T22-10-30-642Z-sqli-demo/sqli_vuln_allows_injection/sqli_vuln_allows_injection.lean
node formal/src/cli.mjs verify examples/security/sqli/sqli-fixed.json \
  examples/security/sqli/runs/2026-12-01T22-10-30-642Z-sqli-demo/sqli_fixed_no_injection/sqli_fixed_no_injection.lean
```
