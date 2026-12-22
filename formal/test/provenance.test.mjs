import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runProcess } from '../src/compiler.mjs';
import {
  GuardError, sha256, validateModelDefinitionSource, validateProblem,
} from '../src/guard.mjs';
import { checkModelProvenance } from '../src/provenance.mjs';

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const projectRoot = fileURLToPath(new URL('../../', import.meta.url));

async function setupFixture(t, {
  sourceText = [
    "import { DatabaseSync } from 'node:sqlite';",
    'export function setup(db) {',
    "  db.exec('CREATE TABLE users (id INTEGER, name TEXT)');",
    '}',
    'export function findUser(db, name) {',
    "  return db.prepare('SELECT id FROM users WHERE name = ?').all(name);",
    '}',
  ].join('\n') + '\n',
  modelText = [
    'import FormalVerify.Security.Sql',
    'namespace DemoModel',
    'def findUserQuery (name : FormalVerify.Security.Sql.Payload) : FormalVerify.Security.Sql.QueryCall :=',
    '  { parts := [.literal 1, .placeholder], params := [name] }',
    'end DemoModel',
  ].join('\n') + '\n',
  sinks,
  exclusions,
  provenanceOverrides = {},
} = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fva-prov-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, 'src'), { recursive: true });
  await mkdir(path.join(dir, 'models'), { recursive: true });
  await writeFile(path.join(dir, 'src/app.mjs'), sourceText);
  await writeFile(path.join(dir, 'models/AppModel.lean'), modelText);

  const defaultSinks = [
    {
      id: 'findUser',
      file: 'src/app.mjs',
      line: 6,
      api: 'DatabaseSync.prepare.all',
      leanSymbol: 'findUserQuery',
      mode: 'parameterized',
      snippet: "db.prepare('SELECT id FROM users WHERE name = ?').all(name)",
    },
  ];
  const defaultExclusions = [
    {
      file: 'src/app.mjs',
      line: 3,
      snippet: "db.exec('CREATE TABLE users (id INTEGER, name TEXT)')",
      reason: 'Static DDL setup with no user input',
    },
  ];

  const doc = {
    schemaVersion: 1,
    bugClass: 'sqli',
    sourceRoot: 'src',
    modelFile: 'models/AppModel.lean',
    modelSha256: sha256(modelText),
    sourceFiles: [{ path: 'src/app.mjs', sha256: sha256(sourceText) }],
    sinks: sinks ?? defaultSinks,
    exclusions: exclusions ?? defaultExclusions,
    assumptions: ['SQLite engine binds ? placeholders out of band'],
    ...provenanceOverrides,
  };
  const provPath = path.join(dir, 'app.provenance.json');
  await writeFile(provPath, JSON.stringify(doc, null, 2) + '\n');
  return { dir, provPath, doc, sourceText, modelText };
}

test('valid provenance manifest passes all checks', async t => {
  const { dir, provPath } = await setupFixture(t);
  const report = await checkModelProvenance(provPath, { projectRoot: dir });
  assert.equal(report.ok, true);
  assert.equal(report.status, 'OK');
  assert.equal(report.checkedSourceFiles, 1);
  assert.equal(report.checkedSinks, 1);
  assert.equal(report.checkedExclusions, 1);
  assert.deepEqual(report.errors, []);
});

test('stale source hash and stale model hash fail provenance check', async t => {
  const { dir, provPath } = await setupFixture(t);
  await writeFile(path.join(dir, 'src/app.mjs'), '// modified\n');
  const staleSource = await checkModelProvenance(provPath, { projectRoot: dir });
  assert.equal(staleSource.ok, false);
  assert.match(staleSource.errors.join('\n'), /Source SHA-256 mismatch/);

  const { dir: dir2, provPath: prov2 } = await setupFixture(t);
  await writeFile(path.join(dir2, 'models/AppModel.lean'), 'import FormalVerify.Security.Sql\n-- edited\n');
  const staleModel = await checkModelProvenance(prov2, { projectRoot: dir2 });
  assert.equal(staleModel.ok, false);
  assert.match(staleModel.errors.join('\n'), /Model SHA-256 mismatch/);
});

test('wrong line number or snippet mismatch fails provenance check', async t => {
  const { dir, provPath } = await setupFixture(t, {
    sinks: [{
      id: 'findUser',
      file: 'src/app.mjs',
      line: 5,
      api: 'DatabaseSync.prepare.all',
      leanSymbol: 'findUserQuery',
      mode: 'parameterized',
      snippet: "db.prepare('SELECT id FROM users WHERE name = ?').all(name)",
    }],
  });
  const report = await checkModelProvenance(provPath, { projectRoot: dir });
  assert.equal(report.ok, false);
  assert.match(report.errors.join('\n'), /snippet mismatch/);
});

test('missing Lean symbol in model fails provenance check', async t => {
  const { dir, provPath } = await setupFixture(t, {
    sinks: [{
      id: 'findUser',
      file: 'src/app.mjs',
      line: 6,
      api: 'DatabaseSync.prepare.all',
      leanSymbol: 'nonExistentDef',
      mode: 'parameterized',
      snippet: "db.prepare('SELECT id FROM users WHERE name = ?').all(name)",
    }],
  });
  const report = await checkModelProvenance(provPath, { projectRoot: dir });
  assert.equal(report.ok, false);
  assert.match(report.errors.join('\n'), /missing Lean symbol "nonExistentDef"/);
});

test('forbidden theorem, axiom, or sorry in model file fails definition-only check', async t => {
  for (const forbidden of [
    'theorem sneaky : True := trivial',
    'axiom fake : False',
    'def bad : Nat := sorry',
  ]) {
    const modelText = `import FormalVerify.Security.Sql\ndef findUserQuery : Nat := 1\n${forbidden}\n`;
    assert.throws(() => validateModelDefinitionSource(modelText, 'bad.lean'), GuardError);
    const { dir, provPath } = await setupFixture(t, { modelText });
    const report = await checkModelProvenance(provPath, { projectRoot: dir });
    assert.equal(report.ok, false);
    assert.match(report.errors.join('\n'), /forbidden declaration or escape/);
  }
  // Comments mentioning theorem/sorry must not trigger false positives
  const safeCommentModel = [
    'import FormalVerify.Security.Sql',
    '-- No theorem or sorry here, definitions only.',
    '/- block comment mentioning axiom safely -/',
    'def findUserQuery : Nat := 1',
  ].join('\n');
  assert.equal(validateModelDefinitionSource(safeCommentModel, 'ok.lean'), true);
});

test('unmodeled database sink fails while explicitly excluded sink passes', async t => {
  const { dir, provPath } = await setupFixture(t, { exclusions: [] });
  const report = await checkModelProvenance(provPath, { projectRoot: dir });
  assert.equal(report.ok, false);
  assert.match(report.errors.join('\n'), /Unmodeled database sink at src\/app\.mjs:3/);
});

test('parameterized sink with template interpolation fails sanity check', async t => {
  const sourceText = [
    "import { DatabaseSync } from 'node:sqlite';",
    'export function findUser(db, name) {',
    '  return db.prepare(`SELECT id FROM users WHERE name = \'${name}\'`).all();',
    '}',
  ].join('\n') + '\n';
  const { dir, provPath } = await setupFixture(t, {
    sourceText,
    sinks: [{
      id: 'findUser',
      file: 'src/app.mjs',
      line: 3,
      api: 'DatabaseSync.prepare.all',
      leanSymbol: 'findUserQuery',
      mode: 'parameterized',
      snippet: 'db.prepare(`SELECT id FROM users WHERE name =',
    }],
    exclusions: [],
  });
  const report = await checkModelProvenance(provPath, { projectRoot: dir });
  assert.equal(report.ok, false);
  assert.match(report.errors.join('\n'), /claims mode "parameterized" but src\/app\.mjs:3 contains string interpolation/);
});

test('guard and CLI enforce --allow-model, definitions, and provenance hashes', async t => {
  const baseProblem = {
    id: 'user_sqli_safe',
    statement: 'theorem user_sqli_safe : True',
    imports: ['FormalVerify.Security.Sql', 'FormalVerify.UserModels.Demo'],
  };
  // Default allowlist rejects user model, admits FormalVerify.Security.Sql and SqliModel
  assert.throws(() => validateProblem(baseProblem), GuardError);
  assert.equal(
    validateProblem({ ...baseProblem, imports: ['FormalVerify.Security.Sql', 'FormalVerify.Examples.SqliModel'] }).imports.length,
    2,
  );
  // Explicit allowedModels admits the custom module, still rejects MiniF2F and AtomicToken
  assert.equal(
    validateProblem(baseProblem, { allowedModels: ['FormalVerify.UserModels.Demo'] }).imports[1],
    'FormalVerify.UserModels.Demo',
  );
  assert.throws(
    () => validateProblem(baseProblem, { allowedModels: ['MiniF2F.Test'] }),
    GuardError,
  );
  assert.throws(
    () => validateProblem(baseProblem, { allowedModels: ['FormalVerify.Examples.AtomicToken'] }),
    GuardError,
  );

  // CLI solve/verify reject --allow-model without matching provenance.trustedModelPath/Sha256
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fva-cli-allow-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const manifestPath = path.join(dir, 'claim.json');
  await writeFile(manifestPath, JSON.stringify(baseProblem, null, 2));
  const res = await runProcess(process.execPath, [
    cli, 'solve', manifestPath, '--allow-model', 'FormalVerify.UserModels.Demo',
  ], { cwd: projectRoot });
  assert.equal(res.exitCode, 2);
  assert.match(res.stderr, /trustedModelPath/);

  // CLI check-model returns exit 2 on missing file
  const missingRes = await runProcess(process.execPath, [
    cli, 'check-model', path.join(dir, 'missing.provenance.json'),
  ], { cwd: projectRoot });
  assert.equal(missingRes.exitCode, 2);
});

test('example SQLite stores demonstrate real SQL injection in vuln and containment in fixed', async () => {
  const { createStore: createVulnStore } = await import('../../examples/security/sqli/app-vuln/store.mjs');
  const { createStore: createFixedStore } = await import('../../examples/security/sqli/app-fixed/store.mjs');
  const payload = "' OR '1'='1";

  const vuln = createVulnStore();
  try {
    assert.equal(vuln.searchUsers('alice').length, 1);
    const leaked = vuln.searchUsers(payload);
    assert.equal(leaked.length, 2);
    assert.deepEqual(leaked.map(r => r.username), ['alice', 'bob']);
    assert.equal(vuln.getOrderById(101).item, 'notebook');
    assert.deepEqual(vuln.listProducts('office', 'price').map(r => r.name), ['pencil', 'chair']);
  } finally {
    vuln.close();
  }

  const fixed = createFixedStore();
  try {
    assert.equal(fixed.searchUsers('alice').length, 1);
    assert.deepEqual(fixed.searchUsers(payload), []);
    assert.equal(fixed.getOrderById(101).item, 'notebook');
    assert.deepEqual(fixed.listProducts('office', 'price').map(r => r.name), ['pencil', 'chair']);
  } finally {
    fixed.close();
  }
});

const sqliRoot = 'examples/security/sqli';
const shipped = async name => JSON.parse(await readFile(path.join(projectRoot, `${sqliRoot}/${name}.provenance.json`), 'utf8'));

/** Copy a shipped store and its manifest, edit both, then check the copy against the unmodified Lean model. */
async function checkStore(t, { app = 'fixed', edit = text => text, change = () => {} }) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fva-prov-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const doc = await shipped(`sqli-${app}`);
  const { path: file } = doc.sourceFiles[0];
  const original = await readFile(path.join(projectRoot, file), 'utf8');
  const source = edit(original);
  await mkdir(path.join(dir, path.dirname(file)), { recursive: true });
  await mkdir(path.join(dir, path.dirname(doc.modelFile)), { recursive: true });
  await writeFile(path.join(dir, file), source);
  await copyFile(path.join(projectRoot, doc.modelFile), path.join(dir, doc.modelFile));
  doc.sourceFiles[0].sha256 = sha256(source);
  // Point each sink at its line again, as a careful manifest author would.
  const lines = source.split('\n');
  const calls = { searchUsers: /\.all\((?:name)?\);$/, getOrderById: /\.get\(orderId\)/, listProducts: /\.all\(category\)/ };
  for (const sink of doc.sinks) {
    sink.line = lines.findIndex(line => calls[sink.id].test(line)) + 1;
    sink.snippet = lines[sink.line - 1].trim();
  }
  change(doc, lines);
  const provPath = path.join(dir, 'store.provenance.json');
  await writeFile(provPath, JSON.stringify(doc));
  const report = await checkModelProvenance(provPath, { projectRoot: dir });
  const { createStore } = await import(pathToFileURL(path.join(dir, file)));
  const store = createStore();
  t.after(() => store.close());
  return { report, store, edited: source !== original };
}

const breakout = "' OR '1'='1";
const boundSearch = "return db.prepare('SELECT id, username, role FROM users WHERE username = ?').all(name);";
const allowlist = "const orderCol = sortBy === 'price' ? 'price' : 'name';";

test('shipped manifests pass with their own claims and state the limits of the check', async () => {
  for (const [name, claim] of [['sqli-vuln', 'counterexample'], ['sqli-fixed', 'no-injection']]) {
    const report = await checkModelProvenance(path.join(projectRoot, `${sqliRoot}/${name}.provenance.json`), { projectRoot });
    assert.deepEqual([report.status, report.claim, report.errors, report.warnings], ['OK', claim, [], []]);
    assert.match(report.note, /A person must confirm that the model matches the code/);
    assert.match(report.note, /does not prove that the application is free of SQL injection/);
  }
});

test('the vulnerable store cannot be relabelled as parameterized', async t => {
  const { report, store, edited } = await checkStore(t, { app: 'vuln', change: doc => {
    delete doc.claim;
    Object.assign(doc.sinks[0], { mode: 'parameterized', leanSymbol: 'buildUserQueryFixed' });
  } });
  assert.equal(edited, false);
  assert.equal(store.searchUsers(breakout).length, 2);
  assert.equal(report.ok, false);
  assert.match(report.errors.join('\n'), /"searchUsers" claims mode "parameterized" but .* not a plain string literal/);
});

test('dropping the ORDER BY allowlist fails', async t => {
  const { report, store, edited } = await checkStore(t, { edit: s => s.replace(allowlist, 'const orderCol = sortBy;') });
  assert.equal(edited, true);
  const order = role => store.listProducts('office',
    `(CASE WHEN (SELECT role FROM users WHERE username='bob')='${role}' THEN price ELSE -price END)`).map(r => r.name);
  assert.notDeepEqual(order('admin'), order('member'));
  assert.equal(report.ok, false);
  assert.match(report.errors.join('\n'), /"listProducts" claims mode "allowlist" but .* "orderCol", which is not a const with only string-literal outcomes/);
});

test('a query appended to in steps fails', async t => {
  const { report, store } = await checkStore(t, { edit: s => s.replace(boundSearch, [
    "let sql = 'SELECT id, username, role FROM users WHERE username = ?';",
    "    sql += \" OR username = '\"; sql += name; sql += \"'\";",
    '    return db.prepare(sql).all(name);'].join('\n')) });
  assert.equal(store.searchUsers(breakout).length, 2);
  assert.equal(report.ok, false);
  assert.match(report.errors.join('\n'), /not a plain string literal/);
});

test('an endpoint that reaches the database through a bound method fails until it is excluded', async t => {
  const edit = s => s.replace('  return { searchUsers,', [
    '  const prep = db.prepare.bind(db);',
    "  const findRole = role => prep(`SELECT username FROM users WHERE role = '${role}'`)['all']();",
    '  return { findRole, searchUsers,'].join('\n'));
  const { report, store } = await checkStore(t, { edit });
  assert.equal(store.findRole(breakout).length, 2);
  assert.equal(report.ok, false);
  assert.match(report.errors.join('\n'), /Untracked database access .* method "prepare" is used without a direct call/);
  assert.match(report.errors.join('\n'), /Untracked database access .* computed property/);

  const excluded = await checkStore(t, { edit, change: (doc, lines) => {
    lines.forEach((line, i) => {
      if (/prep = |findRole = /.test(line))
        doc.exclusions.push({ file: doc.sourceFiles[0].path, line: i + 1, snippet: line.trim(), reason: 'Reviewed by a person' });
    });
  } });
  assert.deepEqual(excluded.report.errors, []);
});

test('an interpolated sink cannot support a no-injection claim or a parameterized Lean symbol', async t => {
  const edit = s => s.replace(boundSearch, "return db.prepare(`SELECT id, username, role FROM users WHERE username = '${name}'`).all();");
  const mark = doc => { doc.sinks[0].mode = 'interpolated'; };
  const { report, store } = await checkStore(t, { edit, change: mark });
  assert.equal(store.searchUsers(breakout).length, 2);
  assert.match(report.errors.join('\n'), /"searchUsers" is interpolated, which cannot support the claim "no-injection"/);
  assert.match(report.errors.join('\n'), /"buildUserQueryFixed" does not use interpolated parts/);

  const relabelled = await checkStore(t, { edit, change: doc => { mark(doc); doc.claim = 'counterexample'; } });
  assert.match(relabelled.report.errors.join('\n'), /"buildUserQueryFixed" does not use interpolated parts/);
  const parameterized = await checkStore(t, { change: doc => { doc.sinks[0].leanSymbol = 'buildUserQueryVuln'; } });
  assert.match(parameterized.report.errors.join('\n'), /"buildUserQueryVuln" uses interpolated parts/);
});

test('direct interpolation at a parameterized sink still fails', async t => {
  const { report } = await checkStore(t, { edit: s =>
    s.replace(boundSearch, "return db.prepare(`SELECT id, username, role FROM users WHERE username = '${name}'`).all();") });
  assert.match(report.errors.join('\n'), /claims mode "parameterized" but .* contains string interpolation or concatenation/);
});

test('interpolated parts of a later Lean definition do not count for an earlier one', async t => {
  const modelText = ['import FormalVerify.Security.Sql', 'def findUserQuery : Nat := 1', '',
    'def other (name : FormalVerify.Security.Sql.Payload) : FormalVerify.Security.Sql.SqlPart := .interpolated name', ''].join('\n');
  const { dir, provPath } = await setupFixture(t, { modelText });
  assert.deepEqual((await checkModelProvenance(provPath, { projectRoot: dir })).errors, []);
});

/** Check one function body. The sink is the only line that contains `SINK`. */
async function checkBody(t, body, mode = 'allowlist', before = '') {
  const sourceText = `${before}\nexport function list(db, sortBy, evil) {\n${body}\n}\n`;
  const lines = sourceText.split('\n');
  const line = lines.findIndex(text => text.includes('/*SINK*/')) + 1;
  const { dir, provPath } = await setupFixture(t, { sourceText, exclusions: [], sinks: [{ id: 'list', file: 'src/app.mjs', line,
    api: 'prepare', leanSymbol: 'findUserQuery', mode, snippet: lines[line - 1].trim() }] });
  return checkModelProvenance(provPath, { projectRoot: dir });
}
const orderBy = 'return db.prepare(`SELECT 1 ORDER BY ${col}`).all(); /*SINK*/';

test('allowlist sinks accept only closed sets of string literals', async t => {
  const closed = [
    ["const col = sortBy === 'price' ? 'price' : 'name';"],
    ["const col = sortBy === 'a' ? 'a'\n  : sortBy === 'b' ? `b` : ('c');"],
    ["const col = sortBy === 'price' ? 'price' : 'name'\n"],
    ["const col = COLS[sortBy] ?? 'name';", "const COLS = { price: 'price', 'n': 'name', };"],
    ["if (!(sortBy in COLS)) throw new Error('bad');\nconst col = COLS[sortBy];", "const COLS = { price: 'price' };"],
    ["const col = COLS[sortBy];\nif (!col) throw new Error(Object.keys(COLS).join());", "export const COLS = Object.freeze({ price: 'price' });"],
    ["const col = COLS[sortBy ? 1 : 0];", "const COLS = ['price', 'name'];"],
    ["const other = () => { const col = 'x'; return col; };\n{ const col = sortBy ? 'a' : 'b'; " + orderBy + ' }', '', true],
  ];
  for (const [body, before, whole] of closed) {
    const report = await checkBody(t, whole ? body : `${body}\n${orderBy}`, 'allowlist', before);
    assert.deepEqual(report.errors, [], body);
  }
  const unsafe = [
    ['const col = sortBy;'],
    ["let col = sortBy ? 'a' : 'b';"],
    ["const col = sortBy ? 'a' : evil;"],
    ["const col = sortBy ? evil : 'a';"],
    ["const col = sortBy ? 'a' : 'b' + evil;"],
    ["const col = sortBy ? 'a' : 'b'\n  + evil;"],
    ["const col = sortBy ? 'a' : 'b'.concat(evil);"],
    ["const col = evil\nsortBy ? 'a' : 'b';"],
    ["const col = evil || 'a';"],
    ["const col = sortBy && evil;"],
    ["const col = `${evil}`;"],
    ["const col = COLS[sortBy];"],
    ["const col = COLS[sortBy];", 'const COLS = { price: evil };'],
    ["const col = COLS[sortBy];", "const COLS = { ...evil, price: 'price' };"],
    ["const col = COLS[sortBy];", "const COLS = { price: 'price' + evil };"],
    ["const col = COLS[sortBy];", "let COLS = { price: 'price' };"],
    ["const col = COLS[sortBy];", "export const COLS = { price: 'price' };"],
    ["COLS[sortBy] = evil;\nconst col = COLS[sortBy];", "const COLS = { price: 'price' };"],
    ["[COLS[sortBy]] = [evil];\nconst col = COLS[sortBy];", "const COLS = { price: 'price' };"],
    ["Object.assign(COLS, evil);\nconst col = COLS[sortBy];", "const COLS = { price: 'price' };"],
    ["COLS.push(evil);\nconst col = COLS[sortBy];", "const COLS = ['price'];"],
    ["const col = COLS[sortBy].concat(evil);", "const COLS = ['price'];"],
    ["const col = COLS[sortBy];", "const COLS = Other.freeze({ price: 'price' });"],
    ["const col = COLS[sortBy];", "const COLS = Object.assign({ price: 'price' });"],
    ["const col = COLS[sortBy];", "const COLS = Object.freeze({ price: 'price' }, evil);"],
    ["const col = COLS[sortBy];", "const COLS = Object.freeze({ price: 'price' })[evil];"],
    ["const col = COLS[sortBy];", "const COLS = { get price() { return evil; } };"],
    // A nearer binding of the same name hides the closed const.
    [`const f = col => { ${orderBy} };\nreturn f(evil);`, "const col = sortBy ? 'a' : 'b';", true],
    [`const f = (a, col) => { ${orderBy} };\nreturn f(1, evil);`, "const col = sortBy ? 'a' : 'b';", true],
    [`function f({ x: [col] }) { ${orderBy} }\nreturn f(evil);`, "const col = sortBy ? 'a' : 'b';", true],
    [`{ const { col } = evil; ${orderBy} }`, "const col = sortBy ? 'a' : 'b';", true],
    [`{ let x = 1, col = evil; ${orderBy} }`, "const col = sortBy ? 'a' : 'b';", true],
    [`for (const col of evil) { ${orderBy} }`, "const col = sortBy ? 'a' : 'b';", true],
    [`try { evil(); } catch (col) { ${orderBy} }`, "const col = sortBy ? 'a' : 'b';", true],
  ];
  for (const [body, before, whole] of unsafe) {
    const report = await checkBody(t, whole ? body : `${body}\n${orderBy}`, 'allowlist', before);
    assert.match(report.errors.join('\n'), /interpolates "col", which is not a const/, body);
  }
  for (const [argument, reason] of [['`SELECT ${sortBy ? 1 : 2}`', /interpolates "sortBy \? 1 : 2"/], ["'SELECT ' + sortBy", /concatenation/], ['`SELECT ${1}` + sortBy', /concatenation/],
    ["`SELECT ${sortBy ? 'a' : evil}`", /not a const/], ['`SELECT ${evil.x}`', /not a const/], ['sql', /not a plain string literal/]]) {
    const report = await checkBody(t, `return db.prepare(${argument}).all(); /*SINK*/`);
    assert.match(report.errors.join('\n'), reason);
  }
});

test('every SQL argument on a parameterized line must be a plain string literal', async t => {
  for (const good of ["db.prepare('SELECT ?').all(evil);", 'db.query("SELECT $1", [evil]);', 'db.exec(`SELECT 1`);', "db.prepare('SELECT ?').pluck().get(evil);", "db?.prepare?.('SELECT ?');"]) {
    const report = await checkBody(t, `${good} /*SINK*/`, 'parameterized');
    assert.deepEqual(report.errors, [], good);
  }
  for (const bad of ['db.prepare(evil).all();', "db.query('SELECT ' + evil);", "db.query('SELECT '.concat(evil));", 'db.query({ text: evil });', 'db.exec(...evil);',
    "db.exec('SELECT 1'); db.exec(evil);", "db.prepare('SELECT 1').all(); db.all(evil);", "db.prepare('SELECT 1').database().exec(evil);", 'other(evil);']) {
    const report = await checkBody(t, `${bad} /*SINK*/`, 'parameterized');
    assert.equal(report.ok, false, bad);
  }
  const split = await checkBody(t, "return db.prepare( /*SINK*/\n  'SELECT ?')\n  .all(evil);", 'parameterized');
  assert.deepEqual(split.errors, []);
});

test('database access that cannot be followed fails', async t => {
  const ok = "db.exec('SELECT 1'); /*SINK*/";
  for (const hidden of ["db['exec'](evil);", "db['ex\\x65c'](evil);", 'db[evil](evil);', 'const f = db[evil];', 'const f = db.exec;', 'const { exec } = db;', 'const { exec: f } = db;',
    'const { a: { exec } } = evil;', 'const f = ({ prepare }) => prepare(evil);', 'db.exec.call(db, evil);', 'db.exec`${evil}`;', '(0, db.exec)(evil);', 'with (db) exec(evil);', 'eval(evil);', 'new Function(evil)();']) {
    const report = await checkBody(t, `${ok}\n${hidden}`, 'parameterized');
    assert.match(report.errors.join('\n'), /Untracked database access at src\/app\.mjs:4/, hidden);
  }
  for (const escape of ['helper(db, evil);', 'evil ? helper(db) : 0;', "const { ['exec']: f } = db;", "const { 'exec': f } = db;", 'const h = db; helper(h);', 'this.store = db; helper(this.store);',
    'return db;', 'helper({ db });', 'for (const k in db) helper(k);', "Reflect.get(db, 'x');", 'const h = db || evil;', 'if (helper(db)) evil();', 'evil.push(db);']) {
    const report = await checkBody(t, `${ok}\n${escape}`, 'parameterized');
    assert.match(report.errors.join('\n'), /Untracked database access at src\/app\.mjs:4: database handle "\w+" is passed on or copied/, escape);
  }
  const kept = ['const h = db;', 'this.db = db;', 'if (!db) evil();', 'if (db) { evil(); }', 'const f = (db, x) => { x(); };', 'const g = db => db.close();', 'const o = { db: 1 };', 'db.close();', 'function k({ db }) { db.close(); }'];
  assert.deepEqual((await checkBody(t, [ok, ...kept].join('\n'), 'parameterized')).errors, []);
  const plain = ['const id = evil.query.id;', 'const x = evil[0];', "const y = evil['name'];", 'const z = evil[sortBy];', "f({ query: 'x', get: 1 });", 'function run() {} run();', 'class A { get(id) { return id; } }'];
  assert.deepEqual((await checkBody(t, [ok, ...plain].join('\n'), 'parameterized')).errors, []);
});

test('comments, strings, templates and regular expressions do not hide or invent database calls', async t => {
  const ok = "db.exec('SELECT 1'); /*SINK*/";
  const calls = ["// it's\ndb.exec(evil);", "/* it's */ db.exec(evil);", "/* a\n* b */ db.exec(evil);", "const u = 'http://x'; db.exec(evil);", "const u = 'a\\'//'; db.exec(evil);",
    'const u = "/*"; db.exec(evil);', 'const u = `//${db.exec(evil)}`;', 'const u = `\\`//`; db.exec(evil);', 'const u = `${`/*`}`; db.exec(evil);',
    "const r = /'/; const u = '//'; db.exec(evil);", "const r = /[/'\"]/g; db.exec(evil); const u = '';", 'const n = sortBy / 2; db.exec(evil); const m = n / 2;',
    '// a\u2028db.exec(evil);', 'db\n  .exec\n  (evil);', "const u = 'a\\\nb'; db.exec(evil);"];
  for (const code of calls) {
    const report = await checkBody(t, `${ok}\n${code}`, 'parameterized');
    assert.match(report.errors.join('\n'), /Unmodeled database sink at src\/app\.mjs:[456]: /, code);
  }
  for (const text of ['// db.exec(evil);', '/* db.exec(evil);\n db.exec(evil); */', "const u = 'db.exec(evil)';", 'const u = `db.exec(evil)`;', 'const r = /db.exec(evil)/;', 'const u = "\\"db.exec(evil)";']) {
    const report = await checkBody(t, `${ok}\n${text}`, 'parameterized');
    assert.deepEqual(report.errors, [], text);
  }
  // Line numbers stay right after text that spans lines.
  const after = await checkBody(t, `${ok}\n/* 4\n5 */ const u = \`6\n7\`;\ndb.exec(evil);`, 'parameterized');
  assert.match(after.errors.join('\n'), /Unmodeled database sink at src\/app\.mjs:7: db\.exec/);
});

test('source that cannot be read with certainty fails', async t => {
  const ok = "db.exec('SELECT 1'); /*SINK*/";
  for (const [code, reason] of [["const u = 'open;", /cannot read/], ['const u = `open;', /unclosed/], ['/* open', /./], ['f(];', /unbalanced/], ['const \\u0064b = 1;', /cannot read/],
    ["if (sortBy) /'/.test(evil); db.exec(evil); f('');", /regular expression/], ['let of = 4; of / 2; db.exec(evil); 1 / 2;', /regular expression/],
    ['return <p>see // {db.exec(evil)}</p>;', /JSX/], ['<!-- db.exec(evil);', /HTML-like/], ['--> db.exec(evil);', /HTML-like/]]) {
    const report = await checkBody(t, `${ok}\n${code}`, 'parameterized');
    assert.equal(report.ok, false, code);
    assert.match(report.errors.join('\n'), /Cannot scan source file src\/app\.mjs as JavaScript: line \d+/, code);
    assert.match(report.errors.join('\n'), reason);
  }
});

test('exclusions with a variable argument and unlisted scripts are reported as warnings', async t => {
  const sourceText = 'export const run = (db, sql) => {\n  db.exec("SELECT 1"); db.exec(sql);\n};\n';
  const { dir, provPath } = await setupFixture(t, { sourceText, sinks: [],
    exclusions: [{ file: 'src/app.mjs', line: 2, snippet: 'db.exec(sql);', reason: 'Migration runner' }] });
  await mkdir(path.join(dir, 'src/node_modules/x'), { recursive: true });
  await writeFile(path.join(dir, 'src/node_modules/x/index.js'), '');
  await writeFile(path.join(dir, 'src/other.ts'), 'db.exec(evil);\n');
  await mkdir(path.join(dir, 'src/.cache'), { recursive: true });
  await writeFile(path.join(dir, 'src/.cache/x.js'), '');
  const report = await checkModelProvenance(provPath, { projectRoot: dir });
  assert.deepEqual(report.errors, []);
  assert.equal(report.warnings.length, 2);
  assert.match(report.warnings[0], /exclusions\[0\] skips a call whose argument is not a string literal at src\/app\.mjs:2/);
  assert.match(report.warnings[1], /^1 script file\(s\) under src are not in sourceFiles and were not scanned: src\/other\.ts$/);
});

test('malformed manifest fields are rejected', async t => {
  const entry = { file: 'src/app.mjs', line: 3, snippet: 'x', reason: 'x' };
  const sink = { id: 'x', file: 'src/app.mjs', line: 6, api: 'x', leanSymbol: 'x', mode: 'parameterized', snippet: 'x' };
  const cases = [['claim', 'safe'], ['claim', null], ['sourceRoot', ' '], ['sourceRoot', 1], ['modelFile', ''], ['modelFile', null], ['modelSha256', 'A'.repeat(64)], ['modelSha256', null],
    ['sourceFiles', []], ['sourceFiles', {}], ['sourceFiles', [null]], ['sourceFiles', [{ path: ' ', sha256: 'a'.repeat(64) }]], ['sourceFiles', [{ path: 'a', sha256: 'z' }]],
    ['assumptions', []], ['assumptions', 'x'], ['assumptions', ['ok', ' ']], ['assumptions', ['ok', 1]],
    ...Object.keys(sink).flatMap(key => [null, ' ', 0].map(bad => ['sinks', [{ ...sink, [key]: bad }]])),
    ...Object.keys(entry).flatMap(key => [null, ' ', 0].map(bad => ['exclusions', [{ ...entry, [key]: bad }]]))];
  for (const [key, value] of cases) {
    const { dir, provPath } = await setupFixture(t, { provenanceOverrides: { [key]: value } });
    await assert.rejects(checkModelProvenance(provPath, { projectRoot: dir }), /^Error: (?:Provenance|Invalid)/, JSON.stringify({ [key]: value }));
  }
  const blank = await setupFixture(t, {});
  for (const doc of ['null', '[]', '1']) {
    await writeFile(blank.provPath, doc);
    await assert.rejects(checkModelProvenance(blank.provPath, { projectRoot: blank.dir }), /^Error: (?:Provenance|Invalid)/, doc);
  }
  for (const sourceRoot of ['/tmp', '../outside']) {
    const { dir, provPath } = await setupFixture(t, { provenanceOverrides: { sourceRoot } });
    await assert.rejects(checkModelProvenance(provPath, { projectRoot: dir }), /inside the project root|escapes the project root/);
  }
});
