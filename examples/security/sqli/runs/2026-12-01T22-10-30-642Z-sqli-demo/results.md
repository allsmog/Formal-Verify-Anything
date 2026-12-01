# Guided SQL injection proof demonstration

Status: **VERIFIED_GUIDED_DEMO**. Policy: `guided-sqli-demo-v1`.

Fixed development-supplied proof strategies for two extracted SQL query-model properties (vulnerable counterexample and fixed no-injection claim). This is not autonomous discovery, a public benchmark score, an LLM evaluation, or verification of the JavaScript runtime or SQLite C parser.

Both provenance manifests passed `checkModelProvenance` before search began. The proposer is a hand-specified deterministic proof strategy with zero runtime model calls. Each task starts with a separate proof tree and budget, imports only the SQL and store model definitions, and receives two fresh standalone Lean final checks. The completed `SqliProofs.lean` file is not imported.

| Theorem | Status | Compiler calls | Maximum depth | Model tokens | Evidence |
| --- | --- | ---: | ---: | ---: | --- |
| sqli_vuln_allows_injection | SOLVED | 4 | 0 | 0 | [trace](sqli_vuln_allows_injection/result.json) · [proof](sqli_vuln_allows_injection/sqli_vuln_allows_injection.lean) |
| sqli_fixed_no_injection | SOLVED | 10 | 1 | 0 | [trace](sqli_fixed_no_injection/result.json) · [proof](sqli_fixed_no_injection/sqli_fixed_no_injection.lean) |

The vulnerable counterexample exhibits `Endpoint.searchUsers` with `Payload.sqlBreakout` and proves `hasInjectedClause` holds. The fixed universal theorem splits across all three endpoints (`searchUsers`, `getOrderById`, `listProducts`) and proves `¬ hasInjectedClause` for all requests.

These proofs verify the extracted Lean model (`FormalVerify/Examples/SqliModel.lean`). They do not verify the Node.js runtime, `node:sqlite`, or the SQLite C parser.

Recorded execution and input bytes unchanged: **true**. Detailed source/artifact hashes and both final audit receipts are in [results.json](results.json).
