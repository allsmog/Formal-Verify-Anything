import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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
