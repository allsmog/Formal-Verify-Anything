# Software controls

Run `node --test formal/test/queue-oracle.test.mjs formal/test/finite-controls.test.mjs` from the repository root with Node 22 or later. The seed register describes future work as well as the cases implemented here.

- The queue oracle independently computes reachability and counts over 12,600 small cases, then checks the design vectors and rejects altered evidence.
- The signed clamp spans all 256 signed bytes. Lowering the upper clamp to 99 changes 28 answers.
- The quantity check spans all 256 unsigned bytes. The edited upper boundary first disagrees at 100.
- The midpoint oracle divides the exact BigInt sum by two for all 32,896 ordered pairs. Byte wrapping loses 16,384 answers. The widened sum and the difference formulation agree everywhere in that domain.

To inspect the first counterexamples, run
```sh
node --input-type=module -e "import {finiteControls} from './benchmarks/software/oracles/finite.mjs'; console.log(JSON.stringify(finiteControls(), null, 2))"
lake env lean examples/midpoint/Midpoint.lean
```
The Lean file checks the arithmetic model. No compiler or deployed binary correspondence is assumed.
