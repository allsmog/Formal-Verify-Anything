module
prelude
public import Expected
import Anneal.MirWp

namespace Proof
open Trusted.MirAst Trusted.MirSemantics Anneal.MirWp

set_option maxHeartbeats 8000000
set_option maxRecDepth 8192

theorem execution (a b : Bool) :
    execProg (entryProgForBody Captured.program 0) 128 (Spec.query a b)
      (fun outcome => outcome = Spec.answer a b) := by
  cases a <;> cases b <;> rfl

theorem correct : Spec.correct Captured.program := by
  intro a b
  have ⟨post, terminates, out, returned, result⟩ :=
    wellFormed_and_spec_of_wp (entryProgForBody Captured.program 0)
      (Spec.query a b) 128 (fun outcome => outcome = Spec.answer a b)
      (wpProg_of_execProg (execution a b))
  exact ⟨post, terminates, result ▸ returned⟩

public theorem verify : Expected.claim := by
  refine ⟨rfl, rfl, rfl, rfl, rfl, rfl, ?_, correct⟩
  intro id body found
  cases id with
  | zero =>
      have same : Captured.program.bodies[0] = body := Option.some.inj found
      subst body
      refine ⟨found, rfl, ?_⟩
      intro args valid _
      change checkArgsMatch args [.bool, .bool] = true at valid
      obtain ⟨v, tail, eq1, hv, rest⟩ := checkArgsMatch_cons_iff.mp valid
      obtain ⟨a, ha⟩ := checkVal_bool_iff.mp hv
      obtain ⟨w, last, eq2, hw, emp⟩ := checkArgsMatch_cons_iff.mp rest
      obtain ⟨b, hb⟩ := checkVal_bool_iff.mp hw
      have nil : last = [] := checkArgsMatch_nil_iff.mp emp
      subst nil
      subst eq2
      subst eq1
      subst ha
      subst hb
      exact (correct a b).1.1
  | succ id => cases found
end Proof
