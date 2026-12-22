# Checking whether a claim changed

## Lean statements

FVA keeps the approved theorem header and standalone proof bytes intact. The
driver first rejects edits to the header, imports, heartbeat budget or audit
scaffold. For fresh checks it adds a temporary `#fva_bind` command with the
approved signature before the candidate theorem.

Lean elaborates the signature as a reference axiom, saves its type and universe
parameters, then restores the prior command state before it elaborates the
theorem. The reference is unavailable to the proof. The bridge compares the
checked theorem type with the reference using Lean expression equality. A
matching result must produce exactly one marker for the expected declaration.
FVA still requires a kernel audit with only allowed axioms. The proof package
contains the original standalone source. The Lean provider records the digest
of the separate compiler input on each fresh check.

This compares types within one pinned Lean environment. It cannot establish
the correctness of imported definitions or the meaning of a natural-language
requirement. The textual guard still rejects changed statement bytes, including
binder renamings that the expression comparison alone may tolerate. Historical
standalone audits using `assessFinal` alone lack this additional evidence.
Rebuild the bridge before running fresh checks. An older bundle with a
different bridge digest needs a fresh export from its reviewed sources.

## Finite arithmetic contracts

Run from the repository root with Node.js 22 or later. The example below uses
two built-in harnesses and changes the postcondition to accept every result.

```sh
work=$(mktemp -d)
node --input-type=module - "$work" <<'JS'
import { writeFileSync } from 'node:fs';
import { builtinSpec } from './workers/kani/fixtures.mjs';
const base = builtinSpec('midpoint-widened');
const next = builtinSpec('midpoint-wrapping');
next.harness.property = { op: 'eq', args: [{ var: 'result' }, { var: 'result' }] };
writeFileSync(process.argv[2] + '/base.json', JSON.stringify(base));
writeFileSync(process.argv[2] + '/next.json', JSON.stringify(next));
JS
node bin/fva.mjs contract-diff "$work/base.json" --against "$work/next.json" --json
```

The command evaluates the candidate body twice per input, once with each
contract. Baseline counts describe the candidate under the previous rules.
For the example, both contracts admit 32,896 ordered byte pairs. The changed
test accepts 16,384 formerly failing results. At (1, 255), the wrapping
implementation returns 0 and the original property expects 128.

The input format is `fva.kani.harness/1`. The evaluator uses FVA's typed
finite arithmetic oracle. It never executes submitted code or launches Kani.
Each descriptor is limited to 128 KiB and enumeration to 1,048,576 points.
Counts cover the entire supported input domain and witnesses follow parameter
order. An assumption panic is counted separately from a removed input.
`hiddenFailures` counts failures that became excluded. `relaxedFailures`
counts failures that now pass on the same inputs. These observations apply
only to outputs of the candidate implementation.

Exit 0 means unchanged harness, compatible signature and settings, nonempty
coverage and no failures. Exit 2 holds changes, failures, vacuity, assumption
panics, and incomparable or oversized domains for review. Even strengthening a
property needs review. Invalid descriptors exit 64. This report grants no
approval and issues no verification receipt.

## Reproducible benchmarks

```sh
npm run --silent --prefix formal bench:claims -- --finite-only
lake build FormalVerify.Bridge
npm run --silent --prefix formal bench:claims
npm run --silent --prefix formal bench:claims -- --isolated
```

The first command checks seven deterministic midpoint and clamp scenarios.
The second builds the pinned bridge. The third runs the finite scenarios plus
the following Lean controls.

- Replace each of the 24 pinned [miniF2F holdout](../../benchmarks/v2/holdout.json)
  statements with a theorem of `True`. Require the specific type mismatch on
  each command. Additional controls change an inequality and a numeric type.
  The benchmark deliberately bypasses the textual guard for the mutations so
  an early rejection cannot hide a broken Lean check.
- Confirm that the kernel accepts a proof of `True` in isolation and a matching
  signature with a renamed binder. Both audits must have empty axiom lists.
- Check all 28 archived successful proof artifacts covering 17 distinct
  problems. The fast benchmark uses a shared import set and one process per
  method. It checks proof digests, binding, warnings and audits. Earlier
  declarations in a batch may be visible to later proofs.

The last command runs all seven finite scenarios, gives each of the 26
substitutions and two valid controls its own directory and Lean process,
then invokes the v2 replay with the original imports and two fresh processes
per archived proof. The full run uses 84 compiler processes. It accepts only
the expected type-mismatch diagnostic at each negative control. Timeouts and
unrelated compiler failures fail the benchmark. These runs measure preservation of existing proofs and rejection of
controlled substitutions. They do not measure new solve rates, natural-language
formalization quality or the performance of an external prover.
