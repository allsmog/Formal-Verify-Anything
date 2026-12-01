import FormalVerify.Models.PathUtil
import FormalVerify.Bridge

open FormalVerify.Models.PathUtil
set_option maxHeartbeats 400000

theorem conformance_jest_cases : resolve ['/', 'w'] ['/', 'a', '/', '.', '/', 'b', '/', '.', '.', '/', '.', '.', '/', '.', '.', '/', '/', 'c', '/'] = ['/', 'c'] ∧ isContainedWithin ['/', 'w'] ['/', 'p'] ['/', 'p', '/', '.', '.', '/', 'p', '/', 's'] = true ∧ isContainedWithin ['/', 'w'] ['/', 'p', '/'] ['/', 'p', '/', 's'] = true ∧ isContainedWithin ['/', 'w'] ['/', 'p'] ['/', 'p', '_', 'x'] = false ∧ isContainedWithin ['/', 'w'] ['/', 'p'] ['/', 'q', '/', 'p'] = false ∧ safeJoinPath joinRaw ['/', 'w'] ['p'] [['.', '.', '/', 'o']] = none ∧ safeJoinPath joinRaw ['/', 'w'] ['p'] [['.', '/', 'f', '/', '.', '.', '/', 'x']] = some ['p', '/', '.', '/', 'f', '/', '.', '.', '/', 'x'] ∧ safeJoinPath joinRaw ['/', 'w'] ['/', 'f'] [['/', 'b']] = some ['/', 'f', '/', '/', 'b'] ∧ safeJoinPath joinRaw ['/', 'w'] ['/', 'f', '/', 'b'] [['.', '.']] = none ∧ pathSegmentsBetween ['/', 'w'] ['/', 'a'] ['/', 'a', '/', 'b', '/', '.', '.', '/', 'b', '/', 'c', '/'] = some [['b'], ['c']] ∧ pathSegmentsBetween ['/', 'w'] ['/', 'a', '/', 'b'] ['/', 'a', '/', 'b', 'x'] = none ∧ pathSegmentsBetween ['/', 'w'] ['/', 'a', '/', 'b'] ['/', 'a', '/', 'b'] = some [] := by
  decide

#fva_audit conformance_jest_cases
