import FormalVerify.Examples.ConcurrencyQueueModel
import Mathlib.Tactic.NormNum
import FormalVerify.Bridge

open FormalVerify.Examples.ConcurrencyQueue
set_option maxHeartbeats 400000

theorem capacity_accounting (v : Variant) {limit : Nat} {q : Queue}
    (reach : Reachable v limit q) :
    q.capacity + q.running + q.waiting.length = limit  := by
  induction reach
  ·
    simp [FormalVerify.Examples.ConcurrencyQueue.initial]
  ·
    rename_i hr hs ih
    cases v <;> cases hs <;> simp only [FormalVerify.Examples.ConcurrencyQueue.enqueue, FormalVerify.Examples.ConcurrencyQueue.dequeue, FormalVerify.Examples.ConcurrencyQueue.remove, FormalVerify.Examples.ConcurrencyQueue.resolveNext, FormalVerify.Examples.ConcurrencyQueue.removeCurrent, FormalVerify.Examples.ConcurrencyQueue.removeFixed] at * <;> (repeat' split) <;> (try simp_all) <;> (try omega)
    ·
      rename_i b i xs hm hq
      have hl := List.length_pos_of_mem hm
      omega
      fva_done "n3"
    ·
      fva_probe "n4"
    ·
      fva_probe "n5"
