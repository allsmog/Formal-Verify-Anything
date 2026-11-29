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
      right
      ·
        econstructor
        fva_done "n10"
      ·
        fva_probe "n11"
      ·
        fva_probe "n12"
    ·
      fva_probe "n9"
  ·
    fva_probe "n2"
