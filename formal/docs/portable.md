# Portable receipts: builder identity, private bundles, migration and release inventories

Status: implementation slice for FVA-058, FVA-059, FVA-060, FVA-064, FVA-065 and FVA-068.
Code: `formal/src/receipts/portable/`. Tests: `formal/test/portable-identity.test.mjs`, `formal/test/portable-archives.test.mjs`.

Everything here is offline and data only. No module spawns a process, loads
plugins, fetches URLs, follows symbolic links or copies files other than a
fixed allowlist. Writers only create a new directory (staged next to the
destination and published with one rename) and never modify an existing path.

| Module | Register item | What it does |
|---|---|---|
| `identity.mjs` | FVA-058 | Ed25519 statements, DSSE-style envelopes, trust policy, verification |
| `replay.mjs` | FVA-058 | Lean replay where the manifest digest comes from an approved builder |
| `redact.mjs` | FVA-059 | Private bundles with explicit missing inputs, reassembly and replay |
| `migrate.mjs` | FVA-060 | Conservative legacy reader and side-by-side migration |
| `inventory.mjs` | FVA-064, 065, 068 | Signed release inventory, worker locks, lifecycle, supported set |

## 1. Builder identity (FVA-058)

A builder signs a **statement**:

```json
{
  "schema": "fva.portable.statement/1",
  "purpose": "lean-replay",
  "subject": { "format": "fva.lean-bundle", "manifestSha256": "<64 hex>" },
  "inputs":  [{ "name": "object:problem", "sha256": "<64 hex>" }, "..."],
  "outputs": [],
  "builder": { "keyId": "<sha256 of SPKI DER>", "identity": { "issuer": "...", "subject": "...", "repository": "...", "workflow": "..." }, "revision": "<40 hex>" },
  "issuedAt": "2026-12-17T11:00:00.000Z"
}
```

The canonical statement bytes are signed with Ed25519 over the DSSE v1
pre-authentication encoding (payload type
`application/vnd.fva.portable.statement+json`), and wrapped in an envelope
`fva.portable.envelope/1` with exactly one signature. The envelope is a
detached file. Lean bundles stay byte-identical: `inspectLeanBundle` still
refuses any extra entry, so keep the envelope beside the bundle, for example
`bundle.attestation.json`, and read it with `readAttestationFile` (64 KiB cap).

### Trust policy

The policy is local, trusted input. Keep it in a protected checkout or
configuration location, never inside a candidate bundle or the repository being
reviewed.

```json
{
  "schema": "fva.portable.trust-policy/1",
  "keys": [{
    "algorithm": "ed25519",
    "keyId": "<sha256 of SPKI DER>",
    "publicKey": "<base64 SPKI DER>",
    "identity": { "issuer": "...", "subject": "...", "repository": "...", "workflow": "..." },
    "purposes": ["lean-replay", "release-inventory"],
    "notBefore": "2026-01-01T00:00:00Z",
    "notAfter": "2027-01-01T00:00:00Z",
    "revokedAt": null
  }],
  "requirements": {
    "lean-replay": { "issuer": "...", "subject": "...", "repository": "...", "workflow": "..." },
    "release-inventory": { "issuer": "...", "subject": "...", "repository": "...", "workflow": "..." }
  }
}
```

`policyKeyEntry({ publicKey, identity, purposes, notBefore, notAfter })` builds
a key entry from a public `KeyObject`.

### Approval rule

`verifyAttestation` returns `APPROVED` only when every check passes, in this
order. Each failure has a stable reason code.

| Check | Refusal reason |
|---|---|
| Caller supplied purpose, format, digest, inputs and outputs | `expectation_required` |
| Policy parses; keyId equals SHA-256 of the key; key is Ed25519 | `policy_invalid` |
| Envelope and payload are closed-schema, canonical, one signature | `envelope_malformed`, `envelope_noncanonical`, `envelope_unsupported_version` |
| Signing key is listed in the policy | `untrusted_key` |
| Signature verifies | `bad_signature` |
| Statement keyId equals the signature keyId | `key_mismatch` |
| Claimed identity equals the identity the policy binds to that key | `identity_not_bound_to_key` |
| The verifier's clock gives a valid time | `clock_unavailable` |
| Key not revoked, inside its window, statement not future-dated | `key_revoked`, `key_not_yet_valid`, `key_expired`, `issued_in_future` |
| Purpose equals the expected purpose and the key is authorized for it | `purpose_mismatch`, `purpose_not_authorized` |
| Policy has a requirement for the purpose | `no_identity_requirement` |
| Key identity equals the required identity | `identity_mismatch` |
| Subject, inputs, outputs (and optional revision pin) equal the verifier's own values | `format_mismatch`, `subject_mismatch`, `input_mismatch`, `output_mismatch`, `revision_mismatch` |

The acceptance criterion "a different trusted key without the required
identity cannot approve" is the `identity_mismatch` row; the
`identity_not_bound_to_key` row stops a trusted key from claiming someone
else's identity.

### Attested Lean replay

```js
import { readAttestationFile, replayAttestedLeanBundle } from './src/receipts/portable/index.mjs';

const receipt = await replayAttestedLeanBundle({
  bundleDir: 'bundle',
  attestation: await readAttestationFile('bundle.attestation.json'),
  policy: trustedPolicyJson,             // from a protected location
  trustedProblems: approvedProblems,     // approved local records, as for replayLeanBundle
  heartbeats: 400000,
  projectRoot: trustedCheckout,
});
```

Inputs are derived from the bundle itself: every object by role
(`object:problem`, `object:proof-source`), every environment pin
(`environment:lean-toolchain`, `environment:FormalVerify:Bridge.lean`, ...)
and every model (`model:<module>`). The approval only selects the manifest
digest. `replayLeanBundle` still re-guards the proof and runs the fresh local
checks; the receipt's `authority` is `approved-builder-and-fresh-local-check`
only when those checks pass. Supplying both an attestation and a
`trustedManifestSha256` is refused as `ambiguous_authority`.

Builder side:

```js
import { attestLeanBundle } from './src/receipts/portable/index.mjs';
const { envelopeBytes } = attestLeanBundle(exported, { privateKey, keyId, identity, revision });
```

### Keys

* Production signing keys live only in the protected builder (for example a
  hardware or CI-managed key bound to the release workflow). These modules
  never read, write, log or export private keys, and no key file format is
  defined here.
* `generateEphemeralKeyPair()` returns in-memory `KeyObject`s for tests and
  local dry runs. Nothing is persisted. Do not put a dry-run public key into
  a production policy.
* The legacy `.fva/ledger.key` HMAC key is unrelated and must never be exported.

## 2. Private bundles with explicit missing inputs (FVA-059)

```text
private-bundle/
  manifest.json              fva.portable.private-bundle v1, canonical JSON + newline
  objects/sha256/<64 hex>    exact bytes of each retained input
```

The inventory accounts for three roles, each exactly once, either present or
missing: `problem`, `proof-source` and `original-manifest` (the source Lean
manifest). All three are critical for replay.

```js
import { exportPrivateBundle } from './src/receipts/portable/index.mjs';
await exportPrivateBundle('private-bundle', {
  bundleDir: 'bundle', trustedManifestSha256,
  omit: [{ role: 'proof-source', reason: 'private' }],             // digest published
  // Digest withheld. Everything that reveals it must be withheld too:
  // omit: ['problem', 'proof-source', 'original-manifest'].map(role => ({ role, reason: 'withheld', publishDigest: false }))
});
```

An omission that another shipped input would reveal is refused (`omission_leaks`):

* Omitting `problem` requires omitting `proof-source`, because the proof repeats the statement. If the
  `problem` digest is withheld, the `proof-source` digest must be withheld too.
* Withholding the digest of `problem` or `proof-source` requires `original-manifest` to be omitted with
  `publishDigest: false`, because it lists every digest, the theorem name and the byte sizes.
* A shipped `original-manifest` always shows the theorem name, even when `problem` is omitted.

* The source Lean bundle must match a digest from a trusted channel.
* Every retained input and the derived manifest are rescanned with the
  existing `scanForSecrets` patterns; a hit refuses the export and the error
  names the role and pattern, never the matching text.
* `replay.enabled` is true only when nothing critical is missing. The reader
  recomputes this and refuses a manifest that disagrees
  (`replay_state_mismatch`), drops a role (`incomplete`), lists a role as both
  present and missing (`malformed`) or carries unlisted files
  (`unlisted_content`).
* `replayPrivateBundle` refuses with `missing_private_input` before any
  compiler call while a critical input is missing. A holder of the private
  bytes may pass `supplied: { 'proof-source': bytes }`. Each supplied input
  must match the original digest (from the original manifest, or the published
  digest); otherwise `supplied_input_mismatch` or
  `unverifiable_supplied_input`. When the original manifest digest is withheld,
  pass it from a trusted channel as `trustedOriginalSha256`. The receipt lists `suppliedLocally`.

## 3. Legacy archive migration (FVA-060)

A legacy archive is the directory `fva_verify` writes
(`.fva/receipts/<id>-<hash12>/` or an export copy): `receipt.json`,
`problem.json`, `<id>.lean` and optionally `models/<Name>.lean`.

```js
import { inspectMigration, leanBundleInputFromMigration, migrateLegacyArchive } from './src/receipts/portable/index.mjs';
const { manifest } = await migrateLegacyArchive('.fva/receipts/demo-abc123', 'migrated/demo-abc123');
const inspected = await inspectMigration('migrated/demo-abc123');
```

* Reads only the allowlisted regular files, bounded (16 MiB each, 256 MiB
  total), without following links. Other entries, including links, are
  listed in `unrecognized` by name and kind and never opened.
* Writes a new directory with `manifest.json` (`fva.portable.migration` v1)
  and content-addressed copies of those bytes. The original archive is not
  modified; the tests compare digests, modes and mtimes before and after.
* `historical.admitted` is always `false` and `historical.verification` is
  always `"none"`. The old status is shown as `claimedStatus`.
* Builder and environment are `"unknown"`, closure is `"unavailable"`. A
  missing statement digest leaves `statementLinkage: "unknown"` and adds
  `statement-digest` to `missingRoles`. A ledger evidence ID is
  `claimed-unverified`.
* Contradictions (theorem names, statement digests, proof bytes versus the
  receipt digest, model bytes) are `findings` and leave the affected field
  unknown or block upgrade.
* `inspectMigration` re-hashes every object and recomputes the whole analysis
  from the stored bytes. An edited manifest (for example `admitted: true` or a
  changed linkage) is refused. An unknown manifest version or reader version
  (`unknown_reader_version`) is metadata only and cannot be upgraded. Migrate the
  original archive again if the secret patterns have changed since.
* To earn current credit, upgrade: `leanBundleInputFromMigration(inspected)`
  yields `exportLeanBundle` input (problem, source, heartbeats and the legacy
  status as untrusted producer claims). Then run `replayLeanBundle` (or the
  attested variant) against an approved local problem record.

Rollback: migration is additive. Disable or delete the migrated directory; the
original archive and the legacy readers are unchanged.

## 4. Signed release inventory with locked workers (FVA-064)

```js
import release from './release.json' with { type: 'json' };
import { buildReleaseInventory, signReleaseInventory, verifyReleaseInventory, resolveWorker, workersFromRelease }
  from './src/receipts/portable/index.mjs';

const inventory = buildReleaseInventory({
  release,
  workers: workersFromRelease(release, qualifications),  // qualification records from real runs
  artifacts: [{ name: 'package.tgz', bytes }],           // in-memory bytes, never paths
  missing: [{ name: 'anneal-image', reason: 'unavailable', critical: false }],
});
// In the protected builder only:
const signed = signReleaseInventory(inventory, { privateKey, keyId, identity, revision });
// On a consumer, outside the candidate checkout:
const verified = verifyReleaseInventory({ inventoryBytes: signed.inventoryBytes, envelope: signed.envelopeBytes, policy, artifacts });
const lean = resolveWorker(verified, { provider: 'lean', version: release.lean });
```

* The signed statement's inputs are the digests of every worker entry
  (`worker:<provider>`); its outputs are the artifacts (`artifact:<name>`).
* Without `artifacts`, approval covers the listed digests only and the result
  says `artifactsChecked: false`.
* A worker's `status` and `blockers` are derived from its lock and its
  qualification records. An inventory that asserts `supported` without the
  records is refused (`inventory_status_mismatch`).
* `resolveWorker` returns a lock only from an approved inventory, only for the
  exact listed version (`version_not_approved` otherwise), and only for
  supported workers (`not_supported`), unless `allowExperimental: true`, in
  which case `mandatoryCheckEligible` is `false`.
* `workersFromRelease` maps today's `release.json`: Lean by toolchain, finite
  by protocol version and scope, Anneal by revision, toolchain, target and
  image digest. With no qualification records nothing is supported, and
  Anneal stays experimental while `imageDigest` is `null`.

## 5. Upgrade, rollback and retirement procedure (FVA-065)

Each operation changes exactly one worker entry. `changedProviders(before,
after)` must list only that provider; results bound to other workers keep the
same `workerDigest`.

**Upgrade one provider**

1. Provision the new toolchain or image in parallel. Keep the current one.
2. Run the provider's conformance suite and negative controls, and an
   independent replay, on the new version. Record each outcome with the
   digest of its evidence.
3. `upgradeWorker(inventory, provider, { version, lock, qualification })`.
   The new entry is experimental until both records are `passed` with
   evidence digests and every lock field is pinned. The prior entry is kept in
   `previous` (at most 16).
4. Compare axioms, assumptions, roots, diagnostics and costs against the prior
   version. Confirm `changedProviders` lists only this provider.
5. Sign the new inventory in the protected builder. Publish only with explicit
   authorization.

**Roll back one provider**

1. `rollbackWorker(inventory, provider)` restores the most recent previous
   entry byte for byte (the test checks that the whole inventory matches the
   pre-upgrade bytes).
2. Confirm `changedProviders` lists only this provider, then sign and
   distribute. Earlier signed inventories remain the historical record.

**Retire a provider**

1. `retireWorker(inventory, provider, { reason, at })`. The entry and its past
   qualification records stay, so evidence that cites the worker remains
   inspectable.
2. `resolveWorker` refuses it (`retired`) and it cannot be upgraded or rolled back. A
   replacement needs a new provider entry with its own qualification.

**Revoke a builder key**

1. Set `revokedAt` on the key in the trust policy and distribute the policy.
2. From that time every statement by the key is refused (`key_revoked`),
   including backdated ones. Past receipts and inventories are not edited;
   they simply earn no new credit.
3. Add a replacement key with its own validity window and re-sign current
   inventories.

## 6. Stable scope and limitations register (FVA-068)

`limitationsRegister(inventory)` returns the supported set and one row per
provider (version, status, blockers, limitations, retirement) plus the
inventory's missing inputs. `renderLimitationsRegister(inventory)` returns an
Markdown table suitable for a release page. HTML, links and code spans in the values are escaped.

A provider enters the supported set only when both `conformance` and
`independentReplay` are `passed` with evidence digests and its lock is fully
pinned. This repository does not contain such records today, so the register
generated from `release.json` alone has an empty supported set. That is the
intended honest default.

## 7. Limitations

* Trust in a builder is exactly the local policy. There is no transparency
  log, timestamp authority or online revocation check.
* `issuedAt` is signer-asserted. Revocation is therefore applied by the
  verifier's clock, not the statement's.
* A published digest of an omitted input lets anyone confirm a guessed value.
  Withhold digests for low-entropy secrets.
* Secret scanning is pattern based.
* The legacy guard check is static. Migration never establishes that an old
  proof is valid; only a fresh replay does.
* Not done in this slice, owned by other paths: the CI workflow that signs in
  a protected builder (`.github/workflows/release.yml`), the published
  provider pages (`docs/providers/`) and the public release register
  (`docs/release/`). They should call these functions rather than reimplement
  them.
