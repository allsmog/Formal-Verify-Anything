import FormalVerify.Models.PathUtil
import FormalVerify.Bridge

open FormalVerify.Models.PathUtil
set_option maxHeartbeats 400000

theorem root_parent_false_negative : (Contained ['/', 'w'] ['/'] ['/', 'e', 't', 'c'] ∧ isContainedWithin ['/', 'w'] ['/'] ['/', 'e', 't', 'c'] = false) ∧ (Contained ['/', 'w'] ['/', '/'] ['/', 'a', '/', 'b'] ∧ isContainedWithin ['/', 'w'] ['/', '/'] ['/', 'a', '/', 'b'] = false) ∧ safeJoinPath joinRaw ['/', 'w'] ['/'] [['e', 't', 'c']] = none ∧ pathSegmentsBetween ['/', 'w'] ['/'] ['/', 'a', '/', 'b'] = none ∧ isContainedWithinFixed ['/', 'w'] ['/'] ['/', 'e', 't', 'c'] = true := by
  unfold Contained
  decide

#fva_audit root_parent_false_negative
