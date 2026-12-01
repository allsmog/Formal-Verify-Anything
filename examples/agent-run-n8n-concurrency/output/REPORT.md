# Formal verification: `ConcurrencyQueue`

Target: `packages/cli/src/concurrency/concurrency-queue.ts` (repo commit `e54eba1`).
Question: does the queue keep its concurrency limit under every sequence of calls its callers can make?

**Answer: no.** Removing an execution that is still *waiting* in the queue (`remove(id)`) also wakes the next waiter, even though no running slot was freed. Each such call lets one more execution run than the limit allows. This holds for every limit (theorem `original_violates_limit`). The real code shows the same behaviour (see "Confirmation against the real code" below). With the one-line fix below, the model provably keeps the limit and never leaves a job waiting while a slot is free.

## Results

All theorems are about the Lean model `FormalVerify.Models.ConcurrencyQueue` (sha256 `d62795f530876ef0b2630bc6891c3d1926fc0061b6b0c4d2f14aa0032be159de`, a copy is in each `*/models/` folder).

| Theorem | Claim in plain words | Status |
| --- | --- | --- |
| `original_remove_exceeds_limit` | With limit 1, the calls `enqueue 1, enqueue 2, enqueue 3, remove 3` leave **2** executions running. | VERIFIED |
| `original_violates_limit` | For **every** limit `L`, the original code can reach a state with more than `L` executions running, using only allowed caller steps. | VERIFIED |
| `removeAll_concrete` | With limit 1 and 5 enqueued executions, `ConcurrencyControlService.removeAll`'s loop leaves **3** running in the original code. With the fix it leaves 1 running and an empty queue. | VERIFIED |
| `fixed_invariant` | In the fixed code, every reachable state has `capacity = L − running − waiting`, `running ≤ L` (**the limit holds**), and `waiting ≠ [] → running = L` (**no execution waits while a slot is free**, so the fix doesn't simply refuse work). | VERIFIED |
| `fixed_same_sequence` | In the fixed code the sequence from the first row leaves 1 running and 2 waiting, and a later `dequeue` starts 2. Removal still frees the slot correctly. | VERIFIED |

Each `VERIFIED` result means two fresh Lean compilations passed and a kernel axiom audit passed. The only axioms used are `propext`, `Quot.sound` and `Classical.choice`. Proof, receipt and model are in the folder named after each theorem.

## The model

| Lean definition | Source modelled |
| --- | --- |
| `Queue` (`capacity : Int`, `queue : List Nat`, ghost `running : Nat`) | fields, `concurrency-queue.ts` 11–19. `running` is a **ghost field**: the code does not store it. It counts executions that have got past `enqueue` and have not yet called `dequeue`. |
| `initial limit` | constructor, line 17 |
| `enqueue` | lines 21–32 (decrement; if negative, push and wait; otherwise run now) |
| `dequeue` | lines 38–42 (a running execution finishes, increment, `resolveNext`) |
| `remove .original` / `remove .fixed` | lines 44–54. `original` keeps the `resolveNext()` on line 52; `fixed` drops it. `findIndex` + `splice` is modelled as `List.erase`, which removes the first occurrence. |
| `resolveNext` | lines 64–74 (shift head, resolve its promise, so it starts running) |
| `Step` | caller actions: `enqueue` any id; `dequeue` **only when `running > 0`** (`ConcurrencyCapacityReservation.release`, `concurrency-capacity-reservation.ts` 30–36; held path of `ConcurrencyControlService.remove`, `concurrency-control.service.ts` 203–206); `remove` any id (`ConcurrencyControlService.remove` 200–212 and `removeAll` 219–228) |
| `Reachable`, `Call`, `runCalls` | any sequence of steps from `initial`, and concrete call evaluation |
| `removeAll` | `ConcurrencyControlService.removeAll` loop, `concurrency-control.service.ts` 222–228 (snapshot of `getAll()`, then `remove` on each) |

## The bug

```ts
remove(executionId: string) {
  const index = this.queue.findIndex((item) => item.executionId === executionId);
  if (index > -1) {
    this.queue.splice(index, 1);
    this.capacity++;      // correct: undoes this waiter's own decrement from enqueue()
    this.resolveNext();   // wrong: no running slot was freed, yet another waiter is started
  }
}
```

A waiting execution never held a running slot. Taking it out of the queue should only return its capacity unit. Calling `resolveNext()` there starts another waiter without that waiter taking a slot. The `capacity` counter still satisfies `capacity = L − running − waiting`, so `currentCapacity` looks consistent, but `running` goes above `L`.

**Call sequence (limit 1):** `enqueue 1` (runs), `enqueue 2` (waits), `enqueue 3` (waits), `remove 3`.

- **Model prediction:** 2 running, queue empty, capacity −1 (`original_remove_exceeds_limit`).
- **Real code:** `running=2 maxRunning=2 started=[1,2] waiting=[] capacity=-1`.

**`removeAll` makes it worse.** The `ConcurrencyControlService.removeAll` loop calls `remove` on a snapshot of the waiting ids. Each `remove` shifts and *starts* the next waiter. That waiter is then no longer in the queue, so its own `remove` does nothing. With limit 1 and five executions, the "empty the queue" path starts executions 3 and 5 instead of cancelling them, so 3 run at once. It also leaves the capacity at −2 instead of 0.

- **Model prediction:** 3 running (`removeAll_concrete`).
- **Real code:** `running=3 maxRunning=3 started=[1,3,5] waiting=[] capacity=-2`.

**The existing test asserts the bug.** In `__tests__/concurrency-queue.test.ts` lines 52–56, the limit is 1 and execution 3 is still `started`. The test removes the waiting execution 4 and expects 5 to start right away, so it expects two executions running at limit 1.

### Fix

Remove the `this.resolveNext();` call from `remove` (line 52):

```ts
remove(executionId: string) {
  const index = this.queue.findIndex((item) => item.executionId === executionId);
  if (index > -1) {
    this.queue.splice(index, 1);
    this.capacity++;
  }
}
```

`fixed_invariant` proves that this version keeps `running ≤ L` in every reachable state and that no execution waits while a slot is free. Under the fix, the test at lines 52–56 has to change: execution 5 should start only once execution 3 calls `dequeue()`.

## Confirmation against the real code

`harness/harness.mts` is the real `concurrency-queue.ts` with three mechanical text edits so that Node 22's `--experimental-strip-types` can run it without installing anything:

1. Imports and `@Service()` are removed. `TypedEmitter` is stubbed with Node's `EventEmitter` plus a no-op `debouncedEmit`.
2. The constructor parameter property `private capacity` becomes a field plus an assignment.
3. All method bodies are unchanged. A `diff` against the source shows only the constructor lines.

`harness/harness-fixed.mts` is the same file with line 52 removed. The fixed run printed:

```
A remove waiting: limit=1 running=1 maxRunning=1 started=[1] waiting=[2] capacity=-1
B removeAll loop: limit=1 running=1 maxRunning=1 started=[1] waiting=[] capacity=0
```

These match `fixed_same_sequence` and `removeAll_concrete` exactly. To rerun: `node --experimental-strip-types --no-warnings formal-verification/concurrency-queue/harness/harness.mts`.

## Limits and assumptions

- Each method is modelled as running atomically on the Node.js event loop. This is accurate, because none of them `await` internally. A resolved waiter is counted as running at the moment its promise resolves, before its continuation runs.
- `running` is a ghost count. The model assumes that callers call `dequeue` exactly once per execution that got through `enqueue`, and only then. A caller that calls `dequeue` too often, or never calls it, is outside the model.
- Only the methods that change state are modelled. Events (`execution-throttled`, `execution-released`, `concurrency-check`), `getAll`, `has` and `currentCapacity` are left out; they don't change state.
- `ProductionHold`, mode routing, lazy evaluation-queue creation and `disable()` in `ConcurrencyControlService` are not modelled. The modelled precondition for `dequeue` covers the held-execution path.
- This repository snapshot contains only the concurrency files, so the external callers of `ConcurrencyControlService.remove` and `removeAll` (cancellation paths) were not inspected. The model allows `remove` with any id, which matches the service's public signature.
- Not modelled, but noted: the promise of a removed waiter never settles, so its `await enqueue()` hangs. This is not about the limit and was not verified.
- Execution ids are `Nat` in the model and strings in the code. Only equality matters, so this makes no difference.

## Trust statement

Lean's kernel checked every proof above about the model. It did not check the TypeScript. A person must still review that the model matches the code; the mapping table above is there for that review. The counterexamples were also confirmed by running the real method bodies, as described above.
