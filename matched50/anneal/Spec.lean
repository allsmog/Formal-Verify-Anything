module
prelude
public import Trusted.MirSemantics

@[expose] public section
namespace Spec
open Trusted.MirAst Trusted.MirSemantics

def query (a b : Bool) : Query := { args := [.bool a, .bool b] }

def expected : Bool → Bool → Nat
  | false, false => @FF@
  | false, true  => @FT@
  | true, false  => @TF@
  | true, true   => @TT@

def answer (a b : Bool) : TerminalOut :=
  .returned ⟨.scalar ⟨.i64, false, BitVec.ofNat 128 (expected a b)⟩, ⟨[]⟩⟩

noncomputable def correct (program : Program) : Prop :=
  ∀ a b : Bool,
    let entry := entryProgForBody program 0
    let q := query a b
    SatisfiesPost entry q (fun outcome => outcome = answer a b) ∧
    (¬ Diverges entry q) ∧ Behavior entry q (answer a b)

noncomputable def specs : Specs := ⟨fun _ _ => True, correct⟩

end Spec
end
