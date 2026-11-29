import Init

/-!
A model of n8n's `ConcurrencyQueue`
(`packages/cli/src/concurrency/concurrency-queue.ts`).

Each function below mirrors one method of the TypeScript class line by line.
The class itself only stores `capacity` and the FIFO `queue`. The model adds
one ghost counter, `running`, that counts the executions the queue has let
through and that have not yet called `dequeue`. The class does not store this
value, but the concurrency limit is a claim about it.

This module contains definitions only. It imports no example proofs.
-/

namespace FormalVerify.Examples.ConcurrencyQueue

/-- The queue state. `waiting` is `this.queue`, by execution ID, oldest first. -/
structure Queue where
  capacity : Int
  waiting : List Nat
  running : Nat
  deriving DecidableEq, Repr

/-- `new ConcurrencyQueue(limit)`. -/
def initial (limit : Nat) : Queue :=
  { capacity := limit, waiting := [], running := 0 }

/-- `resolveNext()`: shift the oldest waiting execution and let it run. -/
def resolveNext (q : Queue) : Queue :=
  match q.waiting with
  | [] => q
  | _ :: rest => { q with waiting := rest, running := q.running + 1 }

/-- `enqueue(id)`: take a place, then wait if the place is below zero. -/
def enqueue (id : Nat) (q : Queue) : Queue :=
  if q.capacity - 1 < 0 then
    { q with capacity := q.capacity - 1, waiting := q.waiting ++ [id] }
  else
    { q with capacity := q.capacity - 1, running := q.running + 1 }

/-- `dequeue()`: a running execution finished and gives its place back. -/
def dequeue (q : Queue) : Queue :=
  resolveNext { q with capacity := q.capacity + 1, running := q.running - 1 }

/-- `remove(id)` as n8n ships it: splice, give a place back, then `resolveNext()`. -/
def removeCurrent (id : Nat) (q : Queue) : Queue :=
  if q.waiting.contains id then
    resolveNext { q with waiting := q.waiting.erase id, capacity := q.capacity + 1 }
  else q

/-- The proposed `remove(id)`: splice and give a place back, without `resolveNext()`. -/
def removeFixed (id : Nat) (q : Queue) : Queue :=
  if q.waiting.contains id then
    { q with waiting := q.waiting.erase id, capacity := q.capacity + 1 }
  else q

inductive Variant where
  | current
  | fixed
  deriving DecidableEq, Repr

def remove : Variant → Nat → Queue → Queue
  | .current => removeCurrent
  | .fixed => removeFixed

/-- One call into the class. Only a running execution calls `dequeue()`. -/
inductive Step (v : Variant) : Queue → Queue → Prop where
  | enqueue (q : Queue) (id : Nat) : Step v q (enqueue id q)
  | dequeue (q : Queue) (busy : 0 < q.running) : Step v q (dequeue q)
  | remove (q : Queue) (id : Nat) : Step v q (remove v id q)

/-- Every state that some finite sequence of calls can reach from `initial limit`. -/
inductive Reachable (v : Variant) (limit : Nat) : Queue → Prop where
  | initial : Reachable v limit (initial limit)
  | step {before after : Queue} :
      Reachable v limit before → Step v before after → Reachable v limit after

/-- A concrete call sequence, for counterexamples that Lean can evaluate. -/
inductive Call where
  | enqueue (id : Nat)
  | dequeue
  | remove (id : Nat)
  deriving DecidableEq, Repr

def Call.run (v : Variant) : Call → Queue → Queue
  | .enqueue id => ConcurrencyQueue.enqueue id
  | .dequeue => ConcurrencyQueue.dequeue
  | .remove id => ConcurrencyQueue.remove v id

def runCalls (v : Variant) (calls : List Call) (q : Queue) : Queue :=
  calls.foldl (fun state call => call.run v state) q

end FormalVerify.Examples.ConcurrencyQueue
