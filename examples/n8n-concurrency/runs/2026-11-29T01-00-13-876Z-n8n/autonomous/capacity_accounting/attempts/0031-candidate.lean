import FormalVerify.Examples.ConcurrencyQueueModel
import Mathlib.Tactic.NormNum
import FormalVerify.Bridge

open FormalVerify.Examples.ConcurrencyQueue
set_option maxHeartbeats 400000

theorem capacity_accounting (v : Variant) {limit : Nat} {q : Queue}
    (reach : Reachable v limit q) :
    q.capacity + q.running + q.waiting.length = limit  := by
  induction limit
  ·
    simp_all
    ·
      field_simp at *
      fva_done "n3"
  ·
    fva_probe "n2"
