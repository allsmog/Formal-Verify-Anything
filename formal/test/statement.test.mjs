import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { compileLean } from '../src/compiler.mjs';
import { sourceHeader } from '../src/guard.mjs';
import { deterministicProposer, modelProposer } from '../src/proposers.mjs';
import { inspectStatement, readStatement, statementWarnings } from '../src/statement.mjs';
import { ledgerTool, PROJECT_ROOT, solve, verify, writeModelTool } from '../src/tools.mjs';

const live = { skip: process.env.FVA_INTEGRATION !== '1', timeout: 900000 };
const found = { version: 1, declaration: 't', contradiction: false, independent: true, replaced: ['M.f'], definitions: ['M.f'] };
const run = (payload, extra = {}) => ({ exitCode: 0, timedOut: false, launchError: null, truncated: false,
  diagnostics: [{ severity: 'information', message: `FVA_STATEMENT:${JSON.stringify(payload)}` }], ...extra });

test('only a complete answer about this theorem is read; a failed check says nothing', () => {
  assert.equal(readStatement(run(found), 't').independent, true);
  for (const bad of [run(found, { exitCode: 1 }), run(found, { timedOut: true }), run({ ...found, declaration: 'other' }), run({ ...found, version: 2 }),
    run(found, { launchError: 'none' }), run(found, { truncated: true }), run({ ...found, independent: 'yes' }), run({ ...found, definitions: ['M.f', 1] }), run(found, { diagnostics: [] }),
    run(found, { diagnostics: [...run(found).diagnostics, ...run(found).diagnostics] })]) assert.equal(readStatement(bad, 't'), null);
  assert.deepEqual(statementWarnings({ status: 'UNAVAILABLE' }), []);
  assert.deepEqual(statementWarnings(null), []);
});

test('the advice never costs a proof its receipt: every failure is an answer', async () => {
  const problem = { id: 't', statement: 'theorem t : True', imports: ['Init'], opens: [] };
  const full = await inspectStatement('/nonexistent', problem, { scratchFile: async () => { throw new Error('disk full'); } });
  assert.deepEqual(full, { status: 'UNAVAILABLE', detail: 'disk full' });
  assert.equal((await inspectStatement('/nonexistent', problem, { scratchFile: async () => '/nonexistent/x.lean' })).status, 'UNAVAILABLE');
});

test('a contradiction is said once, and it is said before the weaker warning', () => {
  const both = { ...found, status: 'CHECKED', contradiction: true };
  assert.match(statementWarnings(both).join(), /^VACUOUS:/);
  assert.deepEqual(statementWarnings(both, ['VACUOUS: already said']), []);
  assert.match(statementWarnings({ ...both, contradiction: false }).join(), /^SAYS NOTHING ABOUT THE MODEL: .*M\.f is replaced/);
});

test('a goal about a model gets two more tactics, and every other goal gets exactly what it had', () => {
  const goal = (targetHead, hypotheses = []) => ({ goal: { targetHead, hypotheses } });
  const tactics = (proposer, context) => proposer(context).proposals.map(x => x.tactic);
  const model = modelProposer(['M.f', 'M.g', 'bad name']), h = [{ name: 'n', typeHead: 'Nat' }];
  const plain = context => tactics(deterministicProposer, context);
  assert.deepEqual(tactics(model, goal('forall')), ['grind [M.f, M.g]', 'decide', ...plain(goal('forall'))]);
  assert.deepEqual(tactics(model, goal('forall', h)), plain(goal('forall', h)), 'the first attempt covered the binders');
  assert.deepEqual(tactics(model, goal('Eq', h)), ['grind [M.f, M.g]', ...plain(goal('Eq', h))]);
  assert.equal(deterministicProposer(goal('Eq')).policy, 'deterministic-v2');
  assert.notEqual(model.policy, 'deterministic-v2', 'the recorded policy keeps its name');
});

const NAME = 'FvaTestStatements', MODULE = `FormalVerify.Models.${NAME}`;
const source = `import Init
namespace ${MODULE}
abbrev User := Nat
def allow (u : User) : Bool := u == 7
def allowFixed (u : User) : Bool := u == 7 && u != 0
def f (n : Nat) : Nat := n + 1
def Safe (n : Nat) : Prop := n < 10
def clamp (n : Nat) : Nat := if n > 5 then 5 else n
structure Req where
  user : Nat
  admin : Bool
def handler (r : Req) : Bool := r.admin && allow r.user
inductive Step : Nat → Nat → Prop where
  | go n : Step n (n + 1)
end ${MODULE}
`;
// Claims that hold for any function of the same type.
const EMPTY = ['(u : User) : allow u = allow u', '(u : User) : allow u = true ∨ allow u = false', '(u : User) (h : allow u = true) : allow u = true',
  '(r : Req) : handler r = true → handler r = true ∨ r.admin = false', '(r : Req) (h : r.admin = true) : r.admin = true ∨ handler r = true',
  '(u : User) : (allow u && !allow u) = false', '(a b : User) (h : a = b) : allow a = allow b', '(n : Nat) : 0 ≤ f n', '(n : Nat) : ∃ m, f n = m',
  '(n : Nat) : Safe n ∨ ¬ Safe n', '(n : Nat) (h : n < 3) : f n = f n ∧ n < 10', '(a b : Nat) (h : Step a b) : Step a b'];
// Hypotheses that nothing can satisfy, most of them only once a definition is unfolded.
const CONTRADICTION = ['(n : Nat) (h : n = n + 1) : f n = 7', '(n : Nat) (h : f n = 0) : allow n = true', '(n : Nat) (h : Safe n) (k : n > 20) : f n = 3',
  '(n : Nat) (h : clamp n = 9) : allow n = true', '(u : User) (h : allow u = true) (k : u = 3) : handler ⟨u, true⟩ = true', '(n : Nat) (h : Step n n) : f n = 0'];
// Claims about the model, true and false. None may be flagged.
const GOOD = [': allow 7 = true', '(r : Req) (h : r.admin = false) : handler r = false', ': handler ⟨7, true⟩ = true', '(u : User) (h : u ≠ 7) : allow u = false',
  '(n : Nat) : f n = n + 1', ': ∃ u, allow u = true', '(u : User) : allow u = allowFixed u', '(n : Nat) : clamp n ≤ 5', '(n : Nat) (h : Safe n) : n < 10',
  '(r : Req) (h : handler r = true) : r.admin = true', '(a b : Nat) (h : a < b) : f a < f b', '(a b : Nat) (h : f a = f b) : a = b',
  '(a b : Nat) (h : Step a b) : a < b', '(n : Nat) : ¬ Step n n', '(u : User) : allow u = true', '(n : Nat) (h : f n = 0) : False'];

test('live: empty claims and contradictions are found, and no claim about the model is flagged', live, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fva-statement-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); await removeModel(); });
  assert.equal((await writeModelTool({ name: NAME, source })).status, 'BUILT');
  const claims = [...EMPTY.map(x => ['independent', x]), ...CONTRADICTION.map(x => ['contradiction', x]), ...GOOD.map(x => ['none', x])];
  const file = path.join(dir, 'claims.lean');
  await writeFile(file, `import FormalVerify.Statement\n${sourceHeader({ imports: [MODULE], opens: [MODULE] }, 400000)}${
    claims.map(([, claim], i) => `axiom c${i} ${claim}\n#fva_statement c${i}`).join('\n')}\n`);
  const result = await compileLean(PROJECT_ROOT, file, { timeoutMs: 300000 });
  assert.equal(result.exitCode, 0, JSON.stringify(result.diagnostics.filter(d => d.severity === 'error')).slice(0, 2000));
  const wrong = claims.flatMap(([expected, claim], i) => {
    const line = result.diagnostics.filter(d => d.message.includes(`"declaration":"c${i}"`));
    const answer = readStatement({ ...result, diagnostics: line }, `c${i}`);
    const said = answer?.contradiction ? 'contradiction' : answer?.independent ? 'independent' : answer ? 'none' : 'no answer';
    return said === expected ? [] : [{ claim, expected, said }];
  });
  assert.deepEqual(wrong, []);
});

test('live: a proof of an empty claim is VERIFIED with a warning, and a real claim has none', live, async t => {
  t.after(removeModel);
  assert.equal((await writeModelTool({ name: NAME, source })).status, 'BUILT');
  const problem = (id, claim) => ({ id, statement: `theorem ${id} ${claim}`, imports: [MODULE], opens: [MODULE] });
  const flagged = await verify({ problem: problem('empty_claim', '(u : User) : allow u = allow u'), proof: 'rfl' });
  assert.equal(flagged.status, 'VERIFIED');
  assert.match(flagged.warnings.join(), /SAYS NOTHING ABOUT THE MODEL/);
  const sealed = async result => JSON.parse(JSON.stringify(await ledgerTool({ evidenceId: result.evidenceId }))).record.payload;
  assert.equal((await sealed(flagged)).independent, true, 'the gate reads the sealed answer');
  const good = await verify({ problem: problem('real_claim', ': allow 7 = true'), proof: 'rfl' });
  assert.deepEqual([good.status, good.warnings, good.statementCheck.status], ['VERIFIED', [], 'CHECKED']);
  assert.equal((await sealed(good)).independent, false);
  // The server runs in the user's project, not in the FVA folder.
  const here = process.cwd();
  process.chdir(os.tmpdir());
  t.after(() => process.chdir(here));
  const solved = await solve({ problem: problem('needs_model', '(r : Req) (h : r.admin = false) : handler r = false'), maxCompilerCalls: 12 });
  assert.deepEqual([solved.status, solved.policy, solved.warnings], ['SOLVED', 'deterministic-model-v1', []], JSON.stringify(solved));
  const wrong = await solve({ problem: problem('false_claim', '(u : User) : allow u = true'), maxCompilerCalls: 8 });
  assert.notEqual(wrong.status, 'SOLVED');
});

async function removeModel() {
  await rm(path.join(PROJECT_ROOT, 'FormalVerify/Models', `${NAME}.lean`), { force: true });
  for (const kind of ['olean', 'ilean', 'fva.json']) await rm(path.join(PROJECT_ROOT, '.lake/build/lib/lean/FormalVerify/Models', `${NAME}.${kind}`), { force: true });
}
