import Lean

/-!
The process that decides whether a proof is accepted.

It never elaborates a statement, a proof or a model, and it loads imports
without running their initializers. It reads two plain-text exports:

* the approved proposition, elaborated in a process that never saw the proof;
* the submitted theorem, from the process that ran the proof.

Every submitted declaration goes through the kernel again on top of the pinned
libraries. So does every declaration of a model: its compiled file is read as data,
because a build that ran the model's source could have written anything into it.
The verdict is about these replayed terms only. Nothing printed by the process that
ran the proof is considered.
-/

open Lean

namespace FormalVerify.Checker

private structure Parsed where
  names : Array Name := #[.anonymous]
  levels : Array Level := #[.zero]
  exprs : Array Expr := #[]
  decls : Array ConstantInfo := #[]
  /-- The proposition of a reference export. -/
  statement : Option ConstantVal := none
  ended : Bool := false

private def fail {α} (message : String) : Except String α := .error message

private def nat (s : String) : Except String Nat :=
  if s.isEmpty || !s.all (fun c => '0' ≤ c && c ≤ '9') then fail s!"malformed number {s}"
  else .ok s.toNat!

private def at' {α} (xs : Array α) (s : String) : Except String α := do
  let i ← nat s
  match xs[i]? with
  | some x => return x
  | none => fail s!"reference {i} is out of range"

private def digit (c : Char) : Except String UInt8 :=
  if '0' ≤ c && c ≤ '9' then .ok (c.toNat - 48).toUInt8
  else if 'a' ≤ c && c ≤ 'f' then .ok (c.toNat - 87).toUInt8
  else fail "malformed text"

private def unhex (s : String) : Except String String := do
  if s == "-" then return ""
  let rec go : List Char → ByteArray → Except String ByteArray
    | [], out => .ok out
    | a :: b :: rest, out => do go rest (out.push (((← digit a) <<< 4) ||| (← digit b)))
    | _, _ => fail "malformed text"
  let bytes ← go s.toList .empty
  match String.fromUTF8? bytes with
  | some text => return text
  | none => fail "malformed UTF-8"

private def binder : String → Except String BinderInfo
  | "D" => .ok .default | "I" => .ok .implicit | "S" => .ok .strictImplicit | "C" => .ok .instImplicit
  | _ => fail "malformed binder"

private def params (p : Parsed) (count : String) (rest : List String) : Except String (List Name) := do
  unless (← nat count) == rest.length do fail "malformed universe parameters"
  rest.mapM (at' p.names)

private def step (p : Parsed) (line : String) : Except String Parsed := do
  if p.ended then fail "text after the end"
  let pushName n := { p with names := p.names.push n }
  let pushLevel l := { p with levels := p.levels.push l }
  let pushExpr e := { p with exprs := p.exprs.push e }
  let name := at' p.names
  let level := at' p.levels
  let expr := at' p.exprs
  match line.splitOn " " with
  | ["NS", q, s] => return pushName (.str (← name q) (← unhex s))
  | ["NI", q, n] => return pushName (.num (← name q) (← nat n))
  | ["US", a] => return pushLevel (.succ (← level a))
  | ["UM", a, b] => return pushLevel (.max (← level a) (← level b))
  | ["UI", a, b] => return pushLevel (.imax (← level a) (← level b))
  | ["UP", n] => return pushLevel (.param (← name n))
  | ["EV", i] => return pushExpr (.bvar (← nat i))
  | ["ES", l] => return pushExpr (.sort (← level l))
  | "EC" :: n :: ls => return pushExpr (.const (← name n) (← ls.mapM level))
  | ["EA", f, a] => return pushExpr (.app (← expr f) (← expr a))
  | ["EL", i, n, t, b] => return pushExpr (.lam (← name n) (← expr t) (← expr b) (← binder i))
  | ["EP", i, n, t, b] => return pushExpr (.forallE (← name n) (← expr t) (← expr b) (← binder i))
  | ["EZ", n, t, v, b] => return pushExpr (.letE (← name n) (← expr t) (← expr v) (← expr b) false)
  | ["EJ", s, i, b] => return pushExpr (.proj (← name s) (← nat i) (← expr b))
  | ["EN", n] => return pushExpr (.lit (.natVal (← nat n)))
  | ["ET", s] => return pushExpr (.lit (.strVal (← unhex s)))
  | "DT" :: n :: t :: v :: count :: ps =>
    let info : TheoremVal :=
      { name := (← name n), type := (← expr t), value := (← expr v), levelParams := (← params p count ps) }
    return { p with decls := p.decls.push (.thmInfo { info with all := [info.name] }) }
  | "DD" :: n :: t :: v :: h :: height :: count :: ps =>
    let height ← nat height
    if height ≥ UInt32.size then fail "malformed reducibility"
    let hints ← match h with
      | "O" => pure .opaque | "A" => pure .abbrev | "R" => pure (.regular height.toUInt32)
      | _ => fail "malformed reducibility"
    let info : DefinitionVal :=
      { name := (← name n), type := (← expr t), value := (← expr v), hints, safety := .safe
        levelParams := (← params p count ps) }
    return { p with decls := p.decls.push (.defnInfo { info with all := [info.name] }) }
  | "DS" :: n :: t :: count :: ps =>
    if p.statement.isSome then fail "more than one statement"
    return { p with statement := some { name := (← name n), type := (← expr t), levelParams := (← params p count ps) } }
  | ["END"] => return { p with ended := true }
  | _ => fail "unknown record"

private def parse (text : String) : Except String Parsed := do
  match text.splitOn "\n" with
  | "FVA-EXPORT 1" :: rest =>
    let lines := if rest.getLast? == some "" then rest.dropLast else rest
    let p ← lines.foldlM step {}
    unless p.ended do fail "the export is incomplete"
    return p
  | _ => fail "unknown export format"

private def sameDeclaration (a b : ConstantInfo) : Bool :=
  a.name == b.name && a.levelParams == b.levelParams && a.type == b.type && a.value? (allowOpaque := true) == b.value? (allowOpaque := true) &&
    (a matches .thmInfo _) == (b matches .thmInfo _)

private def collect (decls : Array ConstantInfo) (env : Environment) :
    Except String (Std.HashMap Name ConstantInfo) :=
  decls.foldlM (init := {}) fun out info => do
    if env.contains info.name then fail s!"{info.name} already exists in an import"
    if out.contains info.name then fail s!"{info.name} is declared twice"
    return out.insert info.name info

private def allowedAxioms : List Name := [`propext, `Classical.choice, `Quot.sound]

private structure Verdict where
  reason : Option String := none
  detail : String := ""
  axioms : Array Name := #[]
  declarations : Nat := 0
  /-- Every model declaration that the statement uses, directly or through another one. -/
  uses : Array Name := #[]
  /-- Model instances that give library notation in the statement a new meaning. -/
  overrides : Array Name := #[]

private def refuse (reason detail : String) : Verdict := { reason := some reason, detail }

/-- Libraries that the toolchain and the Lake manifest pin. Everything else is replayed. -/
private def pinnedRoots : List Name :=
  [`Init, `Std, `Lean, `Mathlib, `Batteries, `Aesop, `Qq, `Plausible, `ProofWidgets, `ImportGraph, `LeanSearchClient, `Cli]

private def isPinned (module : Name) : Bool :=
  pinnedRoots.contains module.getRoot || module == `FormalVerify.Bridge || module == `FormalVerify.Export

/-- Extensions that change how Lean reads or runs a file. A model holds definitions only. -/
private def changesLanguage (extension : Name) : Bool :=
  [`Lean.Parser.parserExtension, `Lean.Elab.macroAttribute, `Lean.Elab.Term.termElabAttribute,
   `Lean.Elab.Tactic.tacticElabAttribute, `Lean.Elab.Command.commandElabAttribute, `Lean.regularInitAttr,
   `Lean.Meta.Simp.simprocDeclExt, `Lean.Meta.Simp.simprocExtension, `Lean.Compiler.implementedByAttr, `Lean.externAttr].contains extension

abbrev Constants := Std.HashMap Name ConstantInfo

/-- Read the declarations of every module that is not pinned, and list the pinned modules they import. -/
private def readModels (imports : List Name) : IO (Except String (Constants × Array Import)) := do
  let mut queue := imports
  let mut seen : NameSet := {}
  let mut base : Array Import := #[]
  let mut constants : Constants := {}
  repeat
    let module :: rest := queue | break
    queue := rest
    if seen.contains module then continue
    seen := seen.insert module
    if isPinned module then base := base.push { module }; continue
    let (data, _) ← readModuleData (← findOLean module)
    for (extension, entries) in data.entries do
      if changesLanguage extension && !entries.isEmpty then
        return .error s!"{module} changes the Lean language ({extension})"
    for i in data.imports do queue := i.module :: queue
    for (name, info) in data.constNames.zip data.constants do
      if constants.contains name then return .error s!"{name} is declared by two models"
      constants := constants.insert name info
  return .ok (constants, base)

/-- Send every model declaration through the kernel. The recursors are compared with the ones the kernel makes. -/
private def replayModels (pinned : Environment) (constants : Constants) : IO (Except String Environment) := do
  try
    let env ← pinned.replay (constants.filter fun _ info => !(info matches .recInfo _))
    for (name, info) in constants.toList do
      if let .recInfo claimed := info then
        let some (.recInfo made) := env.checked.get.find? name | return .error s!"{name} is not a recursor"
        unless claimed == made do return .error s!"the recursor {name} is not the one the kernel makes"
    return .ok env
  catch e => return .error (toString e)

/-- The model declarations that these terms reach. -/
private partial def reach (models : Constants) (start : Array Expr) : NameSet := Id.run do
  let mut queue := start.toList
  let mut found : NameSet := {}
  repeat
    let term :: rest := queue | break
    queue := rest
    for name in term.getUsedConstants do
      if found.contains name then continue
      let some info := models[name]? | continue
      found := found.insert name
      queue := info.type :: queue
      if let some value := info.value? (allowOpaque := true) then queue := value :: queue
      if let .inductInfo i := info then for ctor in i.ctors do queue := .const ctor [] :: queue
  return found

/--
Instance arguments that come from a model although their class and its arguments come
from the pinned libraries, such as a new `LE Nat`. A reader sees `x ≤ 3` and cannot
tell that it means something else.
-/
private partial def overridden (env : Environment) (models : Constants) (term : Expr) : NameSet :=
  (go term).run {} |>.2
where
  usesModel (e : Expr) : Bool := e.getUsedConstants.any models.contains
  go (e : Expr) : StateM NameSet Unit := do
    match e with
    | .app .. =>
      let args := e.getAppArgs
      if let .const f _ := e.getAppFn then
        let mut type : Option Expr := (env.checked.get.find? f).map (·.type)
        for arg in args do
          let some (Expr.forallE _ domain body info) := type | break
          if info == .instImplicit && !usesModel domain && usesModel arg then
            for name in arg.getUsedConstants do if models.contains name then modify (·.insert name)
          type := some (body.instantiate1 arg)
      else go e.getAppFn
      for arg in args do go arg
    | .lam _ t b _ | .forallE _ t b _ => go t; go b
    | .letE _ t v b _ => go t; go v; go b
    | .mdata _ b | .proj _ _ b => go b
    | _ => return

private def decide (env : Environment) (models : Constants) (thm : Name) (reference proof : String) : IO Verdict := do
  let reference ← match parse reference with
    | .ok p => pure p
    | .error e => return refuse "invalid_reference" e
  let some statement := reference.statement | return refuse "invalid_reference" "no statement"
  unless statement.name == thm do return refuse "invalid_reference" "the statement has another name"
  let proof ← match parse proof with
    | .ok p => pure p
    | .error e => return refuse "invalid_export" e
  if proof.statement.isSome then return refuse "invalid_export" "a proof cannot export an unproved statement"
  let known ← match collect reference.decls env with
    | .ok m => pure m
    | .error e => return refuse "invalid_reference" e
  let submitted ← match collect proof.decls env with
    | .ok m => pure m
    | .error e => return refuse "invalid_export" e
  -- A helper that the approved proposition needs must mean the same thing in the proof.
  for (name, info) in known.toList do
    match submitted[name]? with
    | some other => unless sameDeclaration info other do
        return refuse "statement_binding_mismatch" s!"{name} differs from the approved statement"
    | none => return refuse "statement_binding_mismatch" s!"{name} is missing from the proof"
  let some (.thmInfo target) := submitted[thm]? | return refuse "statement_binding_mismatch" "the theorem is missing"
  unless target.levelParams == statement.levelParams && target.type == statement.type do
    return refuse "statement_binding_mismatch" "the theorem proves a different proposition"
  let replayed ← try env.replay submitted catch e => return refuse "kernel_rejected" (toString e)
  -- Read the result back from the kernel's own environment, never from the export.
  let some (.thmInfo checked) := replayed.checked.get.find? thm | return refuse "kernel_rejected" "the theorem was not added"
  unless checked.levelParams == statement.levelParams && checked.type == statement.type do
    return refuse "statement_binding_mismatch" "the checked theorem proves a different proposition"
  let axioms := (((CollectAxioms.collect thm).run replayed).run {}).2.axioms.qsort Name.lt
  if let some bad := axioms.find? (!allowedAxioms.contains ·) then
    return { refuse "axiom_audit" s!"depends on {bad}" with axioms }
  -- What the statement talks about, so a reader and the filing gate can see it.
  let terms := #[statement.type] ++ reference.decls.flatMap fun info => #[info.type] ++ (info.value? (allowOpaque := true)).toArray
  let overrides := terms.foldl (init := ({} : NameSet)) fun out term => (overridden replayed models term).foldl (·.insert ·) out
  return { axioms, declarations := submitted.size, uses := (reach models terms).toArray.filter (!·.isInternal) |>.qsort Name.lt,
           overrides := overrides.toArray.qsort Name.lt }

private def run (nonce theoremName referenceFile proofFile : String) (imports : List String) : IO UInt32 := do
  initSearchPath (← findSysroot)
  let verdict ← match ← readModels (imports.map (·.toName)) with
    | .error e => pure (refuse "model_rejected" e)
    | .ok (models, base) =>
      match ← replayModels (← importModules (loadExts := false) base {}) models with
      | .error e => pure (refuse "model_rejected" e)
      | .ok env => decide env models theoremName.toName (← IO.FS.readFile referenceFile) (← IO.FS.readFile proofFile)
  IO.println <| (Json.mkObj [
    ("version", toJson (1 : Nat)), ("nonce", toJson nonce), ("theorem", toJson theoremName),
    ("accepted", toJson verdict.reason.isNone), ("reason", toJson verdict.reason),
    ("detail", toJson verdict.detail), ("axioms", toJson (verdict.axioms.map (·.toString))),
    ("declarations", toJson verdict.declarations), ("uses", toJson (verdict.uses.map (·.toString))),
    ("overrides", toJson (verdict.overrides.map (·.toString))), ("leanVersion", toJson Lean.versionString)]).compress
  return if verdict.reason.isNone then 0 else 1

def main : List String → IO UInt32
  | nonce :: thm :: reference :: proof :: imports => run nonce thm reference proof imports
  | _ => throw <| IO.userError "usage: Checker <nonce> <theorem> <reference> <proof> <import>..."

end FormalVerify.Checker

def main (args : List String) : IO UInt32 := FormalVerify.Checker.main args
