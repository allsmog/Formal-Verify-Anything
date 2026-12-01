import Init

/-!
Core definitions for modeling SQL query structure and parameter binding.
This module contains definitions only; it imports no proofs or axioms.
-/

namespace FormalVerify.Security.Sql

/-- Abstract untrusted input value. `sqlBreakout` represents an input that
    escapes a literal context and introduces new SQL clause structure. -/
inductive Payload where
  | benign
  | sqlBreakout
  deriving DecidableEq, Repr

/-- Structural tokens emitted when a query call is interpreted by the SQL layer. -/
inductive SqlToken where
  | staticClause (tag : Nat)
  | paramSlot
  | injectedClause
  deriving DecidableEq, Repr

/-- A piece of a query template or execution call. -/
inductive SqlPart where
  | literal (tag : Nat)
  | placeholder
  | interpolated (val : Payload)
  deriving DecidableEq, Repr

/-- A modeled database query invocation with its query parts and bound parameters. -/
structure QueryCall where
  parts : List SqlPart
  params : List Payload
  deriving DecidableEq, Repr

/-- Map a single query part to its structural SQL token.
    Bound `placeholder` values stay out-of-band in `params` and always emit `paramSlot`. -/
def partToToken : SqlPart → SqlToken
  | .literal t => .staticClause t
  | .placeholder => .paramSlot
  | .interpolated .benign => .paramSlot
  | .interpolated .sqlBreakout => .injectedClause

/-- Structural token sequence produced by a query call. -/
def queryStructure (call : QueryCall) : List SqlToken :=
  call.parts.map partToToken

/-- True when every dynamic value in the query call uses parameter binding. -/
def isParameterized (call : QueryCall) : Prop :=
  ∀ p ∈ call.parts, match p with
    | .interpolated _ => False
    | _ => True

/-- True when an untrusted input introduces an injected SQL clause into query structure. -/
def hasInjectedClause (call : QueryCall) : Prop :=
  SqlToken.injectedClause ∈ queryStructure call

end FormalVerify.Security.Sql
