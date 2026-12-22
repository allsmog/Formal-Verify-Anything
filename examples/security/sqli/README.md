# SQL injection query-model example

This example demonstrates how Formal Verify Anything models query-building code, runs a lexical check of the model's manifest against JavaScript source files, proves a kernel-checked SQL injection counterexample for the model of a vulnerable store, and proves a universal absence-of-injection theorem for the model of the fixed store.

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
- [`sqli-vuln.provenance.json`](sqli-vuln.provenance.json) and [`sqli-fixed.provenance.json`](sqli-fixed.provenance.json) map every database sink to its `file:line`, snippet, and Lean symbol, record SHA-256 hashes of all source and model files, list excluded static DDL calls, and state explicit assumptions. Their `claim` field says what the manifest supports: `counterexample` for the vulnerable store and `no-injection` for the fixed store. A manifest without the field is checked as `no-injection`.

| Endpoint / call | Vulnerable mode | Fixed mode | Lean symbol |
| --- | --- | --- | --- |
| `searchUsers` | `interpolated` | `parameterized` | `buildUserQueryVuln` / `buildUserQueryFixed` |
| `getOrderById` | `parameterized` | `parameterized` | `getOrderByIdQuery` |
| `listProducts` | `allowlist` + `parameterized` | `allowlist` + `parameterized` | `listProductsQuery` |

## What this establishes and what it does not

The Lean proofs in [`SqliProofs.lean`](SqliProofs.lean) and the recorded search proofs establish properties **of the extracted Lean model**:

- **Vulnerable counterexample (`sqli_vuln_allows_injection`):** exhibits `Endpoint.searchUsers` with `Payload.sqlBreakout` and proves `hasInjectedClause (appVuln ep req)`. A second theorem (`sqli_vuln_breaks_structure_invariance`) proves untrusted input changes `queryStructure`.
- **Fixed universal safety (`sqli_fixed_no_injection`):** proves for all endpoints `ep` and all requests `req` that `¬ hasInjectedClause (appFixed ep req)`. A second theorem (`sqli_fixed_preserves_structure`) proves `queryStructure` depends only on `sortBy`, not on any untrusted `Payload` field.

These proofs do **not** verify the JavaScript runtime, `node:sqlite`, or the SQLite C parser. A proof about a model is only a proof about that model. The model also assumes that `sortBy` can only be `price` or `name`, because its type has only those two values.

`node formal/src/cli.mjs check-model` is a lexical check. **A person must confirm that the model matches the code. A passing check does not prove that the application is free of SQL injection.** It checks file hashes, `file:line` snippets and Lean definition-only rules, and for a `no-injection` claim it fails when:

- a listed source file has a database call that is neither a sink nor an exclusion;
- the database handle or one of its methods is copied, passed on or reached through a computed property, and the line is not excluded with a reason;
- a `parameterized` sink has a SQL argument that is not a plain string literal;
- an `allowlist` sink interpolates anything except a `const` that is a conditional or a table lookup with only string-literal outcomes;
- a sink is `interpolated`, or its mode disagrees with the Lean symbol about interpolated parts;
- a source file uses syntax that the check cannot read with certainty, such as JSX.

It recognizes database calls by method name (`prepare`, `exec`, `run`, `get`, `all`, `query`, `execute`) and handles by the variable name before such a call. It does not follow data between files. It does not scan files that the manifest leaves out; it only warns about scripts under `sourceRoot`. An excluded line is accepted on the author's word, with a warning if its SQL is not a string literal.

## Reproduce

1. Run the lexical check of both provenance manifests:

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
