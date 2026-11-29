import FormalVerify.Models.ConcurrencyQueue
import FormalVerify.Bridge

open FormalVerify.Models.ConcurrencyQueue
set_option maxHeartbeats 400000

theorem fixed_same_sequence : runCalls .fixed [.enqueue 1, .enqueue 2, .enqueue 3, .remove 3] (initial 1) = (⟨-1, [2], 1⟩ : Queue) ∧ runCalls .fixed [.enqueue 1, .enqueue 2, .enqueue 3, .remove 3, .dequeue] (initial 1) = (⟨0, [], 1⟩ : Queue) := by
  decide

#fva_audit fixed_same_sequence
