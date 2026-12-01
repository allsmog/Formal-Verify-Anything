import FormalVerify.Examples.ConcurrencyQueueModel
import Mathlib.Tactic.NormNum
import FormalVerify.Bridge

open FormalVerify.Examples.ConcurrencyQueue
set_option maxHeartbeats 400000

theorem fixed_queue_respects_limit {limit : Nat} {q : Queue}
    (reach : Reachable .fixed limit q) : q.running ≤ limit  := by
  have safe : ∀ q : Queue, Reachable .fixed limit q →
    q.capacity + q.running + q.waiting.length = limit ∧ q.running ≤ limit ∧
      (q.waiting ≠ [] → q.running = limit) := by
    intro q reach
    have erased : ∀ (l : List Nat) (id : Nat), l.contains id = true →
        ((l.erase id).length : Int) = l.length - 1 := by
      intro l id h
      have mem : id ∈ l := by simpa using h
      have pos : 0 < l.length := List.length_pos_of_mem mem
      rw [List.length_erase_of_mem mem]
      omega
    induction reach with
    | initial => simp [initial]
    | @step q _ _ step ih =>
      obtain ⟨acct, le, full⟩ := ih
      cases step with
      | enqueue id =>
        unfold enqueue
        cases hw : q.waiting with
        | nil =>
          simp only [hw, List.length_nil, Nat.cast_zero, add_zero] at acct
          split
          · simp only [List.nil_append, List.length_singleton]
            exact ⟨by push_cast; omega, le, fun _ => by omega⟩
          · rename_i h
            refine ⟨?_, ?_, fun h => (h rfl).elim⟩
            · simp only [List.length_nil, Nat.cast_zero, add_zero]; push_cast; omega
            · show q.running + 1 ≤ limit; omega
        | cons head rest =>
          have run_full : q.running = limit := full (by simp [hw])
          simp only [hw, List.length_cons] at acct
          have neg : q.capacity - 1 < 0 := by push_cast at acct; omega
          simp only [neg, if_true, List.length_append, List.length_cons, List.length_nil]
          exact ⟨by push_cast at acct ⊢; omega, le, fun _ => run_full⟩
      | dequeue busy =>
        unfold dequeue resolveNext
        cases hw : q.waiting with
        | nil =>
          simp only [hw, List.length_nil, Nat.cast_zero, add_zero] at acct ⊢
          exact ⟨by omega, by omega, fun h => (h rfl).elim⟩
        | cons head rest =>
          have run_full : q.running = limit := full (by simp [hw])
          simp only [hw, List.length_cons] at acct ⊢
          exact ⟨by push_cast at acct ⊢; omega, by omega, fun _ => by omega⟩
      | remove id =>
        simp only [remove, removeFixed]
        split
        · rename_i h
          have := erased _ _ h
          refine ⟨by simp only at this ⊢; omega, le, fun _ => full ?_⟩
          intro hnil
          simp [hnil] at h
        · exact ⟨acct, le, full⟩
  exact (safe q reach).2.1

#fva_audit fixed_queue_respects_limit
