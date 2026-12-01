import FormalVerify.Security.Sql
import FormalVerify.Examples.SqliModel
import FormalVerify.Bridge

open FormalVerify.Security.Sql
open FormalVerify.Examples.Sqli
set_option maxHeartbeats 200000

theorem sqli_vuln_allows_injection :
    ∃ (ep : Endpoint) (req : Request), hasInjectedClause (appVuln ep req) := by
  refine ⟨.searchUsers, { username := .sqlBreakout, orderId := .benign, category := .benign, sortBy := .byName }, ?_⟩
  simp [hasInjectedClause, appVuln, buildUserQueryVuln, queryStructure, partToToken]

#fva_audit sqli_vuln_allows_injection
