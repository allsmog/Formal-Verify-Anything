# Offline revision review

Use a dedicated, isolated runner for protected jobs only. The example files in `formal/ci` are templates. Provision the trusted tool at `/opt/fva` and use the same pinned tool, Node binary and policy for both jobs. Never execute a candidate workflow or give a candidate access to that runner. Keep all paths, job configuration and environment variables under the control of the protected job. Supply a local Git database containing both revisions. Network access and credentials are unnecessary.

| Protected variable | Value |
| --- | --- |
| FVA_INPUT_REPO | Absolute path to the local Git repository |
| FVA_INPUT_DIR | Relative queue project directory in both trees |
| FVA_BASE_ID, FVA_HEAD_ID | Full commit hashes from the trusted host |
| FVA_BASE_BUNDLE | Absolute path to the independently reviewed base receipt |
| FVA_TRUST_DIR | Separate read-only directory of approvals and revocations |
| FVA_EXPECTED_REQUEST | Candidate request digest from the protected planning step |

Both templates call `node formal/scripts/revision-review.mjs`. The driver reads raw blobs from each object tree without a checkout. It requires a flat directory of at most 16 regular, non-executable JSON files totaling at most one MiB. An unsupported shape, missing input, conflicting baseline or unbound positive claim blocks a pass. Only the named revisions and model inputs are checked. No merge or application equivalence is inferred.

Run `node --test formal/test/revisions.test.mjs` before provisioning. It covers a positive example, a widened proposal, an exchanged baseline and a symlink. Both templates propagate the exact same process exit. The scheduled Lean workflow is independent and exercises the archived v2 results. No template should be activated until its isolation and protected runner configuration have been checked.
