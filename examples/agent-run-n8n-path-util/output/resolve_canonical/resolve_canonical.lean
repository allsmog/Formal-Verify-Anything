import FormalVerify.Models.PathUtil
import FormalVerify.Bridge

open FormalVerify.Models.PathUtil
set_option maxHeartbeats 400000

theorem resolve_canonical : ∀ cwd p : RawPath, ∀ s ∈ resolveSegs cwd p, GoodSeg s := by
  have h0 : ∀ p : RawPath, splitSlash p ≠ [] := by
    intro p
    cases p with
    | nil => simp [splitSlash]
    | cons c cs =>
      unfold splitSlash
      split
      · simp
      · split <;> simp
  have h1 : ∀ p : RawPath, ∀ s ∈ splitSlash p, '/' ∉ s := by
    intro p
    induction p with
    | nil => simp [splitSlash]
    | cons c cs ih =>
      unfold splitSlash
      split
      · intro s hs
        simp only [List.mem_cons] at hs
        rcases hs with hs | hs
        · simp [hs]
        · exact ih s hs
      · rename_i hc
        split
        · rename_i heq
          exact absurd heq (h0 cs)
        · rename_i s0 rest heq
          intro s hs
          simp only [List.mem_cons] at hs
          rcases hs with hs | hs
          · subst hs
            have := ih s0 (by rw [heq]; simp)
            simp only [List.mem_cons, not_or]
            exact ⟨fun h => hc h.symm, this⟩
          · exact ih s (by rw [heq]; simp [hs])
  have hN : ∀ segs acc : List RawPath, (∀ s ∈ acc, GoodSeg s) → (∀ s ∈ segs, '/' ∉ s) → ∀ s ∈ segs.foldl normStep acc, GoodSeg s := by
    intro segs
    induction segs with
    | nil => intro acc hacc _; simpa using hacc
    | cons g gs ih =>
      intro acc hacc hsegs
      simp only [List.foldl_cons]
      apply ih
      · unfold normStep
        split
        · exact hacc
        · split
          · exact hacc
          · split
            · intro s hs
              exact hacc s (List.mem_of_mem_dropLast hs)
            · rename_i ha hb hc
              intro s hs
              simp only [List.mem_append, List.mem_singleton] at hs
              rcases hs with hs | hs
              · exact hacc s hs
              · subst hs
                exact ⟨ha, hsegs s (by simp), hb, hc⟩
      · intro s hs
        exact hsegs s (by simp [hs])
  intro cwd p
  unfold resolveSegs normalizeSegs
  apply hN
  · simp
  · exact h1 _

#fva_audit resolve_canonical
