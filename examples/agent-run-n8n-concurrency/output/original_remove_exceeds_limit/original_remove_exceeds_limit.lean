import FormalVerify.Models.ConcurrencyQueue
import FormalVerify.Bridge

open FormalVerify.Models.ConcurrencyQueue
set_option maxHeartbeats 400000

theorem original_remove_exceeds_limit : (runCalls .original [.enqueue 1, .enqueue 2, .enqueue 3, .remove 3] (initial 1)).running = 2 := by
  decide

#fva_audit original_remove_exceeds_limit
