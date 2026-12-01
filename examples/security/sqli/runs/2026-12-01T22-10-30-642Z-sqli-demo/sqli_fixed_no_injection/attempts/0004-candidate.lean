import FormalVerify.Security.Sql
import FormalVerify.Examples.SqliModel
import FormalVerify.Bridge

open FormalVerify.Security.Sql
open FormalVerify.Examples.Sqli
set_option maxHeartbeats 200000

theorem sqli_fixed_no_injection
    (ep : Endpoint) (req : Request) :
    ¬ hasInjectedClause (appFixed ep req) := by
  cases ep
  ·
    simp [hasInjectedClause, appFixed, buildUserQueryFixed, queryStructure, partToToken]
    fva_done "n1"
  ·
    fva_probe "n2"
  ·
    fva_probe "n3"
