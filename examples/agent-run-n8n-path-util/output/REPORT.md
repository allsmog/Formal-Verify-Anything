# Formal verification: `path-util.ts` path containment (POSIX)

Target: `packages/@n8n/backend-common/src/utils/path-util.ts` (repo commit `1a23268`)
Tool: Formal Verify Anything (Lean 4.24.0 + Mathlib). Model: `FormalVerify.Models.PathUtil`,
sha256 `ae01927b371220be5b1f97598e6f2a2a2021aadbcaadb7e26efcee4b88b0eea5` (a copy sits in each
`*/models/PathUtil.lean`).

## Summary

- **The security guarantee holds.** If `isContainedWithin` returns `true`, the resolved child equals
  the resolved parent or lies below it, compared segment by segment. A shared string prefix is never
  enough (`/a/b` does not contain `/a/b_but_not_really`). The proof covers every input string and
  every working directory. `safeJoinPath` and `pathSegmentsBetween` inherit this guarantee.
- **Hardening item (fails closed, not a traversal):** when the parent resolves to the filesystem
  root (`/`, `//`, `/..`, …), `isContainedWithin` returns `false` for every child except `/` itself.
  The cause is that `parentPath + path.sep` becomes `"//"`. So `safeJoinPath('/', 'etc')` throws and
  `pathSegmentsBetween('/', '/a/b')` returns `null`. Proved in the model and confirmed on the real
  code. A one-line fix is proved correct in both directions.
- Apart from the root parent, the check is also complete: it never rejects a path that is contained.

## Guarantees and results

`Contained cwd parent child` means `resolveSegs cwd parent <+: resolveSegs cwd child`: the
resolved parent's segment list is a list prefix of the resolved child's segment list.

| Theorem | Claim in plain words | Status |
| --- | --- | --- |
| `isContainedWithin_sound` | For all `cwd`, `parent`, `child`: `isContainedWithin = true` ⇒ `Contained`. It never accepts a sibling such as `/a/bc` under `/a/b`, a `..` escape, or a path that only shares a string prefix. | **VERIFIED** |
| `isContainedWithin_complete_nonroot` | If the parent does not resolve to `/`, then `Contained` ⇒ `isContainedWithin = true`. Together with the theorem above, this is an exact characterisation for non-root parents. | **VERIFIED** |
| `root_parent_false_negative` | Concrete cases: `Contained('/', '/etc')` holds but `isContainedWithin('/', '/etc') = false`; the same for parent `//`. `safeJoinPath(joinRaw, '/', ['etc']) = none` (throws). `pathSegmentsBetween('/', '/a/b') = none`. The fixed version returns `true`. | **VERIFIED** |
| `isContainedWithinFixed_iff` | The proposed fix satisfies `isContainedWithinFixed = true ⇔ Contained` for **all** inputs, root included. It neither over-accepts nor under-accepts. | **VERIFIED** |
| `resolve_canonical` | Every segment that `path.resolve` produces is non-empty, contains no `/`, and is not `.` or `..`. | **VERIFIED** |
| `safeJoinPath_sound` | For **any** `join` function: if `safeJoinPath` returns `r` (does not throw), then `r = join(parent, paths)` and `Contained(parent, r)`. Safety therefore does not depend on how `path.join` is modelled. | **VERIFIED** |
| `safeJoinPath_progress` | No vacuous check: with Node's join (modelled as `joinRaw`), if `parent` is non-empty, does not resolve to `/`, and no argument has a `..` piece, then `safeJoinPath` returns the join and does not throw. | **VERIFIED** |
| `pathSegmentsBetween_correct` | (a) If it returns `segs`, then `resolve(ancestor) ++ segs = resolve(descendant)` and every returned segment is canonical (no `.`, `..`, `/` or empty), so walking them cannot leave the ancestor. (b) For a non-root ancestor, `Contained` ⇒ it returns exactly the descendant's remaining segments. | **VERIFIED** |
| `conformance_jest_cases` | The model reproduces concrete behaviour from `path-util.test.ts` and from Node: `resolve('/a/./b/../../..//c/') = '/c'`, `/p/../p/s` is under `/p`, a trailing `/` on the parent is accepted, `/p_x` is not under `/p`, `safeJoinPath('p', '../o')` and `('/f/b', '..')` throw, `('/f', '/b')` stays inside, `pathSegmentsBetween('/a', '/a/b/../b/c/') = [b, c]`, `('/a/b', '/a/bx') = null`, equal paths give `[]`. | **VERIFIED** |

Each receipt (`<theorem>/receipt.json`) records two fresh compilations and a kernel axiom audit.
The proofs use only the standard axioms `propext`, `Classical.choice` and `Quot.sound`; none uses
`sorry` or a new axiom. Every theorem is stated as written, and no theorem was weakened to make it
pass.

## The model and its source lines

| Lean definition | Models |
| --- | --- |
| `RawPath := List Char` | A JS string compared character by character (`===`, `startsWith`). |
| `splitSlash` | `str.split('/')`: the splitting inside Node's `normalizeString`, and `relative.split(path.sep)` at line 60. |
| `normStep`, `normalizeSegs` | Node's `normalizeString(path, allowAboveRoot = false, '/')`, the normaliser used by `path.posix.resolve`. Empty and `.` segments are dropped, `..` pops a segment (and is dropped at the root), anything else is pushed. |
| `isAbsolute`, `resolveSegs`, `render`, `resolve` | `path.resolve(p)` at lines 10–11. A relative `p` is resolved as `cwd + '/' + p`. The result is `/` or `/a/b`, with no trailing slash. |
| `isContainedWithin` | Lines 9–18, exactly: equality first (line 13), then `childPath.startsWith(parentPath + path.sep)` (line 17). |
| `isContainedWithinFixed` | Proposed replacement for line 17 (below). |
| `joinSlash`, `joinRaw` | `path.join(parent, ...paths)` before its final `normalize`: empty arguments are skipped, the rest are joined with `/`, and the result is `.` if nothing is left. |
| `safeJoinPath` | Lines 27–37. It is parametric in `join`. `none` stands for the thrown `UnexpectedError`. |
| `commonPrefixLen`, `relative` | `path.relative(from, to)` at segment level: drop the common prefix, add one `..` per remaining `from` segment, then the remaining `to` segments. |
| `pathSegmentsBetween` | Lines 55–61. `none` stands for `null`. |
| `GoodSeg` | A canonical segment: non-empty, no `/`, not `.` or `..`. |

## Hardening item: root parent rejects everything

- **Inputs:** `isContainedWithin('/', '/etc')`, `safeJoinPath('/', 'etc')`,
  `pathSegmentsBetween('/', '/a/b')`. The same happens for any parent that resolves to `/`, such as
  `//` or `/..`.
- **What the model predicts** (`root_parent_false_negative`, VERIFIED): `false`, throw and `null`,
  although `Contained` holds.
- **What the real code did:** `node formal-verification/path-util/confirm-real-code.cjs` runs the
  function bodies copied from `path-util.ts` with Node 22's `path.posix`. It prints
  `isContainedWithin("/", "/etc") -> false`, `safeJoinPath("/", "etc") -> THROWS: Path traversal
  detected` and `pathSegmentsBetween("/", "/a/b") -> null`. This matches the model.
- **Impact:** this fails closed and is not a traversal. If an operator sets an allowed-paths root of
  `/`, every file access is refused instead of allowed. That is a misleading "Path traversal
  detected" error and an availability issue, not an escape.
- **Fix** (proved by `isContainedWithinFixed_iff`):

  ```ts
  if (parentPath === childPath) return true;
  const prefix = parentPath === path.parse(parentPath).root ? parentPath : parentPath + path.sep;
  return childPath.startsWith(prefix);
  ```

  Suggested regression test: `expect(isContainedWithin('/', '/etc')).toBe(true)`.

## Checks against the real code

`confirm-real-code.cjs` also fuzzes the **real** functions on 200,000 random POSIX path pairs. The
pieces include `.`, `..`, `...`, empty pieces, trailing slashes and relative paths, and each result
is compared with the segment-prefix spec computed from `path.resolve`. Results:

- 0 unsound accepts.
- 0 false negatives for non-root parents.
- 38,552 false negatives, all with a parent that resolves to `/`.
- 0 mismatches for the fixed version.
- 0 cases where `pathSegmentsBetween` returned bad segments.
- 0 cases where `path.resolve(path.join(a, q)) !== path.resolve(rawJoin(a, q))`, which supports the
  join assumption below.

This is testing, not proof. It supports the claim that the model matches Node.

## Limits and assumptions

- **POSIX only.** Windows is not modelled: drive letters, `\` separators, UNC paths, `path.win32`
  case rules, and the `C:\` root (`path.parse().root`, which the fix relies on).
- **Symlinks are out of scope.** The model is purely lexical. A path that is contained lexically can
  still reach outside through a symlinked component. `containsSymlinkedComponent` and
  `pathComponents` were not verified, and callers must resolve symlinks (`realpath`) or use that
  check separately.
- **Filesystem case rules are out of scope:** case-insensitive filesystems (macOS APFS default,
  Windows), Unicode normalisation (NFC/NFD), and bind mounts. A lexical "not contained" result can
  name the same file on such filesystems.
- **TOCTOU is out of scope:** the filesystem can change between the check and the use.
- **`cwd` is assumed absolute and stable.** `process.cwd()` is modelled as a fixed absolute string.
  `safeJoinPath` can return a relative candidate (for example `path/foo`), which is contained only
  relative to the `cwd` at check time. If the process later changes directory, the guarantee does
  not carry over.
- **`path.join` normalisation is assumed.** `joinRaw` omits Node's final `normalize`. The progress
  theorem assumes `resolve(normalize(x)) = resolve(x)`, which the fuzz supports. The model's
  candidate string is the pre-normalisation form (`p/./f/../x`, where Node returns `p/x`). Both
  resolve to the same path. `safeJoinPath_sound` holds for every join function, so this assumption
  does not affect safety.
- **`path.relative` is abstracted** at segment level instead of being modelled with Node's character
  loop. It is checked on the concrete cases above and by the fuzz.
- **Characters:** JS strings are UTF-16 code units and the model uses Lean `Char` (Unicode scalars).
  Only equality and `/` matter, so this does not change any result. NUL bytes are not treated
  specially (Node's fs layer rejects them).
- **Single-threaded execution:** each function is synchronous and runs atomically on the Node.js
  event loop.

## Trust statement

Lean's kernel checked these proofs about the model `FormalVerify.Models.PathUtil`. A person must
still review that the model matches `path-util.ts` and Node's `path.posix`, using the table above
and the conformance and fuzz evidence. The model has not yet been marked reviewed in FVA.
