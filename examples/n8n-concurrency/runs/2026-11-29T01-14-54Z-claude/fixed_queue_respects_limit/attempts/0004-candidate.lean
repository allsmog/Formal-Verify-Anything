import FormalVerify.Examples.ConcurrencyQueueModel
import Mathlib.Tactic.NormNum
import FormalVerify.Bridge

open FormalVerify.Examples.ConcurrencyQueue
set_option maxHeartbeats 400000

theorem fixed_queue_respects_limit {limit : Nat} {q : Queue}
    (reach : Reachable .fixed limit q) : q.running ≤ limit  := by
  induction reach <;> simp_all [FormalVerify.Examples.ConcurrencyQueue.Queue.running] <;> split_ifs at * <;> simp_all <;> omega
  fva_done "n0"
