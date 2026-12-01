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
        have hcons : ∀ s, FormalVerify.Examples.ConcurrencyQueue.Reachable FormalVerify.Examples.ConcurrencyQueue.Variant.fixed limit s → (↑(FormalVerify.Examples.ConcurrencyQueue.Queue.running s) + FormalVerify.Examples.ConcurrencyQueue.Queue.capacity s + ↑(List.length (FormalVerify.Examples.ConcurrencyQueue.Queue.waiting s)) : Int) = ↑limit := by
          intro s hs
          ·
            induction hs <;> (try (rename_i hst; cases hst)) <;> (try simp_all) <;> (try omega)
            ·
              simp [FormalVerify.Examples.ConcurrencyQueue.initial]
            ·
              simp [FormalVerify.Examples.ConcurrencyQueue.initial]
            ·
              rename_i hreach hstep hih
              cases hstep <;> simp [FormalVerify.Examples.ConcurrencyQueue.enqueue, FormalVerify.Examples.ConcurrencyQueue.dequeue, FormalVerify.Examples.ConcurrencyQueue.remove, FormalVerify.Examples.ConcurrencyQueue.removeFixed, FormalVerify.Examples.ConcurrencyQueue.resolveNext] <;> (repeat' split) <;> (try simp_all) <;> (try omega)
              ·
                rename_i hm
                have hpos := List.length_pos_of_mem hm
                omega
        exact hcons b hr
      simp only [FormalVerify.Examples.ConcurrencyQueue.enqueue] at *
      split <;> simp_all <;> omega
    ·
      simp only [FormalVerify.Examples.ConcurrencyQueue.dequeue] at *; omega
      fva_done "n4"
    ·
      fva_probe "n5"
