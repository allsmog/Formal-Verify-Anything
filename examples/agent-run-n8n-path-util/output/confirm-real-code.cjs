// Runs the exact logic of packages/@n8n/backend-common/src/utils/path-util.ts
// (copied verbatim, minus the UnexpectedError import) on the cases the Lean
// model predicts, using Node's real path.posix. Run: node confirm-real-code.cjs
'use strict';
const path = require('node:path').posix;

function isContainedWithin(parentPath, childPath) {
	parentPath = path.resolve(parentPath);
	childPath = path.resolve(childPath);
	if (parentPath === childPath) return true;
	return childPath.startsWith(parentPath + path.sep);
}
function safeJoinPath(parentPath, ...paths) {
	const candidate = path.join(parentPath, ...paths);
	if (!isContainedWithin(parentPath, candidate)) throw new Error('Path traversal detected');
	return candidate;
}
function pathSegmentsBetween(ancestor, descendant) {
	if (!isContainedWithin(ancestor, descendant)) return null;
	return path.relative(ancestor, descendant).split(path.sep).filter(Boolean);
}
const tryJoin = (...a) => { try { return safeJoinPath(...a); } catch (e) { return 'THROWS: ' + e.message; } };

const cases = [
	['isContainedWithin("/", "/etc")', isContainedWithin('/', '/etc')],
	['isContainedWithin("/", "/")', isContainedWithin('/', '/')],
	['isContainedWithin("//", "/a/b")', isContainedWithin('//', '/a/b')],
	['isContainedWithin("/a/b", "/a/b_but_not_really")', isContainedWithin('/a/b', '/a/b_but_not_really')],
	['isContainedWithin("/a/b/", "/a/b/c")', isContainedWithin('/a/b/', '/a/b/c')],
	['safeJoinPath("/", "etc")', tryJoin('/', 'etc')],
	['safeJoinPath("/", "a", "b")', tryJoin('/', 'a', 'b')],
	['pathSegmentsBetween("/", "/a/b")', JSON.stringify(pathSegmentsBetween('/', '/a/b'))],
	['pathSegmentsBetween("/a", "/a/b/../b/c/")', JSON.stringify(pathSegmentsBetween('/a', '/a/b/../b/c/'))],
	['path.resolve("/a/./b/../../..//c/")', path.resolve('/a/./b/../../..//c/')],
];
for (const [name, value] of cases) console.log(`${name} -> ${value}`);

// Conformance cases proved in conformance_jest_cases (cwd-independent ones).
console.log('--- conformance_jest_cases on real code ---');
console.log(tryJoin('p', '../o'), '|', tryJoin('p', './f/../x'), '|', tryJoin('/f', '/b'), '|', tryJoin('/f/b', '..'));
console.log(JSON.stringify(pathSegmentsBetween('/a/b', '/a/bx')), JSON.stringify(pathSegmentsBetween('/a/b', '/a/b')));

// Proposed fix (model: isContainedWithinFixed).
function isContainedWithinFixed(parentPath, childPath) {
	parentPath = path.resolve(parentPath);
	childPath = path.resolve(childPath);
	if (parentPath === childPath) return true;
	const prefix = parentPath === path.parse(parentPath).root ? parentPath : parentPath + path.sep;
	return childPath.startsWith(prefix);
}

// Differential fuzz of the REAL functions against the segment-prefix spec.
const segs = (p) => path.resolve(p).split('/').filter(Boolean);
const spec = (a, b) => { const x = segs(a), y = segs(b); return x.length <= y.length && x.every((s, i) => s === y[i]); };
const alphabet = ['a', 'b', 'ab', '.', '..', '', '...', 'a.b', ' ', '-'];
let seed = 12345; const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
const gen = () => { const k = rnd(5); const parts = Array.from({ length: k }, () => alphabet[rnd(alphabet.length)]); return (rnd(3) ? '/' : '') + parts.join('/') + (rnd(4) ? '' : '/'); };
let n = 0, unsound = 0, falseNegNonRoot = 0, falseNegRoot = 0, fixMismatch = 0, joinAssump = 0, psbBad = 0;
for (let i = 0; i < 200000; i++) {
	const a = gen(), b = gen(); n++;
	const got = isContainedWithin(a, b), want = spec(a, b);
	if (got && !want) unsound++;
	if (!got && want) (segs(a).length === 0 ? falseNegRoot++ : falseNegNonRoot++);
	if (isContainedWithinFixed(a, b) !== want) fixMismatch++;
	const q = gen();
	const raw = [a, q].filter((s) => s.length > 0).join('/') || '.';
	if (path.resolve(path.join(a, q)) !== path.resolve(raw)) joinAssump++;
	const r = pathSegmentsBetween(a, b);
	if (r !== null) { const x = segs(a), y = segs(b); if (JSON.stringify([...x, ...r]) !== JSON.stringify(y) || r.some((s) => s === '.' || s === '..' || s.includes('/'))) psbBad++; }
}
console.log('--- fuzz (200000 random POSIX path pairs) ---');
console.log({ n, unsound, falseNegNonRoot, falseNegRoot, fixMismatch, joinAssumptionViolations: joinAssump, pathSegmentsBetweenBad: psbBad });
