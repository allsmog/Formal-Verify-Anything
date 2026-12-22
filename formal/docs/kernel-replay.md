# Kernel replay

Lean runs code that it finds in a proof. A tactic can call `run_cmd`, define a
`simproc` or reach `unsafeIO`, and that code can write to the compiler's own
output. A report printed by the process that compiled a proof is therefore not
evidence about the proof. FVA uses it to reject early and never to accept.

A proof counts only after these steps, each in its own process:

1. **Compile.** Lean elaborates the guarded proof twice, from read-only copies.
   The second run also writes the finished theorem and every helper declaration it
   needs as plain text (`#fva_export`, [Export.lean](../../FormalVerify/Export.lean)).
   That text is treated as hostile.
2. **State.** A process that never sees the proof elaborates the approved statement
   and exports its type (`#fva_export_statement`).
3. **Decide.** [Checker.lean](../../FormalVerify/Checker.lean) reads both texts. It
   loads Lean, Std, Mathlib and FVA's own files without running their initializers.
   It reads the compiled file of each model only as data and sends every
   declaration in it through the Lean kernel again. Then it does the same with
   every exported declaration, requires the theorem's type to equal the
   approved type, and collects the axioms itself. Only `propext`,
   `Classical.choice` and `Quot.sound` are allowed.

[kernel-replay.mjs](../src/kernel-replay.mjs) runs steps 2 and 3. The checker's
answer carries a random value made for that run. Anything other than one complete,
matching answer is a refusal.

| Reason | Meaning |
| --- | --- |
| `invalid_export` | The proof process wrote no export, or one that does not parse. |
| `statement_elaboration`, `invalid_reference` | The approved statement does not compile or export. |
| `statement_binding_mismatch` | The export proves something else, or changes a helper the statement uses. |
| `model_rejected` | The kernel refused a declaration of a model, or the model changes how Lean reads a statement (syntax, macros, elaborators, simprocs, initializers). |
| `kernel_rejected` | The kernel refused a declaration. |
| `axiom_audit` | The proof depends on another axiom, such as `sorryAx`. |
| `stale_build` | The compiled file of an import does not match its source. |
| `imports_changed_during_check` | A compiled import changed while the check ran. |
| `not_prepared` | The Lean packages are not installed. Run `prepare`. |
| `sandbox_unavailable`, `environment`, `timeout`, `checker_failed` | The check could not finish. |

`verify` and `fva_verify` report `UNAVAILABLE`, not `REJECTED`, for `stale_build`,
`not_prepared`, `sandbox_unavailable`, `environment`, `timeout` and `checker_failed`: Lean did not judge the proof.

## What the statement says

A true theorem can still say nothing about your code. The verdict carries three
facts that the statement's text does not show, and the filing gate uses them:

- `modelConstants`: the model definitions that the statement reaches. If there are
  none, the theorem is not about the model.
- `overrides`: model instances that give library notation on library types, such as
  `≤` on `Nat`, another meaning. The result has a `REDEFINED NOTATION` warning.
- `vacuous`: a bounded search found that the hypotheses contradict each other. The
  result has a `VACUOUS` warning. No warning does not show that the hypotheses can
  hold: prove an example that satisfies them.

## Compiled imports

Lean loads the compiled file (`.olean`) of an import and does not compare it with
the source. Before a check FVA asks whether each local import was built from the
source on disk. Models written with `fva_write_model` have a record beside the
compiled file with the digests of the source, the compiled file, its model imports
and the toolchain. For other modules FVA asks Lake (`lake build --no-build`). The
result lists the digest of each compiled file that was loaded.

`fva_write_model` builds in a scratch directory and installs the source and the
compiled file only when the build succeeds. After a failed build the earlier model
is still in place.

## Sandbox

Every Lean process that reads a proof or model runs in an operating-system sandbox
([sandbox.mjs](../src/sandbox.mjs)): `sandbox-exec` on macOS, Bubblewrap on Linux.
It has no network and can write only to one private output directory. On macOS it
cannot start other programs. On Linux it can, but such a program stays in the same
sandbox, with the same limits, and is stopped when Lean exits. Common credential files and the ledger key are hidden. Other
files that your user can read stay readable.

If no sandbox works, Lean does not start. `FVA_ALLOW_UNSANDBOXED=1` turns that rule
off for people who trust every proof and model they check. The result then records
`isolation: "none"`. There is no sandbox on Windows. On Linux, install `bubblewrap`
and allow unprivileged user namespaces. `fva_doctor` reports what works.

## Limits

- The checker uses Lean's own kernel. A kernel bug affects it too.
- The checker shows that a model is well formed. It cannot show that the model's
  definitions mean what their names say.
- Mathlib, the toolchain and FVA's own files are trusted. Anyone who can write to
  them, or read the ledger key, can forge a result.
- A correct proof says the statement holds. It does not say the statement or model
  describes your code.
