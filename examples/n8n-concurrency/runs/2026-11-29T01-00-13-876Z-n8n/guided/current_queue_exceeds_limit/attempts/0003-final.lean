import FormalVerify.Examples.ConcurrencyQueueModel
import Mathlib.Tactic.NormNum
import FormalVerify.Bridge

open FormalVerify.Examples.ConcurrencyQueue
set_option maxHeartbeats 400000

theorem current_queue_exceeds_limit :
    ∃ q, Reachable .current 1 q ∧ 1 < q.running  := by
  refine ⟨removeCurrent 2 (enqueue 3 (enqueue 2 (enqueue 1 (initial 1)))), ?_, by decide⟩
  exact .step (.step (.step (.step .initial (.enqueue _ 1)) (.enqueue _ 2)) (.enqueue _ 3)) (.remove _ 2)

#fva_audit current_queue_exceeds_limit
