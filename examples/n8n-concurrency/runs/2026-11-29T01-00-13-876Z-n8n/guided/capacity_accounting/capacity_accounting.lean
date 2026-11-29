import FormalVerify.Examples.ConcurrencyQueueModel
import Mathlib.Tactic.NormNum
import FormalVerify.Bridge

open FormalVerify.Examples.ConcurrencyQueue
set_option maxHeartbeats 400000

theorem capacity_accounting (v : Variant) {limit : Nat} {q : Queue}
    (reach : Reachable v limit q) :
    q.capacity + q.running + q.waiting.length = limit  := by
  have total : ∀ q : Queue,
      (resolveNext q).capacity + (resolveNext q).running + ((resolveNext q).waiting.length : Int)
        = q.capacity + q.running + q.waiting.length := by
    intro q
    unfold resolveNext
    split <;> (simp_all; try omega)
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
    cases step with
    | enqueue id =>
      unfold enqueue; split <;> (simp_all; try omega)
    | dequeue busy =>
      unfold dequeue
      rw [total]
      dsimp only
      omega
    | remove id =>
      cases v <;> simp only [remove, removeCurrent, removeFixed] <;> split
      · rename_i h
        have := erased _ _ h
        rw [total]
        dsimp only
        omega
      · exact ih
      · rename_i h
        have := erased _ _ h
        dsimp only
        omega
      · exact ih

#fva_audit capacity_accounting
