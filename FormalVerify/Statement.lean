import Lean

/-!
Look at an approved statement without its proof, and say what a reader could miss.

`#fva_statement` answers three questions and prints one line of JSON:

- `contradiction`: do the hypotheses contradict each other once the model's
  definitions are unfolded? Then the theorem holds whatever its conclusion is.
- `independent`: does the statement still hold when every model function and
  relation in it is replaced by an unknown one? Then it says nothing about the model.
- `definitions`: the model definitions that the statement reaches, for a tactic
  that has to unfold them.

This module is advice. It runs in a process of its own after the verdict, it never
sees a proof, and nothing here can accept or refuse one. A `true` is a proof that
Lean checked. A `false` means only that a bounded attempt failed.
-/

open Lean Elab Command Meta

namespace FormalVerify.Statement

private def pinnedRoots : List Name := [`Init, `Std, `Lean, `Lake, `Mathlib, `Batteries, `Aesop, `Qq, `ProofWidgets,
  `ImportGraph, `LeanSearchClient, `Plausible, `Cli]

private def isModel (env : Environment) (n : Name) : Bool :=
  match env.getModuleIdxFor? n with
  | some i => match env.header.moduleNames[i.toNat]? with
    | some m => !pinnedRoots.contains m.getRoot && !(`FormalVerify.Bridge).isPrefixOf m &&
        m != `FormalVerify.Export && m != `FormalVerify.Statement
    | none => false
  | none => false

/-- Model definitions that compute or state something, not record fields, instances or types. -/
private def isFunction (n : Name) : MetaM Bool := do
  let env ← getEnv
  let some (.defnInfo v) := env.find? n | return false
  if n.isInternalDetail || env.isProjectionFn n || isMatcherCore env n || (← isInstance n) then return false
  forallTelescopeReducing v.type fun _ r => return !r.isSort || r.isProp

private def isRelation (n : Name) : MetaM Bool := do
  let some (.inductInfo v) := (← getEnv).find? n | return false
  forallTelescopeReducing v.type fun _ r => return r.isProp

private def modelConstants (e : Expr) : MetaM (Array Name) := do
  let env ← getEnv
  return e.getUsedConstants.filter (isModel env)

/-- One bounded, silent attempt. True only for a complete proof of exactly `goal`. -/
private def proves (goal : Expr) (tactic : TSyntax `tactic) : TermElabM Bool := do
  let start ← IO.getNumHeartbeats
  let messages ← Core.getMessageLog
  let state ← saveState
  let closed ← tryCatchRuntimeEx
    (withTheReader Core.Context (fun c => { c with maxHeartbeats := 20000000, initHeartbeats := start }) do
      let hole ← mkFreshExprMVar goal
      discard <| Tactic.run hole.mvarId! (Tactic.withoutRecover (Tactic.evalTactic tactic))
      let proof ← instantiateMVars hole
      -- An aborted tactic also leaves no goals, so look at the proof itself.
      if proof.hasExprMVar || proof.hasSorry then return false
      Meta.check proof
      isDefEq (← inferType proof) goal)
    (fun _ => return false)
  state.restore
  Core.setMessageLog messages
  return closed

/-- The functions that `e` uses, and those that they use, nearest first. -/
private def reachedFunctions (e : Expr) (limit : Nat := 40) : TermElabM (Array Name) := do
  let env ← getEnv
  let mut seen : NameSet := {}
  let mut found := #[]
  let mut frontier := #[e]
  while !frontier.isEmpty && found.size < limit do
    let mut next := #[]
    for expression in frontier do
      for n in ← modelConstants expression do
        if seen.contains n then continue
        seen := seen.insert n
        if let some value := (env.find? n).bind (·.value?) then next := next.push value
        if (← isFunction n) && found.size < limit then found := found.push n
    frontier := next
  -- One name that `grind` refuses would spoil the whole list.
  found.filterM fun n => do proves (mkConst ``True) (← `(tactic| grind [$(mkCIdent n):ident]))

private def contradicts (type : Expr) (functions : Array Name) : TermElabM Bool :=
  forallTelescope type fun xs conclusion => do
    if conclusion.isConstOf ``False then return false
    if (← xs.filterM fun x => do isProp (← inferType x)).isEmpty then return false
    let names := functions.map mkCIdent
    proves (mkConst ``False) (← `(tactic| first
      | contradiction | omega | (simp_all; done) | (simp_all [$[$names:ident],*]; done) | grind [$[$names:ident],*]))

/-- Replace each model function and relation in the statement by a variable, and try to prove the result. -/
private def holdsForAnyModel (type : Expr) : TermElabM (Bool × Array Name) := do
  let env ← getEnv
  let mut targets := #[]
  for n in ← modelConstants type do
    if (← isFunction n) || (← isRelation n) then
      if let some info := env.find? n then
        if info.levelParams.isEmpty then targets := targets.push (n, info.type)
  if targets.isEmpty then return (false, #[])
  let names := targets.map (·.1)
  let locals := targets.map fun (n, t) => (Name.mkSimple s!"any_{n.getString!}", fun (_ : Array Expr) => (pure t : TermElabM Expr))
  withLocalDeclsD locals fun xs => do
    let body := type.replace fun e => match e with
      | .const n _ => (names.idxOf? n).map (xs[·]!)
      | _ => none
    let goal ← mkForallFVars xs body
    -- A type that needs the real definition does not survive the replacement.
    try Meta.check goal catch _ => return (false, names)
    let closed ← proves goal (← `(tactic| (intros; first
      | rfl | assumption | contradiction | omega | (simp_all; done) | grind)))
    return (closed, names)

elab "#fva_statement " n:ident : command => liftTermElabM do
  let type := (← getConstInfo n.getId).type
  let functions ← reachedFunctions type
  let contradiction ← contradicts type functions
  let (independent, replaced) ← holdsForAnyModel type
  let names (xs : Array Name) := toJson (xs.map (·.toString))
  logInfo s!"FVA_STATEMENT:{(Json.mkObj [("version", 1), ("declaration", toJson n.getId.toString),
    ("contradiction", toJson contradiction), ("independent", toJson independent),
    ("replaced", names replaced), ("definitions", names functions)]).compress}"

end FormalVerify.Statement
