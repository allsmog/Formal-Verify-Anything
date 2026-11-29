import FormalVerify.Models.ConcurrencyQueue
import FormalVerify.Bridge

open FormalVerify.Models.ConcurrencyQueue
set_option maxHeartbeats 400000

theorem fixed_invariant {limit : Nat} {q : Queue} (reach : Reachable .fixed limit q) : q.capacity = (limit : Int) - q.running - q.queue.length ∧ q.running ≤ limit ∧ (q.queue ≠ [] → q.running = limit) := by
  induction reach with
  | init =>
    simp [initial]
  | @step q q' _ step ih =>
    obtain ⟨hc, hr, hw⟩ := ih
    cases step with
    | enqueue id =>
      unfold enqueue
      dsimp only
      split
      · simp only [List.length_append, List.length_singleton]
        refine ⟨by push_cast; omega, hr, ?_⟩
        intro _
        by_cases hq : q.queue = []
        · simp [hq] at hc
          omega
        · exact hw hq
      · refine ⟨by push_cast; omega, ?_, ?_⟩
        · show q.running + 1 ≤ limit
          by_cases hq : q.queue = []
          · simp [hq] at hc
            omega
          · have := hw hq
            omega
        · intro hq
          exact absurd (hw hq) (by omega)
    | dequeue h =>
      unfold dequeue resolveNext
      dsimp only
      cases hq : q.queue with
      | nil =>
        simp only [hq, List.length_nil] at hc ⊢
        refine ⟨by push_cast; omega, by omega, by simp⟩
      | cons x rest =>
        have hrl := hw (by simp [hq])
        simp only [hq, List.length_cons] at hc ⊢
        refine ⟨by push_cast; omega, by omega, fun _ => by omega⟩
    | remove id =>
      unfold remove
      split
      · rename_i hm
        have hne : q.queue ≠ [] := List.ne_nil_of_mem hm
        have hrl := hw hne
        have hlen := List.length_erase_of_mem hm
        have hpos := List.length_pos_of_ne_nil hne
        dsimp only
        refine ⟨?_, hr, fun _ => hrl⟩
        rw [hlen]
        have : ((q.queue.length - 1 : Nat) : Int) = (q.queue.length : Int) - 1 := by omega
        rw [this]
        omega
      · exact ⟨hc, hr, hw⟩

#fva_audit fixed_invariant
