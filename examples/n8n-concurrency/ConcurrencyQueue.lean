import FormalVerify.Examples.ConcurrencyQueueModel
import FormalVerify.Bridge
import Mathlib.Tactic.NormNum

open FormalVerify.Examples.ConcurrencyQueue

/-! ## Counterexamples for the shipped `remove()` -/

/-- The exact call sequence of n8n's own unit test `should limit concurrency`,
with limit 1. After `remove('4')`, executions 3 and 5 both run. -/
theorem n8n_unit_test_runs_two_with_limit_one :
    (runCalls .current
      [.enqueue 1, .enqueue 2, .enqueue 3, .enqueue 4, .enqueue 5,
       .dequeue, .dequeue, .remove 4] (initial 1)).running = 2 := by
  rfl

/-- `removeAll()` calls `remove()` for each waiting ID. Each call lets the
next waiting execution run, so half of the waiting executions start. -/
theorem remove_all_starts_waiting_executions :
    (runCalls .current
      [.enqueue 1, .enqueue 2, .enqueue 3, .enqueue 4, .enqueue 5,
       .remove 2, .remove 3, .remove 4, .remove 5] (initial 1)).running = 3 := by
  rfl

/-- The shipped queue can reach a state above its limit. -/
theorem current_queue_exceeds_limit :
    ∃ q, Reachable .current 1 q ∧ 1 < q.running :=
  ⟨removeCurrent 2 (enqueue 3 (enqueue 2 (enqueue 1 (initial 1)))),
    .step (.step (.step (.step .initial (.enqueue _ 1)) (.enqueue _ 2)) (.enqueue _ 3))
      (.remove _ 2),
    by decide⟩

/-! ## The capacity counter is right in both variants -/

theorem resolveNext_total (q : Queue) :
    (resolveNext q).capacity + (resolveNext q).running + ((resolveNext q).waiting.length : Int)
      = q.capacity + q.running + q.waiting.length := by
  unfold resolveNext
  split <;> (simp_all; try omega)

theorem erase_length_of_contains {l : List Nat} {id : Nat} (h : l.contains id = true) :
    ((l.erase id).length : Int) = l.length - 1 := by
  have mem : id ∈ l := by simpa using h
  have pos : 0 < l.length := List.length_pos_of_mem mem
  rw [List.length_erase_of_mem mem]
  omega

/-- `capacity = limit - running - waiting` holds after every call. -/
theorem capacity_accounting (v : Variant) {limit : Nat} {q : Queue}
    (reach : Reachable v limit q) :
    q.capacity + q.running + q.waiting.length = limit := by
  induction reach with
  | initial => simp [initial]
  | @step q _ _ step ih =>
    cases step with
    | enqueue id =>
      unfold enqueue; split <;> (simp_all; try omega)
    | dequeue busy =>
      unfold dequeue
      rw [resolveNext_total]
      dsimp only
      omega
    | remove id =>
      cases v <;> simp only [remove, removeCurrent, removeFixed] <;> split
      · rename_i h
        have := erase_length_of_contains h
        rw [resolveNext_total]
        dsimp only
        omega
      · exact ih
      · rename_i h
        have := erase_length_of_contains h
        dsimp only
        omega
      · exact ih

/-! ## The proposed `remove()` keeps the limit -/

/-- The safety invariant of the fixed queue. The last part also says that no
execution waits while a place is free. -/
def Safe (limit : Nat) (q : Queue) : Prop :=
  q.capacity + q.running + q.waiting.length = limit ∧ q.running ≤ limit ∧
    (q.waiting ≠ [] → q.running = limit)

theorem fixed_queue_safe {limit : Nat} {q : Queue}
    (reach : Reachable .fixed limit q) : Safe limit q := by
  induction reach with
  | initial => simp [Safe, initial]
  | @step q _ _ step ih =>
    obtain ⟨acct, le, full⟩ := ih
    cases step with
    | enqueue id =>
      unfold enqueue Safe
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
      unfold dequeue resolveNext Safe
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
        have := erase_length_of_contains h
        refine ⟨by simp only at this ⊢; omega, le, fun _ => full ?_⟩
        intro hnil
        simp [hnil] at h
      · exact ⟨acct, le, full⟩

/-- With the proposed `remove()`, the queue never runs more than `limit`. -/
theorem fixed_queue_respects_limit {limit : Nat} {q : Queue}
    (reach : Reachable .fixed limit q) : q.running ≤ limit :=
  (fixed_queue_safe reach).2.1

/-- With the proposed `remove()`, n8n's unit test runs only execution 3. -/
theorem n8n_unit_test_fixed_runs_one :
    (runCalls .fixed
      [.enqueue 1, .enqueue 2, .enqueue 3, .enqueue 4, .enqueue 5,
       .dequeue, .dequeue, .remove 4] (initial 1)).running = 1 := by
  rfl

#fva_audit n8n_unit_test_runs_two_with_limit_one
#fva_audit remove_all_starts_waiting_executions
#fva_audit current_queue_exceeds_limit
#fva_audit capacity_accounting
#fva_audit fixed_queue_safe
#fva_audit fixed_queue_respects_limit
#fva_audit n8n_unit_test_fixed_runs_one
