import Mathlib

namespace FormalVerify.Models.ConcurrencyQueue

/-- Which version of `remove` to model. `original` is packages/cli/src/concurrency/concurrency-queue.ts
lines 44-54 as written; `fixed` is the proposed fix that drops the `resolveNext()` call on line 52. -/
inductive Variant
  | original
  | fixed
  deriving DecidableEq, Repr

/-- State of `ConcurrencyQueue` (concurrency-queue.ts lines 11-19).
`capacity` is the private field `capacity` (line 17), `queue` holds the execution ids of
the `queue` array (lines 12-15) in order. `running` is a ghost field that the code does not
store: the number of executions that have passed `enqueue` (returned at once or had their
promise resolved) and have not yet called `dequeue`. -/
structure Queue where
  capacity : Int
  queue : List Nat
  running : Nat
  deriving DecidableEq, Repr

/-- The state right after `new ConcurrencyQueue(limit)` (concurrency-queue.ts line 17). -/
def initial (limit : Nat) : Queue :=
  { capacity := limit, queue := [], running := 0 }

/-- `resolveNext` (concurrency-queue.ts lines 64-74): shift the head of the queue and resolve
its promise, so that execution starts running (ghost `running` + 1). -/
def resolveNext (q : Queue) : Queue :=
  match q.queue with
  | [] => q
  | _ :: rest => { q with queue := rest, running := q.running + 1 }

/-- `enqueue` (concurrency-queue.ts lines 21-32): decrement capacity; if it is now negative,
push the id and wait; otherwise the caller runs immediately (ghost `running` + 1). -/
def enqueue (q : Queue) (id : Nat) : Queue :=
  let c := q.capacity - 1
  if c < 0 then
    { q with capacity := c, queue := q.queue ++ [id] }
  else
    { q with capacity := c, running := q.running + 1 }

/-- `dequeue` (concurrency-queue.ts lines 38-42): a running execution finishes (ghost
`running` - 1), capacity is incremented, and the next waiter is resolved. -/
def dequeue (q : Queue) : Queue :=
  resolveNext { q with capacity := q.capacity + 1, running := q.running - 1 }

/-- `remove` (concurrency-queue.ts lines 44-54): if the id is waiting in the queue, take its
first occurrence out (`findIndex` + `splice`, lines 45-48) and increment capacity (line 50).
The `original` variant then calls `resolveNext` (line 52); the `fixed` variant does not. -/
def remove (v : Variant) (q : Queue) (id : Nat) : Queue :=
  if id ∈ q.queue then
    let q' := { q with queue := q.queue.erase id, capacity := q.capacity + 1 }
    match v with
    | .original => resolveNext q'
    | .fixed => q'
  else
    q

/-- One call a caller can make. `dequeue` may only be called by a running execution
(`ConcurrencyCapacityReservation.release`, concurrency-capacity-reservation.ts lines 30-36, and
the held-execution path of `ConcurrencyControlService.remove`, concurrency-control.service.ts
lines 203-206). `remove` may be called with any id (`ConcurrencyControlService.remove` and
`removeAll`, concurrency-control.service.ts lines 200-228). -/
inductive Step (v : Variant) : Queue → Queue → Prop
  | enqueue (q : Queue) (id : Nat) : Step v q (enqueue q id)
  | dequeue (q : Queue) (h : 0 < q.running) : Step v q (dequeue q)
  | remove (q : Queue) (id : Nat) : Step v q (remove v q id)

/-- States reachable from `new ConcurrencyQueue(limit)` by any sequence of caller steps. -/
inductive Reachable (v : Variant) (limit : Nat) : Queue → Prop
  | init : Reachable v limit (initial limit)
  | step {q q' : Queue} : Reachable v limit q → Step v q q' → Reachable v limit q'

/-- A concrete call, for evaluating sequences. -/
inductive Call
  | enqueue (id : Nat)
  | dequeue
  | remove (id : Nat)
  deriving DecidableEq, Repr

/-- Apply one call. -/
def applyCall (v : Variant) (q : Queue) : Call → Queue
  | .enqueue id => enqueue q id
  | .dequeue => dequeue q
  | .remove id => remove v q id

/-- Apply a sequence of calls in order. -/
def runCalls (v : Variant) (calls : List Call) (q : Queue) : Queue :=
  calls.foldl (applyCall v) q

/-- `ConcurrencyControlService.removeAll` on one queue (concurrency-control.service.ts lines
222-228): snapshot the waiting ids with `getAll()`, then call `remove` on each. -/
def removeAll (v : Variant) (q : Queue) : Queue :=
  q.queue.foldl (remove v) q

end FormalVerify.Models.ConcurrencyQueue
