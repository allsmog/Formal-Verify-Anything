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
      simp only [FormalVerify.Examples.ConcurrencyQueue.enqueue]; split <;> simp_all <;> omega
      fva_done "n3"
    ·
      fva_probe "n4"
    ·
      fva_probe "n5"
