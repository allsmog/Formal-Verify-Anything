import FormalVerify.Examples.ConcurrencyQueueModel
import Mathlib.Tactic.NormNum
import FormalVerify.Bridge

open FormalVerify.Examples.ConcurrencyQueue
set_option maxHeartbeats 400000

theorem current_queue_exceeds_limit :
    ∃ q, Reachable .current 1 q ∧ 1 < q.running  := by
  constructor
  ·
    constructor
    ·
      apply FormalVerify.Examples.ConcurrencyQueue.Reachable.step
      ·
        refine FormalVerify.Examples.ConcurrencyQueue.Reachable.step ?_ ?_ ?_
        fva_done "n5"
      ·
        fva_probe "n6"
      ·
        fva_probe "n7"
    ·
      fva_probe "n4"
  ·
    fva_probe "n2"
