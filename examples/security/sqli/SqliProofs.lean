import FormalVerify.Security.Sql
import FormalVerify.Examples.SqliModel
import FormalVerify.Bridge

open FormalVerify.Security.Sql FormalVerify.Examples.Sqli

theorem sqli_vuln_allows_injection :
    ∃ (ep : Endpoint) (req : Request), hasInjectedClause (appVuln ep req) := by
  refine ⟨.searchUsers, { username := .sqlBreakout, orderId := .benign, category := .benign, sortBy := .byName }, ?_⟩
  simp [hasInjectedClause, appVuln, buildUserQueryVuln, queryStructure, partToToken]

theorem sqli_vuln_breaks_structure_invariance :
    ∃ (ep : Endpoint) (r1 r2 : Request),
      queryStructure (appVuln ep r1) ≠ queryStructure (appVuln ep r2) := by
  refine ⟨.searchUsers,
    { username := .benign, orderId := .benign, category := .benign, sortBy := .byName },
    { username := .sqlBreakout, orderId := .benign, category := .benign, sortBy := .byName }, ?_⟩
  simp [appVuln, buildUserQueryVuln, queryStructure, partToToken]

theorem sqli_fixed_no_injection
    (ep : Endpoint) (req : Request) :
    ¬ hasInjectedClause (appFixed ep req) := by
  cases ep with
  | searchUsers =>
      simp [hasInjectedClause, appFixed, buildUserQueryFixed, queryStructure, partToToken]
  | getOrderById =>
      simp [hasInjectedClause, appFixed, getOrderByIdQuery, queryStructure, partToToken]
  | listProducts =>
      simp [hasInjectedClause, appFixed, listProductsQuery, queryStructure, partToToken]

theorem sqli_fixed_preserves_structure
    (ep : Endpoint) (r1 r2 : Request)
    (hsort : r1.sortBy = r2.sortBy) :
    queryStructure (appFixed ep r1) = queryStructure (appFixed ep r2) := by
  cases ep with
  | searchUsers =>
      simp [appFixed, buildUserQueryFixed, queryStructure]
  | getOrderById =>
      simp [appFixed, getOrderByIdQuery, queryStructure]
  | listProducts =>
      simp [appFixed, listProductsQuery, queryStructure, hsort]

#fva_audit sqli_vuln_allows_injection
#fva_audit sqli_vuln_breaks_structure_invariance
#fva_audit sqli_fixed_no_injection
#fva_audit sqli_fixed_preserves_structure
