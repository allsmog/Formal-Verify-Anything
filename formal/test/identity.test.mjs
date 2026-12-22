// Identity binding and digest roles: FVA-001, FVA-002, FVA-003, FVA-006 and the
// transitive model closure. Every fixture is a harmless synthetic theorem, model
// or script. Nothing here needs Lean: each rejection happens before any compiler
// call, and the tests check that no compiler scratch or receipt state was created.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  GuardError, STATEMENT_DIGEST_ALIASES, checkStatementDigests, renderStandalone, statementLinkage,
  validateProblem, validateStandalone,
} from '../src/guard.mjs';
import { assertModelImports } from '../src/models.mjs';
import { check, readProofDigests, verify } from '../src/tools.mjs';
import { replay, witness } from '../src/witness.mjs';

const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex');
const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const exists = file => access(file).then(() => true, () => false);
const runCli = (args, env) => new Promise(resolve => {
  const child = spawn(process.execPath, [cli, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', d => { stdout += d; });
  child.stderr.on('data', d => { stderr += d; });
  child.on('close', exitCode => resolve({ exitCode, stdout, stderr }));
});

const STATEMENT = 'theorem identity_holds (p : Prop) (h : p) : p';
const DIGEST = sha256(STATEMENT);
const WRONG = sha256(`${STATEMENT} `); // well formed, but for different bytes
// The shape tools.verify writes to problem.json.
const exported = () => ({ id: 'identity_holds', statement: STATEMENT, imports: ['Init'], opens: [], statementSha256: DIGEST });
const withAlias = (alias, value, base = exported()) => {
  const out = { ...base };
  delete out.statementSha256;
  if (alias.container === null) out[alias.key] = value;
  else out[alias.container] = { [alias.key]: value };
  return out;
};
const rejects = (fn, pattern) => assert.throws(fn, error => error instanceof GuardError && pattern.test(error.message));

async function scratch(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fva-identity-'));
  try { return await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

test('FVA-001: a wrong exported statementSha256 is rejected by the guard', () => {
  assert.equal(validateProblem(exported()).statementHash, DIGEST);
  rejects(() => validateProblem({ ...exported(), statementSha256: WRONG }), /hash mismatch in statementSha256$/);
});

test('FVA-001: every legacy spelling with the wrong value fails', () => {
  assert.deepEqual(STATEMENT_DIGEST_ALIASES.map(a => a.label), [
    'statementHash', 'statement_sha256', 'statementSha256', 'provenance.statement_sha256', 'provenance.statementSha256']);
  for (const alias of STATEMENT_DIGEST_ALIASES) {
    assert.equal(validateProblem(withAlias(alias, DIGEST)).statementHash, DIGEST, alias.label);
    rejects(() => validateProblem(withAlias(alias, WRONG)), new RegExp(`mismatch in ${alias.label.replace('.', '\\.')}$`));
  }
});

test('FVA-002: malformed, empty and null digests fail in every spelling', () => {
  const malformed = [null, '', 0, 1, true, [], {}, DIGEST.toUpperCase(), DIGEST.slice(1), `${DIGEST}0`, ` ${DIGEST}`, `${DIGEST.slice(0, 63)}g`];
  for (const alias of STATEMENT_DIGEST_ALIASES)
    for (const value of malformed)
      rejects(() => validateProblem(withAlias(alias, value)), new RegExp(`Invalid original statement hash in ${alias.label.replace('.', '\\.')}$`));
});

test('FVA-002: a correct alias cannot hide a conflicting one, in either order', () => {
  for (const good of STATEMENT_DIGEST_ALIASES)
    for (const bad of STATEMENT_DIGEST_ALIASES) {
      if (good === bad) continue;
      const input = withAlias(good, DIGEST);
      if (bad.container === null) input[bad.key] = WRONG;
      else input[bad.container] = { ...(input[bad.container] ?? {}), [bad.key]: WRONG };
      rejects(() => validateProblem(input), /hash mismatch/);
    }
});

test('FVA-002: the provenance container and the problem itself must be objects', () => {
  for (const provenance of [null, 'x', 7, true, [], [DIGEST]])
    rejects(() => validateProblem({ ...exported(), provenance }), /Invalid provenance container/);
  assert.equal(validateProblem({ ...exported(), provenance: {} }).statementHash, DIGEST);
  for (const input of [null, undefined, 'x', [], Object.assign([], exported())])
    rejects(() => validateProblem(input), /identifier is required/);
});

test('FVA-002: only own properties count, digests cover exact bytes, and archives round-trip', () => {
  const inherited = Object.assign(Object.create({ statementSha256: WRONG }), withAlias(STATEMENT_DIGEST_ALIASES[0], DIGEST));
  assert.equal(validateProblem(inherited).statementHash, DIGEST);
  // No trimming or newline conversion before hashing.
  rejects(() => validateProblem({ ...exported(), statement: `${STATEMENT} ` }), /mismatch in statementSha256$/);
  assert.equal(validateProblem({ ...exported(), statement: `${STATEMENT} `, statementSha256: WRONG }).statementHash, WRONG);
  const archived = JSON.parse(JSON.stringify(exported()));
  const again = validateProblem(archived);
  assert.equal(again.statementHash, archived.statementSha256);
  assert.deepEqual(JSON.parse(JSON.stringify({ id: again.id, statement: again.statement, imports: again.imports,
    opens: again.opens, statementSha256: again.statementHash })), archived);
  assert.deepEqual(checkStatementDigests(archived), ['statementSha256']);
  assert.equal(statementLinkage(archived), 'bound');
  const legacy = { id: 'identity_holds', statement: STATEMENT };
  assert.equal(validateProblem(legacy).statementHash, DIGEST, 'a legacy record with no digest is checked afresh');
  assert.equal(statementLinkage(legacy), 'unknown');
});

test('FVA-001: the public check and verify paths reject before any compiler state exists', () => scratch(async root => {
  const problem = { ...exported(), statementSha256: WRONG };
  await assert.rejects(verify({ problem, proof: 'exact h' }, { root }), /mismatch in statementSha256/);
  await assert.rejects(check({ problem, proof: 'exact h' }, { root }), /mismatch in statementSha256/);
  for (const alias of STATEMENT_DIGEST_ALIASES)
    await assert.rejects(verify({ problem: withAlias(alias, WRONG), proof: 'exact h' }, { root }), /hash mismatch/);
  assert.equal(await exists(path.join(root, '.fva')), false, 'no receipt or scratch directory was created');
}));

test('FVA-001: the CLI file loader rejects a tampered problem.json before compiling', () => scratch(async root => {
  const problemFile = path.join(root, 'problem.json');
  const proofFile = path.join(root, 'identity_holds.lean');
  const problem = validateProblem(exported());
  await writeFile(problemFile, JSON.stringify({ ...exported(), statementSha256: WRONG }));
  await writeFile(proofFile, renderStandalone(problem, 'exact h', 400000));
  const result = await runCli(['verify', problemFile, proofFile], { ...process.env, FVA_ROOT: root });
  assert.equal(result.exitCode, 2, result.stdout);
  const error = JSON.parse(result.stderr.trim().split('\n').at(-1));
  assert.equal(error.code, 'guard_rejected');
  assert.match(error.message, /mismatch in statementSha256/);
  assert.doesNotMatch(result.stdout, /VERIFIED/);
}));

test('FVA-003: the proof file digest has an explicit role and is never program source', () => {
  const problem = validateProblem(exported());
  const source = renderStandalone(problem, 'exact h', 1000);
  const guard = validateStandalone(problem, source, 1000);
  assert.equal(guard.proofSourceSha256, sha256(source));
  assert.equal(guard.sourceHash, guard.proofSourceSha256, 'legacy name kept for older readers');
  assert.equal(Object.hasOwn(guard, 'programSourceSha256'), false);

  const legacy = { schemaVersion: 1, tool: 'fva_verify', statement: STATEMENT, statementHash: DIGEST, sourceHash: guard.sourceHash };
  const read = readProofDigests(legacy);
  assert.equal(read.proofSourceSha256, guard.sourceHash);
  assert.equal(read.programSourceSha256, null);
  assert.equal(read.scope, 'model');
  assert.equal(read.implementationClaim, false);
  assert.equal(read.legacyFieldsOnly, true);
  assert.equal(read.statementLinkage, 'bound');
  const current = { ...legacy, proofSourceSha256: guard.sourceHash, programSourceSha256: null, statementSha256: DIGEST };
  assert.equal(readProofDigests(current).legacyFieldsOnly, false);
  assert.equal(readProofDigests({ tool: 'fva_verify', sourceHash: guard.sourceHash }).statementLinkage, 'unknown');

  rejects(() => readProofDigests({ ...legacy, programSourceSha256: guard.sourceHash }), /proof file bytes as program source/);
  rejects(() => readProofDigests({ ...legacy, programSourceSha256: WRONG }), /cannot carry a program source digest/);
  rejects(() => readProofDigests({ ...legacy, programSourceSha256: '' }), /programSourceSha256 must be/);
  rejects(() => readProofDigests({ ...legacy, implementationClaim: true }), /cannot claim the implementation/);
  rejects(() => readProofDigests({ ...legacy, proofSourceSha256: WRONG }), /disagree/);
  rejects(() => readProofDigests({ ...legacy, sourceHash: 'ABC' }), /sourceHash must be/);
  rejects(() => readProofDigests({ ...legacy, statementHash: WRONG }), /does not match the statement bytes/);
  rejects(() => readProofDigests({ ...legacy, statementSha256: WRONG }), /statement digests disagree/);
  rejects(() => readProofDigests({ ...legacy, tool: 'fva witness' }), /not an fva_verify proof receipt/);
  for (const bad of [null, [], 'receipt']) rejects(() => readProofDigests(bad), /must be a JSON object/);
});

test('FVA-006: a matching output on a changed target is stale, never eligible', () => scratch(async dir => {
  const target = path.join(dir, 'service.js');
  const harness = path.join(dir, 'harness.mjs');
  await writeFile(target, 'export const limit = 2;\n');
  await writeFile(harness, 'console.log("decision: accepted");\n');
  const base = { argv: [process.execPath, harness], cwd: dir, decision: 'value', target, timeoutMs: 10000 };
  const record = await witness({ ...base, expect: 'decision: accepted' });
  assert.equal(record.payload.matched, true);

  let result = await replay(record);
  assert.equal(result.eligible, true);
  assert.equal(result.matched, true);
  assert.equal(result.disposition, 'eligible');
  assert.equal(result.stale, false);

  await writeFile(target, 'export const limit = 3;\n');
  result = await replay(record);
  assert.equal(result.outputMatched, true, 'the run still prints the pattern');
  assert.equal(result.targetChanged, true);
  assert.equal(result.stale, true);
  assert.equal(result.eligible, false);
  assert.equal(result.matched, false, 'older callers that read matched cannot transfer support');
  assert.equal(result.disposition, 'stale');
  assert.match(result.reason, /^stale:/);
  assert.notEqual(result.targetSha256.current, result.targetSha256.recorded);

  await writeFile(target, 'export const limit = 2;\n');
  assert.equal((await replay(record)).eligible, true, 'identical bytes restore eligibility');

  await rm(target);
  result = await replay(record);
  assert.equal(result.eligible, false);
  assert.equal(result.disposition, 'stale');

  // A record whose own run did not match cannot be rescued by a later matching run.
  await writeFile(target, 'export const limit = 2;\n');
  const missed = await witness({ ...base, expect: 'decision: rejected' });
  assert.equal(missed.payload.matched, false);
  await writeFile(harness, 'console.log("decision: rejected");\n');
  result = await replay(missed);
  assert.equal(result.outputMatched, true);
  assert.equal(result.eligible, false);
  assert.equal(result.matched, false);

  const noDigest = structuredClone(record);
  delete noDigest.payload.target.sha256;
  result = await replay(noDigest);
  assert.equal(result.eligible, false);
  assert.equal(result.stale, true);
  await assert.rejects(replay({ predicateType: 'fva.proof', payload: {} }), /only a reproduction/);
}));

const MODEL = (imports, body) => `${imports.map(m => `import ${m}`).join('\n')}\n${body}\n`;
async function models(root, files) {
  await mkdir(path.join(root, 'FormalVerify/Models'), { recursive: true });
  for (const [name, source] of Object.entries(files)) await writeFile(path.join(root, 'FormalVerify/Models', `${name}.lean`), source);
}

test('model closure: a nested model edit changes the digests a proof depends on', () => scratch(async root => {
  await models(root, {
    Base: MODEL(['Init'], 'def base : Nat := 1'),
    Mid: MODEL(['Init', 'FormalVerify.Models.Base'], 'def mid : Nat := base'),
    Top: MODEL(['Init', 'FormalVerify.Models.Mid', 'FormalVerify.Models.Base'], 'def top : Nat := mid'),
  });
  const before = await assertModelImports(root, ['FormalVerify.Models.Top']);
  assert.deepEqual(before.map(m => m.module), ['FormalVerify.Models.Top', 'FormalVerify.Models.Mid', 'FormalVerify.Models.Base']);
  assert.equal(Object.hasOwn(before[0], 'importedBy'), false, 'direct imports keep their original shape');
  assert.equal(before[1].importedBy, 'FormalVerify.Models.Top');
  assert.equal(before[2].importedBy, 'FormalVerify.Models.Mid');
  assert.equal(before[2].path, 'FormalVerify/Models/Base.lean');

  await models(root, { Base: MODEL(['Init'], 'def base : Nat := 2') });
  const after = await assertModelImports(root, ['FormalVerify.Models.Top']);
  assert.equal(after[0].sha256, before[0].sha256, 'the directly imported model did not change');
  assert.notDeepEqual(after.map(m => m.sha256), before.map(m => m.sha256), 'the transitive edit is visible');

  // A direct import that is also nested is listed once.
  const both = await assertModelImports(root, ['FormalVerify.Models.Top', 'FormalVerify.Models.Base', 'Mathlib']);
  assert.equal(both.length, 3);
}));

test('model closure: missing, cyclic or forbidden nested models are rejected, not pruned', () => scratch(async root => {
  await models(root, { Top: MODEL(['Init', 'FormalVerify.Models.Gone'], 'def top : Nat := 1') });
  await assert.rejects(assertModelImports(root, ['FormalVerify.Models.Top']), /Gone, imported by FormalVerify\.Models\.Top, does not exist/);
  await models(root, {
    Alpha: MODEL(['Init', 'FormalVerify.Models.Beta'], 'def alpha : Nat := 1'),
    Beta: MODEL(['Init', 'FormalVerify.Models.Alpha'], 'def beta : Nat := 1'),
  });
  await assert.rejects(assertModelImports(root, ['FormalVerify.Models.Alpha']), /cycle: FormalVerify\.Models\.Alpha -> FormalVerify\.Models\.Beta -> FormalVerify\.Models\.Alpha/);
  await models(root, {
    Outer: MODEL(['Init', 'FormalVerify.Models.Inner'], 'def outer : Nat := 1'),
    Inner: MODEL(['Init'], 'theorem sneaky : True := trivial'),
  });
  await assert.rejects(assertModelImports(root, ['FormalVerify.Models.Outer']), /forbidden command: theorem/);
}));
