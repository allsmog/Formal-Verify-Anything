import Lean

/-!
Write one elaborated declaration, and every helper it needs that no import
already provides, as plain text.

This module is NOT trusted. It runs in the same process as the submitted proof,
so that proof can replace anything it writes. `FormalVerify/Checker.lean` reads
the text in a separate process that never runs proof code, and sends every
declaration through the kernel again. See `docs/kernel-replay.md`.
-/

open Lean Elab Command

namespace FormalVerify.Export

/-- The first line of an export. `Checker.lean` refuses any other version. -/
def formatHeader : String := "FVA-EXPORT 1"

private structure State where
  lines : Array String := #[formatHeader]
  names : Std.HashMap Name Nat := Std.HashMap.emptyWithCapacity.insert .anonymous 0
  levels : Std.HashMap Level Nat := Std.HashMap.emptyWithCapacity.insert .zero 0
  exprs : Std.HashMap Expr Nat := {}
  done : NameSet := {}

private abbrev M := ReaderT Environment <| StateT State <| ExceptT String Id

private def line (s : String) : M Unit := modify fun st => { st with lines := st.lines.push s }

private def hexDigit (n : UInt8) : Char :=
  Char.ofNat (if n < 10 then 48 + n.toNat else 87 + n.toNat)

/-- Text travels as hex, so no name or string can look like another field. -/
private def hex (s : String) : String :=
  if s.isEmpty then "-" else
    s.toUTF8.foldl (fun out b => (out.push (hexDigit (b >>> 4))).push (hexDigit (b &&& 15))) ""

private partial def name (n : Name) : M Nat := do
  if let some i := (← get).names[n]? then return i
  match n with
  | .anonymous => return 0
  | .str p s => let p ← name p; line s!"NS {p} {hex s}"
  | .num p k => let p ← name p; line s!"NI {p} {k}"
  modifyGet fun st => (st.names.size, { st with names := st.names.insert n st.names.size })

private partial def level (l : Level) : M Nat := do
  if let some i := (← get).levels[l]? then return i
  match l with
  | .zero => return 0
  | .succ a => let a ← level a; line s!"US {a}"
  | .max a b => let a ← level a; let b ← level b; line s!"UM {a} {b}"
  | .imax a b => let a ← level a; let b ← level b; line s!"UI {a} {b}"
  | .param n => let n ← name n; line s!"UP {n}"
  | .mvar _ => throw "a universe metavariable remains"
  modifyGet fun st => (st.levels.size, { st with levels := st.levels.insert l st.levels.size })

private def binder : BinderInfo → String
  | .default => "D" | .implicit => "I" | .strictImplicit => "S" | .instImplicit => "C"

private def spaced (xs : List Nat) : String := xs.foldl (fun out x => s!"{out} {x}") ""

private partial def expr (e : Expr) : M Nat := do
  if let .mdata _ inner := e then return ← expr inner
  if let some i := (← get).exprs[e]? then return i
  match e with
  | .bvar i => line s!"EV {i}"
  | .sort l => let l ← level l; line s!"ES {l}"
  | .const n ls => let n ← name n; let ls ← ls.mapM level; line s!"EC {n}{spaced ls}"
  | .app f a => let f ← expr f; let a ← expr a; line s!"EA {f} {a}"
  | .lam n t b i => let n ← name n; let t ← expr t; let b ← expr b; line s!"EL {binder i} {n} {t} {b}"
  | .forallE n t b i => let n ← name n; let t ← expr t; let b ← expr b; line s!"EP {binder i} {n} {t} {b}"
  | .letE n t v b _ =>
    let n ← name n; let t ← expr t; let v ← expr v; let b ← expr b; line s!"EZ {n} {t} {v} {b}"
  | .proj s i b => let s ← name s; let b ← expr b; line s!"EJ {s} {i} {b}"
  | .lit (.natVal n) => line s!"EN {n}"
  | .lit (.strVal s) => line s!"ET {hex s}"
  | .fvar _ => throw "a free variable remains"
  | .mvar _ => throw "a metavariable remains"
  | .mdata .. => throw "unreachable"
  -- Entries are numbered by the lines written for them. Two terms that differ only
  -- in annotations share an entry once the annotations are gone.
  modifyGet fun st => (st.exprs.size, { st with exprs := st.exprs.insert e st.exprs.size })

/-- Write `n` after everything it uses that is not already in an import. -/
private partial def declaration (n : Name) (statementOnly := false) : M Unit := do
  if (← get).done.contains n then return
  modify fun st => { st with done := st.done.insert n }
  let env ← read
  if (env.getModuleIdxFor? n).isSome then return
  let some info := env.checked.get.find? n | throw s!"unknown declaration {n}"
  for used in info.type.getUsedConstants do declaration used
  unless statementOnly do
    if let some value := info.value? (allowOpaque := true) then
      for used in value.getUsedConstants do declaration used
  let write (kind extra : String) (value : Option Expr) : M Unit := do
    let id ← name n
    let params ← info.levelParams.mapM name
    let type ← expr info.type
    let value ← value.mapM expr
    line s!"{kind} {id} {type}{(value.map (s!" {·}")).getD ""}{extra} {params.length}{spaced params}"
  match info with
  | .thmInfo v => write "DT" "" (some v.value)
  | .defnInfo v =>
    unless v.safety matches .safe do throw s!"{n} is not a safe definition"
    let hints := match v.hints with
      | .opaque => " O 0" | .abbrev => " A 0" | .regular h => s!" R {h}"
    write "DD" hints (some v.value)
  | .axiomInfo _ => if statementOnly then write "DS" "" none else throw s!"{n} is an axiom"
  | _ => throw s!"{n} is not a definition or theorem"

private def writeExport (n : Name) (statementOnly : Bool) : CommandElabM Unit := do
  let some file ← IO.getEnv "FVA_EXPORT_FILE" | throwError "FVA_EXPORT_REJECTED: no destination"
  match (declaration n statementOnly).run (← getEnv) |>.run {} with
  | .error message => throwError "FVA_EXPORT_REJECTED: {message}"
  | .ok ((), st) => IO.FS.writeFile file ("\n".intercalate (st.lines.push "END").toList ++ "\n")

/-- Export a finished theorem with its proof. -/
elab "#fva_export " n:ident : command => writeExport n.getId false

/-- Export only the proposition of a reference declaration made from the approved statement. -/
elab "#fva_export_statement " n:ident : command => writeExport n.getId true

/--
Say so when the hypotheses of a statement contradict each other, because then the
theorem holds whatever its conclusion is. Only the process that never sees the proof
runs this. It is a bounded attempt: silence does not show that the hypotheses can hold.
-/
elab "#fva_vacuity " n:ident : command => liftTermElabM do
  let type := (← getConstInfo n.getId).type
  Meta.forallTelescope type fun xs conclusion => do
    if conclusion.isConstOf ``False then return
    let hypotheses ← xs.filterM (fun x => do Meta.isProp (← Meta.inferType x))
    if hypotheses.isEmpty then return
    let start ← IO.getNumHeartbeats
    let messages ← Core.getMessageLog
    let closed ← tryCatchRuntimeEx
      (withTheReader Core.Context (fun c => { c with maxHeartbeats := 20000000, initHeartbeats := start }) do
        let goal ← Meta.mkFreshExprMVar (mkConst ``False)
        let tactic ← `(tactic| first | contradiction | omega | simp_all)
        discard <| Tactic.run goal.mvarId! (Tactic.withoutRecover (Tactic.evalTactic tactic))
        -- An aborted tactic also leaves no goals, so only a complete proof of `False` counts.
        let proof ← instantiateMVars goal
        if proof.hasExprMVar || proof.hasSorry then return false
        Meta.check proof
        Meta.isDefEq (← Meta.inferType proof) (mkConst ``False))
      (fun _ => return false)
    -- A failed attempt is not a message about the statement.
    Core.setMessageLog messages
    if closed then logInfo "FVA_VACUOUS"

end FormalVerify.Export
