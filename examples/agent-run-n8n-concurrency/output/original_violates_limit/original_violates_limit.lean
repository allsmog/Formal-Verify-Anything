import FormalVerify.Models.ConcurrencyQueue
import FormalVerify.Bridge

open FormalVerify.Models.ConcurrencyQueue
set_option maxHeartbeats 400000

theorem original_violates_limit (limit : Nat) : ∃ q, Reachable .original limit q ∧ limit < q.running := by
  have fill : ∀ n, n ≤ limit → Reachable .original limit { capacity := (limit : Int) - n, queue := [], running := n } := by
    intro n
    induction n with
    | zero =>
      intro _
      simpa [initial] using (Reachable.init : Reachable .original limit (initial limit))
    | succ k ih =>
      intro hk
      have r := Reachable.step (ih (by omega)) (Step.enqueue _ 0)
      have e : enqueue { capacity := (limit : Int) - k, queue := [], running := k } 0 = { capacity := (limit : Int) - (k + 1 : Nat), queue := [], running := k + 1 } := by
        unfold enqueue
        rw [if_neg (by push_cast; omega)]
        push_cast
        congr 1
        ring
      rw [e] at r
      exact r
  have full := fill limit le_rfl
  have r := Reachable.step (Reachable.step (Reachable.step full (Step.enqueue _ 1)) (Step.enqueue _ 2)) (Step.remove _ 2)
  refine ⟨_, r, ?_⟩
  simp [enqueue, remove, resolveNext]

#fva_audit original_violates_limit
