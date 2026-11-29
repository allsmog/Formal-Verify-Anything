import FormalVerify.Examples.ConcurrencyQueueModel
import Mathlib.Tactic.NormNum
import FormalVerify.Bridge

open FormalVerify.Examples.ConcurrencyQueue
set_option maxHeartbeats 400000

theorem current_queue_exceeds_limit :
    ∃ q, Reachable .current 1 q ∧ 1 < q.running  := by
  constructor
  ·
    refine ⟨?_, ?_⟩
    ·
      first | (apply FormalVerify.Examples.ConcurrencyQueue.Reachable.step <;> constructor) | (econstructor <;> econstructor)
      fva_done "n8"
    ·
      fva_probe "n9"
  ·
    fva_probe "n2"
