import Mathlib

namespace FormalVerify.Models.PathUtil

/-- A POSIX path string, modelled as its list of characters (JS strings compared
code unit by code unit; `/` is `path.posix.sep`). -/
abbrev RawPath := List Char

/-- `str.split('/')` as used by Node's path internals and by
`relative.split(path.sep)` in path-util.ts:60. Always yields at least one piece. -/
def splitSlash : RawPath → List RawPath
  | [] => [[]]
  | c :: cs =>
    if c = '/' then [] :: splitSlash cs
    else
      match splitSlash cs with
      | [] => [[c]]
      | s :: rest => (c :: s) :: rest

/-- One step of Node's `normalizeString(path, allowAboveRoot = false, '/')`
(lib/path.js), the normaliser used by `path.posix.resolve`: empty and `.` segments
are dropped, `..` pops the last kept segment (and is dropped at the root),
anything else is pushed. -/
def normStep (acc : List RawPath) (seg : RawPath) : List RawPath :=
  if seg = [] then acc
  else if seg = ['.'] then acc
  else if seg = ['.', '.'] then acc.dropLast
  else acc ++ [seg]

/-- `normalizeString` over the `/`-separated pieces of an absolute path. -/
def normalizeSegs (segs : List RawPath) : List RawPath := segs.foldl normStep []

/-- `path.posix.isAbsolute`: first character is `/`. -/
def isAbsolute (p : RawPath) : Bool := p.head? == some '/'

/-- Segments of `path.posix.resolve(p)` with a single argument, where `cwd` is
`process.cwd()` (assumed absolute). Relative paths are resolved as `cwd + '/' + p`. -/
def resolveSegs (cwd p : RawPath) : List RawPath :=
  normalizeSegs (splitSlash (if isAbsolute p then p else cwd ++ '/' :: p))

/-- `/a/b` for segments `[a, b]`; the empty list renders as the empty string. -/
def renderSegs (segs : List RawPath) : RawPath := segs.flatMap (fun s => '/' :: s)

/-- The string `path.posix.resolve` returns: `/` for the root, else `/a/b`
(no trailing slash). -/
def render (segs : List RawPath) : RawPath := if segs = [] then ['/'] else renderSegs segs

/-- `path.resolve(p)` (path-util.ts:10-11). -/
def resolve (cwd p : RawPath) : RawPath := render (resolveSegs cwd p)

/-- `isContainedWithin` exactly as written (path-util.ts:9-18): resolve both,
equal strings are contained, otherwise `childPath.startsWith(parentPath + path.sep)`. -/
def isContainedWithin (cwd parent child : RawPath) : Bool :=
  let P := resolve cwd parent
  let C := resolve cwd child
  if P = C then true else (P ++ ['/']).isPrefixOf C

/-- Proposed fix for path-util.ts:17: do not append a separator when the resolved
parent is the filesystem root (`path.parse(parentPath).root === parentPath`):
`childPath.startsWith(parentPath === root ? parentPath : parentPath + path.sep)`. -/
def isContainedWithinFixed (cwd parent child : RawPath) : Bool :=
  let P := resolve cwd parent
  let C := resolve cwd child
  if P = C then true else (if P = ['/'] then P else P ++ ['/']).isPrefixOf C

/-- The intended guarantee: the resolved parent's segments are a prefix of the
resolved child's segments (component by component, never by string prefix). -/
def Contained (cwd parent child : RawPath) : Prop :=
  resolveSegs cwd parent <+: resolveSegs cwd child

/-- `segs.join('/')`. -/
def joinSlash : List RawPath → RawPath
  | [] => []
  | [s] => s
  | s :: t :: rest => s ++ '/' :: joinSlash (t :: rest)

/-- `path.posix.join(parent, ...paths)` before its final `normalize`: zero-length
arguments are skipped, the rest are joined with `/`, and `.` if nothing is left.
(Node then normalises this string; the model relies on `resolve(normalize(x)) =
resolve(x)`, which is listed as an assumption.) -/
def joinRaw (parent : RawPath) (paths : List RawPath) : RawPath :=
  let args := (parent :: paths).filter (fun a => !a.isEmpty)
  if args = [] then ['.'] else joinSlash args

/-- `safeJoinPath` (path-util.ts:27-37), parametric in the join function so the
safety claim can be proved for any `join`. `none` models the thrown
`UnexpectedError`, `some candidate` the returned path. -/
def safeJoinPath (join : RawPath → List RawPath → RawPath) (cwd parent : RawPath)
    (paths : List RawPath) : Option RawPath :=
  let candidate := join parent paths
  if isContainedWithin cwd parent candidate then some candidate else none

/-- Length of the longest common segment prefix. -/
def commonPrefixLen : List RawPath → List RawPath → Nat
  | a :: as, b :: bs => if a = b then commonPrefixLen as bs + 1 else 0
  | _, _ => 0

/-- `path.posix.relative(from, to)` abstracted at segment level: resolve both,
drop the common segment prefix, emit one `..` per remaining `from` segment and then
the remaining `to` segments, joined with `/`. -/
def relative (cwd fromP toP : RawPath) : RawPath :=
  let f := resolveSegs cwd fromP
  let t := resolveSegs cwd toP
  let k := commonPrefixLen f t
  joinSlash (List.replicate (f.length - k) ['.', '.'] ++ t.drop k)

/-- `pathSegmentsBetween` (path-util.ts:55-61): `none` models `null`. -/
def pathSegmentsBetween (cwd ancestor descendant : RawPath) : Option (List RawPath) :=
  if isContainedWithin cwd ancestor descendant then
    some ((splitSlash (relative cwd ancestor descendant)).filter (fun s => !s.isEmpty))
  else none

/-- A canonical path segment: non-empty, no `/`, not `.` or `..`. -/
def GoodSeg (s : RawPath) : Prop :=
  s ≠ [] ∧ '/' ∉ s ∧ s ≠ ['.'] ∧ s ≠ ['.', '.']

end FormalVerify.Models.PathUtil
