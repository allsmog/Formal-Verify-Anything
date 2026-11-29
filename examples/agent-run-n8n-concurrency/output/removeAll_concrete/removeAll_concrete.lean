import FormalVerify.Models.ConcurrencyQueue
import FormalVerify.Bridge

open FormalVerify.Models.ConcurrencyQueue
set_option maxHeartbeats 400000

theorem removeAll_concrete : (removeAll .original (runCalls .original [.enqueue 1, .enqueue 2, .enqueue 3, .enqueue 4, .enqueue 5] (initial 1))).running = 3 ∧ removeAll .fixed (runCalls .fixed [.enqueue 1, .enqueue 2, .enqueue 3, .enqueue 4, .enqueue 5] (initial 1)) = (⟨0, [], 1⟩ : Queue) := by
  decide

#fva_audit removeAll_concrete
