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
      simp only [FormalVerify.Examples.ConcurrencyQueue.Reachable]
      fva_done "n3"
    ·
      fva_probe "n4"
  ·
    fva_probe "n2"
