import FormalVerify.Examples.ConcurrencyQueueModel
import Mathlib.Tactic.NormNum
import FormalVerify.Bridge

open FormalVerify.Examples.ConcurrencyQueue
set_option maxHeartbeats 400000

theorem remove_all_starts_waiting_executions :
    (runCalls .current
      [.enqueue 1, .enqueue 2, .enqueue 3, .enqueue 4, .enqueue 5,
       .remove 2, .remove 3, .remove 4, .remove 5] (initial 1)).running = 3  := by
  rfl

#fva_audit remove_all_starts_waiting_executions
