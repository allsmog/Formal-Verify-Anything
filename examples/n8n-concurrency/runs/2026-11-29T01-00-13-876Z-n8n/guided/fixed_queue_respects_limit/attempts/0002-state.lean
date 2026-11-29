import FormalVerify.Examples.ConcurrencyQueueModel
import Mathlib.Tactic.NormNum
import FormalVerify.Bridge

open FormalVerify.Examples.ConcurrencyQueue
set_option maxHeartbeats 400000

theorem fixed_queue_respects_limit {limit : Nat} {q : Queue}
    (reach : Reachable .fixed limit q) : q.running ≤ limit  := by
  have safe : ∀ q : Queue, Reachable .fixed limit q →
    q.capacity + q.running + q.waiting.length = limit ∧ q.running ≤ limit ∧
      (q.waiting ≠ [] → q.running = limit) := by
    fva_probe "n1"
  fva_probe "n2"
