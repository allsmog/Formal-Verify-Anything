import FormalVerify.Examples.ConcurrencyQueueModel
import Mathlib.Tactic.NormNum
import FormalVerify.Bridge

open FormalVerify.Examples.ConcurrencyQueue
set_option maxHeartbeats 400000

theorem n8n_unit_test_fixed_runs_one :
    (runCalls .fixed
      [.enqueue 1, .enqueue 2, .enqueue 3, .enqueue 4, .enqueue 5,
       .dequeue, .dequeue, .remove 4] (initial 1)).running = 1  := by
  rfl

#fva_audit n8n_unit_test_fixed_runs_one
