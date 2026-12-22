# Security policy

## Reporting a vulnerability

Report suspected vulnerabilities privately with **Report a vulnerability** on
this repository's Security tab. Do not open a public issue for a security
problem. Include the affected commit, the steps to reproduce, and what you
expected the runner to refuse.

Fixes go to the latest release.

## What counts

In scope: any way to get a proof marked `SOLVED` without a real kernel-checked
proof of the original statement. Examples include changing the theorem
statement, smuggling in `sorry`, `admit`, a new axiom or a trust shortcut past
the final gate, escaping the input guards, or causing the dependency audit to
accept a declaration it should reject. Bugs that make the recorded evidence
disagree with what actually ran are also in scope.

Also in scope: a proof or model that gets around the sandbox, or that makes the
separate checker accept a proof it should refuse. Proofs and models are treated as
hostile.

Out of scope: Lean's kernel, the pinned Mathlib artifacts, FVA's own files and any
proposer command you configure are trusted. Someone who can change those files or
read the ledger key can forge a result. `FVA_ALLOW_UNSANDBOXED=1` turns the sandbox
off, and that is documented behavior. The limits are listed in
[Kernel replay](formal/docs/kernel-replay.md#limits).
