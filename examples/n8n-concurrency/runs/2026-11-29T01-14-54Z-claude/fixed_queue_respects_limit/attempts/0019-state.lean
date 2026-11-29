import FormalVerify.Examples.ConcurrencyQueueModel
import Mathlib.Tactic.NormNum
import FormalVerify.Bridge

open FormalVerify.Examples.ConcurrencyQueue
set_option maxHeartbeats 400000

theorem fixed_queue_respects_limit {limit : Nat} {q : Queue}
    (reach : Reachable .fixed limit q) : q.running ≤ limit  := by
  induction reach
  ·
    simp [FormalVerify.Examples.ConcurrencyQueue.initial]
  ·
    rename_i b a hr hs ih
    cases hs <;> (try simp_all) <;> (try omega)
    ·
      have hinv : ((b.running : Int) + b.capacity + (b.waiting.length : Int) = (limit : Int)) := by
        fva_probe "n6"
      fva_probe "n7"
    ·
      fva_probe "n4"
    ·
      fva_probe "n5"
