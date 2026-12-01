import FormalVerify.Security.Sql

/-!
Extracted query-building model for the example Node.js + SQLite store module.
Contains both the vulnerable version (`appVuln`) and fixed version (`appFixed`).
Definitions only; imports no completed proofs.
-/

namespace FormalVerify.Examples.Sqli

open FormalVerify.Security.Sql

/-- Modeled query endpoints in `store.mjs`. -/
inductive Endpoint where
  | searchUsers
  | getOrderById
  | listProducts
  deriving DecidableEq, Repr

/-- Allowlisted sort columns for `listProducts`. -/
inductive SortChoice where
  | byName
  | byPrice
  deriving DecidableEq, Repr

/-- Abstract request fields passed into store methods. -/
structure Request where
  username : Payload
  orderId : Payload
  category : Payload
  sortBy : SortChoice
  deriving DecidableEq, Repr

def tagSelectUsersWhere : Nat := 1
def tagCloseQuote : Nat := 2
def tagSelectOrderById : Nat := 3
def tagSelectProductsWhere : Nat := 4
def tagOrderByName : Nat := 5
def tagOrderByPrice : Nat := 6

/-- Vulnerable `buildUserQuery(name)` + `searchUsers(name)`: splices `username` directly into SQL. -/
def buildUserQueryVuln (username : Payload) : QueryCall :=
  { parts := [.literal tagSelectUsersWhere, .interpolated username, .literal tagCloseQuote]
  , params := [] }

/-- Fixed `searchUsers(name)`: passes `username` as a bound parameter to `?`. -/
def buildUserQueryFixed (username : Payload) : QueryCall :=
  { parts := [.literal tagSelectUsersWhere, .placeholder]
  , params := [username] }

/-- `getOrderById(orderId)`: parameterized in both vulnerable and fixed versions. -/
def getOrderByIdQuery (orderId : Payload) : QueryCall :=
  { parts := [.literal tagSelectOrderById, .placeholder]
  , params := [orderId] }

/-- Maps allowlisted `SortChoice` to a static `ORDER BY` SQL fragment tag. -/
def sortOrderTag : SortChoice → Nat
  | .byPrice => tagOrderByPrice
  | .byName => tagOrderByName

/-- `listProducts(category, sortBy)`: binds `category` and selects `ORDER BY` from a static allowlist. -/
def listProductsQuery (category : Payload) (sortBy : SortChoice) : QueryCall :=
  { parts := [.literal tagSelectProductsWhere, .placeholder, .literal (sortOrderTag sortBy)]
  , params := [category] }

/-- Vulnerable store query dispatch. -/
def appVuln : Endpoint → Request → QueryCall
  | .searchUsers, req => buildUserQueryVuln req.username
  | .getOrderById, req => getOrderByIdQuery req.orderId
  | .listProducts, req => listProductsQuery req.category req.sortBy

/-- Fixed store query dispatch. -/
def appFixed : Endpoint → Request → QueryCall
  | .searchUsers, req => buildUserQueryFixed req.username
  | .getOrderById, req => getOrderByIdQuery req.orderId
  | .listProducts, req => listProductsQuery req.category req.sortBy

end FormalVerify.Examples.Sqli
