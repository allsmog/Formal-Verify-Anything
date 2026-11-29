import FormalVerify.Models.PathUtil
import FormalVerify.Bridge

open FormalVerify.Models.PathUtil
set_option maxHeartbeats 400000

theorem isContainedWithin_complete_nonroot : ∀ cwd parent child : RawPath, resolveSegs cwd parent ≠ [] → Contained cwd parent child → isContainedWithin cwd parent child = true := by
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
  have h2 : ∀ a b : RawPath, splitSlash (a ++ '/' :: b) = splitSlash a ++ splitSlash b := by
    intro a b
    induction a with
    | nil => simp [splitSlash]
    | cons c cs ih =>
      simp only [List.cons_append]
      by_cases hc : c = '/'
      · simp [splitSlash, hc, ih]
      · obtain ⟨s0, rest, heq⟩ : ∃ s0 rest, splitSlash cs = s0 :: rest := by
          cases h : splitSlash cs with
          | nil => exact absurd h (h0 cs)
          | cons s0 rest => exact ⟨s0, rest, rfl⟩
        simp [splitSlash, hc, ih, heq]
  have h3 : ∀ s : RawPath, '/' ∉ s → splitSlash s = [s] := by
    intro s
    induction s with
    | nil => intro _; simp [splitSlash]
    | cons c cs ih =>
      intro hs
      simp only [List.mem_cons, not_or] at hs
      unfold splitSlash
      rw [if_neg (fun h => hs.1 h.symm), ih hs.2]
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
  have hR : ∀ cwd p : RawPath, ∀ s ∈ resolveSegs cwd p, GoodSeg s := by
    intro cwd p
    unfold resolveSegs normalizeSegs
    apply hN
    · simp
    · exact h1 _
  have hT : ∀ xs : List RawPath, ∀ x : RawPath, '/' ∉ x → (∀ s ∈ xs, '/' ∉ s) → splitSlash (x ++ renderSegs xs) = x :: xs := by
    intro xs
    induction xs with
    | nil => intro x hx _; simp [renderSegs, h3 x hx]
    | cons y ys ih =>
      intro x hx hys
      have e : x ++ renderSegs (y :: ys) = x ++ '/' :: (y ++ renderSegs ys) := by simp [renderSegs]
      rw [e, h2, h3 x hx, ih y (hys y (by simp)) (fun s hs => hys s (by simp [hs]))]
      simp
  have hS : ∀ xs : List RawPath, (∀ s ∈ xs, GoodSeg s) → splitSlash (renderSegs xs) = [] :: xs := by
    intro xs hxs
    have := hT xs [] (by simp) (fun s hs => (hxs s hs).2.1)
    simpa using this
  have hNE : ∀ xs : List RawPath, xs ≠ [] → (∀ s ∈ xs, GoodSeg s) → 2 ≤ (renderSegs xs).length := by
    intro xs hne hxs
    obtain ⟨x, xs', rfl⟩ := List.exists_cons_of_ne_nil hne
    have hx := (hxs x (by simp)).1
    have : 1 ≤ x.length := by
      cases x with
      | nil => exact absurd rfl hx
      | cons _ _ => simp
    simp [renderSegs]
    omega
  have hPre : ∀ xs ys : List RawPath, (∀ s ∈ xs, GoodSeg s) → (∀ s ∈ ys, GoodSeg s) → xs ≠ [] → ((renderSegs xs ++ ['/']) <+: render ys ↔ ∃ s t, ys = xs ++ s :: t) := by
    intro xs ys hxs hys hx
    by_cases hy : ys = []
    · subst hy
      constructor
      · intro h
        have hl := h.length_le
        have hl2 := hNE xs hx hxs
        have e : (render ([] : List RawPath)).length = 1 := rfl
        rw [e, List.length_append] at hl
        simp only [List.length_singleton] at hl
        omega
      · rintro ⟨s, t, h⟩
        simp at h
    · simp only [render, hy, if_false]
      constructor
      · rintro ⟨r, hr⟩
        have e := congrArg splitSlash hr
        rw [hS ys hys, List.append_assoc, List.singleton_append, h2, hS xs hxs] at e
        obtain ⟨s, t, hst⟩ : ∃ s t, splitSlash r = s :: t := by
          cases h : splitSlash r with
          | nil => exact absurd h (h0 r)
          | cons s t => exact ⟨s, t, rfl⟩
        refine ⟨s, t, ?_⟩
        rw [hst] at e
        simpa using e.symm
      · rintro ⟨s, t, rfl⟩
        refine ⟨s ++ renderSegs t, ?_⟩
        simp [renderSegs]
  intro cwd p c hx h
  have hp := hR cwd p
  have hc := hR cwd c
  unfold Contained at h
  unfold isContainedWithin resolve
  dsimp only
  obtain ⟨t, ht⟩ := h
  cases t with
  | nil =>
    simp at ht
    simp [ht]
  | cons s t =>
    split
    · rfl
    · rw [List.isPrefixOf_iff_prefix]
      simp only [render, hx, if_false]
      exact (hPre _ _ hp hc hx).2 ⟨s, t, ht.symm⟩

#fva_audit isContainedWithin_complete_nonroot
