import Std.Tactic

-- Mathematical model over ordered naturals. This does not verify JS or a compiler.
theorem midpoint_difference (a b : Nat) (ordered : a ≤ b) :
    a + (b - a) / 2 = (a + b) / 2 := by
  omega

theorem wrapped_byte_example : ((1 + 255) % 256) / 2 ≠ (1 + 255 : Nat) / 2 := by
  decide
