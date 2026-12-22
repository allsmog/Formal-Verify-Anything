# Anneal native postflight

`formal/scripts/anneal-postflight.mjs` is a read-only check of one completed run
directory written by `workers/anneal-linux/run.mjs --execute`. It recomputes hashes and
compares them with the run's own `record.json`. It never creates a process, never writes,
never runs the native inspector and never upgrades a result.

```
node bin/fva.mjs inspect-anneal-run --run-dir <outRoot>/<runId> \
  [--run-id <id>] [--record-sha256 <hex>] [--inventory <host-inventory.json>] [--max-age-seconds <n>]
```

Exit codes: `0` consistent, `1` hold, `2` reject, `64` usage error. A `consistent` result
means only that the directory agrees with its own record. Nonzero stage
exits, missing receipts and any finding other than `native-run-completed`
keep the run on hold, so a variant run always holds. A completed stage with a
signal, timeout or missing exit code contradicts a recorded completion.

Pass a separately retained digest of the exact bytes of record.json with
`--record-sha256` to detect replacement of the whole record. A digest read
from the same mutable directory cannot detect coordinated replacement.
A matching pin does not identify the producer or validate a theorem.

## What it checks

- Layout: the run directory is a real directory named by a valid run id and holds only
  `record.json`, `out/` and `logs/`. Links, special files, unsafe filenames, unlisted
  files and missing files are rejected.
- Record: strict UTF-8 JSON with duplicate keys rejected, no unknown top-level fields,
  `kind`, `runId`, `status`, `qualification: none` and `promotable: false` as written by
  the worker, and non-placeholder config and input digests.
- Nested summaries: `diagnosis`, `outcome`, `receipt` and each stage have closed fields.
  `diagnosis.finding` must be one the worker can write for that run kind, with its fixed
  wording. A `native-run-completed` finding must agree with the stage exits, the receipt
  status and the journal. A base `outcome` must be `incomplete` and a variant `outcome` must
  be null, because this worker cannot write anything stronger. Any other value rejects.
- Host record: exactly `platform`, `arch` and `glibc`, rechecked against the admitted
  profile in `evaluateHost`.
- Journal: contiguous sequence for this run id, forward transitions or one non-pass
  terminal, last state equal to `status`, authorized input digest equal to the record.
  A `recorded` status also requires both stages and `inputsUnchanged: true`.
- Logs: `logs/<stage>.stdout` and `.stderr` for each recorded stage, with exact SHA-256
  and byte length.
- Artifacts: the `out/` tree equals `artifacts` exactly (path, SHA-256, bytes), and
  `artifactsSha256` is recomputed with the worker's formula. Recorded `artifactProblems`
  hold the result.
- Receipt: `receipt.sha256` matches `out/receipt.json`, and a null receipt means no
  receipt file exists.
- Staleness: a lock in the parent directory still naming this run, a record older than
  `--max-age-seconds`, a record dated in the future, or any log or artifact modified after
  the record is rejected.
- Strict retained audit: with `--inventory`, and only when nothing was rejected, the
  check also runs `auditRetained` from `formal/src/providers/anneal/inspect.mjs` over
  `out/`. Any audit blocker holds; an audit reject rejects. Keep the inventory outside the
  run directory or it counts as unlisted content.

## Limits

Per file 256 MiB, total 1 GiB, 10,000 entries, depth 16, record 4 MiB. Files are opened
with `O_NOFOLLOW` and hashed in bounded chunks.

## Limitations

- The record is not signed. Anyone who can rewrite the directory can rewrite a matching
  record. This detects accidental change and inconsistent edits, not a capable forger.
- The host record is self-reported by preflight and is not attested. The uid is not
  recorded, so root execution cannot be excluded after the fact.
- Staleness relies on modification times, which the file owner controls.
- The worker writes no inventory with roles, so the strict retained audit needs a
  host-supplied inventory and stays `unverified-host-inventory`.
- A failed run that threw inside the worker writes no `record.json`; postflight rejects
  such a directory as `record-missing`.
- Empty directories inside `out/` are not compared because the worker does not record
  them.
- Native exit codes, receipt decisions and matching hashes are reported facts. They are
  never a native success, a proof, a qualification or an admissible result.
