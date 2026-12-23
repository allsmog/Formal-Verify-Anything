// One test for each way that crafted input once got a result it had not earned.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gateFindingV2 } from '../src/claims.mjs';
import { FINAL_VALIDATION_POLICY, assessBoundFinal, compileLean, runProcess } from '../src/compiler.mjs';
import { makeEvidence } from '../src/evidence.mjs';
import { GuardError, boundFinalSource, renderStandalone, stripLeanComments, validateModelDefinitionSource, validateProblem } from '../src/guard.mjs';
import { replayProof, replayWarnings } from '../src/kernel-replay.mjs';
import { openLedger } from '../src/ledger.mjs';
import { checkModelSource, writeModel } from '../src/models.mjs';
import { citeSource, searchPriorArt } from '../src/sources.mjs';
import { recordReview, verify } from '../src/tools.mjs';
import { witness } from '../src/witness.mjs';

const PROJECT_ROOT = path.resolve(import.meta.dirname, '../..');
const live = { skip: process.env.FVA_INTEGRATION !== '1', timeout: 600_000 };
const HB = 200_000;
const temp = async t => { const dir = await mkdtemp(path.join(os.tmpdir(), 'fva-audit-')); t.after(() => rm(dir, { recursive: true, force: true })); return dir; };
const inModel = (body, name = 'X') => `import Init\nnamespace FormalVerify.Models.${name}\n${body}\nend FormalVerify.Models.${name}\n`;
const accepts = body => checkModelSource(inModel(body), 'X');
const refuses = (body, why) => assert.throws(() => accepts(body), error => error instanceof GuardError && why.test(error.message), body);

test('a character literal after an operator cannot open a string that hides commands', () => {
  const hidden = `def quote : Bool := !'"'\nset_option debug.skipKernelTC true in\ndef x := 1\n-- "`;
  assert.match(stripLeanComments(hidden), /set_option/);
  refuses(hidden, /set_option/);
  // The quote belongs to a name here, so the string after it is a string.
  assert.doesNotMatch(stripLeanComments(`def f' := g x' "axiom"`), /axiom/);
  assert.doesNotMatch(stripLeanComments('def f := h₁\' "axiom"'), /axiom/);
  for (const opening of ['"/-"', '"--"', String.raw`r"\"`, String.raw`r#"\" "#`]) {
    const tricked = `def label : String := ${opening}\nset_option debug.skipKernelTC true in\ndef x := 1\n-- " -/`;
    assert.match(stripLeanComments(tricked), /set_option/, opening);
    assert.throws(() => validateModelDefinitionSource(`import Init\n${tricked.replace('def x := 1', 'axiom bad : False')}`), GuardError, opening);
    refuses(tricked, /./);
  }
  assert.doesNotMatch(stripLeanComments('def x := r#"a " axiom "#'), /axiom/);
  refuses('def x := "abc', /unterminated/);
  assert.throws(() => validateModelDefinitionSource('import Init\ndef x := "abc\naxiom foo : False'), /ends inside/);
  refuses('def f (n : Nat) := s! "{n}"', /interpolated|raw/i);
  refuses('open\n  Lean Meta Elab\ndef x := 1', /./);
  refuses('namespace Lean\ndef x := 1\nend Lean', /./);
});

test('ordinary names that contain a Lean keyword are accepted, and a keyword after a number is not', () => {
  for (const body of ['structure System where\n  n : Nat\ndef System.step (s : System) : System := s', 'def admit (n : Nat) : Bool := true',
    'structure Meta where\n  n : Nat\ndef f (m : Meta) := Meta.n m', '@[ext] structure P where\n  x : Nat']) accepts(body);
  for (const body of ['def x := 1.macro', 'def x := 0x1f.macro', 'def x := 1.e5.macro', 'axiom bad : False', 'def x : Nat := sorry']) refuses(body, /./);
  validateProblem({ id: 'poly', statement: 'theorem poly.{u} (α : Type u) : True', imports: ['Init'], opens: [] });
  validateProblem({ id: 'step', statement: 'theorem step (s : Sys) : (System.step s).n = 1', imports: ['Init'], opens: [] });
});

test('a second model whose name differs only in letter case is refused', async t => {
  const root = await temp(t);
  await mkdir(path.join(root, 'FormalVerify/Models'), { recursive: true });
  await writeFile(path.join(root, 'FormalVerify/Models/Queue.lean'), inModel('def x := 1', 'Queue'));
  await assert.rejects(writeModel(root, 'QUEUE', inModel('def x := 1', 'QUEUE')), /letter case/);
});

test('only the final check for users accepts linter notes, and nothing accepts sorry', () => {
  const run = message => ({ timedOut: false, launchError: null, truncated: false, unparsed: [], audits: [{ version: 1, declaration: 't', kind: 'theorem', kernel_checked: true, passed: true, axioms: [] }], stderr: '', exitCode: 0, diagnostics: [
    { severity: 'warning', message }, { severity: 'information', message: 'FVA_BOUND:t' },
    { severity: 'information', message: 'FVA_AUDIT:' + JSON.stringify({ version: 1, declaration: 't', kind: 'theorem', kernel_checked: true, passed: true, axioms: [] }) }] });
  const note = 'This simp argument is unused:\n  h\n\nNote: This linter can be disabled with `set_option linter.unusedSimpArgs false`';
  assert.equal(assessBoundFinal(run(note), 't').reason, 'rejected_warning');
  const accepted = assessBoundFinal(run(note), 't', { allowStyle: true });
  assert.equal(accepted.accepted, true, accepted.reason);
  assert.deepEqual(accepted.permittedWarnings.map(w => w.message), [note]);
  for (const message of ["declaration uses 'sorry'", `declaration uses 'sorry'\n${note}`, 'something new'])
    assert.equal(assessBoundFinal(run(message), 't', { allowStyle: true }).reason, 'rejected_warning', message);
});

test('an accepted verdict names what the statement hides', () => {
  const base = { accepted: true, vacuous: false, overrides: [] };
  assert.deepEqual(replayWarnings(base), []);
  assert.match(replayWarnings({ ...base, vacuous: true }).join(), /VACUOUS/);
  assert.match(replayWarnings({ ...base, overrides: ['M.flipped'] }).join(), /REDEFINED NOTATION: M\.flipped/);
});

// A finding that passes. Each test below spoils one thing.
async function shop(t) {
  const dir = await temp(t), src = path.join(dir, 'src'), root = path.join(dir, 'fva');
  const model = 'import Init\ndef mayRead (n : Nat) : Bool := true\n/- old:\ndef removed := 1 -/\ndef unrelated := 1\n';
  await mkdir(path.join(root, 'FormalVerify/Models'), { recursive: true });
  await mkdir(path.join(src, 'advisories'), { recursive: true });
  await writeFile(path.join(root, 'FormalVerify/Models/Access.lean'), model);
  await writeFile(path.join(src, 'access.mjs'), '// A guest may not read invoices.\nexport const mayRead = () => true;\n');
  await writeFile(path.join(src, 'advisories/a.md'), 'An older problem.\n');
  await writeFile(path.join(src, 'run.mjs'), 'console.log("invoice 7 read");\n');
  const ledger = await openLedger(root, { create: true });
  const add = async item => (await ledger.append(await item)).record.evidenceId;
  const options = { roots: [src], fvaRoot: root };
  const proof = (extra = {}) => add(makeEvidence({ predicateType: 'fva.proof', producer: { tool: 'fva_verify', toolVersion: 3 }, confidence: 'inferred',
    payload: { status: 'VERIFIED', validationPolicy: FINAL_VALIDATION_POLICY, role: 'counterexample', id: 'x', statement: 'theorem x : mayRead 1 = true', axioms: [],
      modelConstants: ['mayRead'], overrides: [], vacuous: false, models: [{ module: 'FormalVerify.Models.Access', sha256: createHash('sha256').update(model).digest('hex') }], ...extra } }));
  const link = definition => add(citeSource({ path: 'access.mjs', lineStart: 2, lineEnd: 2, quote: 'export const mayRead = () => true;', sourceKind: 'code', about: { model: 'Access', definition } }, options));
  const run = (extra = {}) => add(witness({ argv: [process.execPath, 'run.mjs'], cwd: src, expect: 'invoice \\d', decision: 'gain', gain: 'privilege-escalation', target: path.join(src, 'access.mjs'), timeoutMs: 10000, ...extra }));
  const search = (terms = ['invoices']) => add(searchPriorArt({ corpus: ['advisories'], terms }, options));
  const rule = await add(citeSource({ path: 'access.mjs', lineStart: 1, lineEnd: 1, quote: 'A guest may not read invoices', sourceKind: 'code-comment' }, options));
  const finding = { schemaVersion: 2, id: 'A-1', title: 'A guest reads invoices', gain: 'privilege-escalation', claimSource: 'vendor',
    attacker: { role: 'guest', isOperator: false, baseline: 'no invoices, the check returns false', gainBeyondBaseline: 'reads invoices' },
    evidence: { 'counterexample-holds': [await proof()], 'model-matches-code': [await link('mayRead')], 'wrong-decision-reproduced': [], 'claim-is-the-vendors': [rule],
      'attacker-below-baseline': [rule], 'gain-demonstrated': [await run()], 'no-prior-report': [await search()] }, configuration: { preconditions: [] }, priorArt: { matches: [] } };
  const gate = (change = {}, id = 'A-1') => gateFindingV2({ ...finding, id, evidence: { ...finding.evidence, ...change } }, ledger);
  return { src, root, ledger, add, options, proof, link, run, search, rule, finding, gate };
}

test('a theorem that says nothing about the model does not carry a finding', async t => {
  const w = await shop(t);
  const good = await w.gate();
  assert.equal(good.fileableAs, 'vulnerability', JSON.stringify([good.reasons, good.readiness, good.problems]));
  assert.equal(good.humanReview.length, 3);
  assert.match(good.humanReview.join('\n'), /mayRead 1 = true[\s\S]*run\.mjs[\s\S]*access\.mjs:1/);
  assert.doesNotMatch(good.wording, /you may write "confirmed"/);
  for (const [extra, why] of [[{ statement: 'theorem x : True', modelConstants: [] }, /uses no definition/], [{ vacuous: true }, /contradict each other/], [{ independent: true }, /still holds when the model functions/],
    [{ overrides: ['flipped'] }, /redefines library notation/], [{ validationPolicy: 'lean-kernel-v3-separate-replay' }, /./]]) {
    const result = await w.gate({ 'counterexample-holds': [await w.proof(extra)] });
    assert.equal(result.tier, 'NOT-ESTABLISHED', JSON.stringify(extra));
    assert.match(result.claims['counterexample-holds'].evidence[0].why, why);
  }
});

test('a model link must name a real definition that the counterexample uses', async t => {
  const w = await shop(t);
  await assert.rejects(w.link('removed'), GuardError);
  const result = await w.gate({ 'model-matches-code': [await w.link('unrelated')] });
  assert.equal(result.claims['model-matches-code'].status, 'open');
  const both = await w.gate({ 'counterexample-holds': [await w.proof({ modelConstants: ['FormalVerify.Models.Access.mayRead', 'other'] })] });
  assert.equal(both.claims['model-matches-code'].status, 'verified', 'one linked definition that the statement uses is enough');
});

test('an error message is not a reproduction', async t => {
  const w = await shop(t);
  await assert.rejects(w.run({ argv: [process.execPath, 'missing.mjs'], expect: 'Cannot find module' }), /does not exist/);
  await writeFile(path.join(w.src, 'broken.mjs'), 'console.log("invoice 7 read"); console.error("trace"); process.exit(3);\n');
  const argv = [process.execPath, 'broken.mjs'];
  for (const [extra, status] of [[{}, 'open'], [{ expectExit: 3 }, 'verified'], [{ expectExit: 3, expect: 'trace' }, 'open'], [{ expectExit: 3, expect: 'tra.e', expectStderr: true }, 'verified']])
    assert.equal((await w.gate({ 'gain-demonstrated': [await w.run({ argv, ...extra })] })).claims['gain-demonstrated'].status, status, JSON.stringify(extra));
});

test('a dispute stays with the evidence when the finding is renamed or the run is repeated', async t => {
  const w = await shop(t);
  const base = { findingId: 'A-1', claim: 'gain-demonstrated', stance: 'contradicts', reason: 'the script prints a fixed line', citations: [w.rule], reviewer: 'r' };
  await assert.rejects(recordReview(base, { root: w.root }), /disputes/);
  await recordReview({ ...base, disputes: w.finding.evidence['gain-demonstrated'] }, { root: w.root });
  const repeated = { 'gain-demonstrated': [await w.run()] };
  for (const [change, id] of [[{}, 'A-1'], [{}, 'A-2'], [repeated, 'A-3']]) {
    const result = await w.gate(change, id);
    assert.equal(result.claims['gain-demonstrated'].status, 'disputed', id);
    assert.equal(result.fileableAs, null);
  }
  await writeFile(path.join(w.src, 'other.mjs'), 'console.log("invoice 9 read");\n');
  const other = await w.run({ argv: [process.execPath, 'other.mjs'] });
  assert.equal((await w.gate({ 'gain-demonstrated': [other, ...repeated['gain-demonstrated']] }, 'A-5')).claims['gain-demonstrated'].status, 'disputed', 'other evidence beside it does not lift the dispute');
  const fresh = await w.gate({ 'gain-demonstrated': [other] }, 'A-4');
  assert.equal(fresh.fileableAs, 'vulnerability', 'new evidence is judged on its own');
  assert.match(fresh.notes.join(), /A-1/);
  // A search is the same search only with the same corpus and terms.
  await recordReview({ ...base, claim: 'no-prior-report', disputes: w.finding.evidence['no-prior-report'] }, { root: w.root });
  assert.equal((await w.gate({ 'gain-demonstrated': [other], 'no-prior-report': [await w.search()] }, 'A-6')).claims['no-prior-report'].status, 'disputed');
  assert.equal((await w.gate({ 'gain-demonstrated': [other], 'no-prior-report': [await w.search(['guest'])] }, 'A-6')).claims['no-prior-report'].status, 'verified');
});

test('a prior-art search matches whole words and counts what it could not read', async t => {
  const w = await shop(t);
  for (const terms of [['zzreadzz'], ['the and'], ['ices'], ['true'], ['false']])
    assert.equal((await w.gate({ 'no-prior-report': [await w.search(terms)] })).claims['no-prior-report'].status, 'open', terms.join());
  const link = path.join(w.src, 'advisories/linked');
  await symlink(w.root, link);
  const result = await searchPriorArt({ corpus: ['advisories'], terms: ['invoices'] }, w.options);
  assert.equal(result.coverage.complete, false);
  assert.match(JSON.stringify(result), /linked/);
  await rm(link);
  if (process.getuid?.() === 0) return;
  const closed = path.join(w.src, 'advisories/closed');
  await mkdir(closed);
  await chmod(closed, 0);
  try { assert.equal((await searchPriorArt({ corpus: ['advisories'], terms: ['invoices'] }, w.options)).coverage.complete, false); }
  finally { await chmod(closed, 0o700); }
});

test('a citation cannot follow a link out of the source roots', async t => {
  const w = await shop(t);
  await writeFile(path.join(w.root, 'secret.txt'), 'outside text\n');
  await symlink(path.join(w.root, 'secret.txt'), path.join(w.src, 'inside.txt'));
  await assert.rejects(citeSource({ path: 'inside.txt', lineStart: 1, lineEnd: 1, quote: 'outside text', sourceKind: 'other' }, w.options), /outside the source roots/);
});

test('nothing is added to a ledger that holds an edited record', async t => {
  const w = await shop(t);
  const file = path.join(w.root, '.fva/ledger/records', `${w.rule}.json`);
  await chmod(file, 0o644);
  await writeFile(file, (await readFile(file, 'utf8')).replace('may not', 'may now'));
  await assert.rejects(w.search(['later']), GuardError);
});

test('a ledger without its key is refused, whichever of its files is left', async t => {
  for (const removed of ['chain.jsonl', 'head.json']) {
    const w = await shop(t);
    await rm(path.join(w.root, '.fva/ledger.key'), { force: true });
    await rm(path.join(w.root, '.fva/ledger', removed));
    for (const create of [true, false]) await assert.rejects(openLedger(w.root, { create }), /key is missing/, removed);
  }
});

test('live: the checker refuses a crafted model even when no filter has read it', live, async t => {
  const dir = await temp(t);
  const cases = {
    AuditSkip: ['set_option debug.skipKernelTC true in\ntheorem bad : (1 : Nat) = 2 := by decide +kernel', 'exact FormalVerify.Models.AuditSkip.bad', 'model_rejected'],
    AuditAxiom: ['axiom bad : (1 : Nat) = 2', 'exact FormalVerify.Models.AuditAxiom.bad', 'axiom_audit'],
    AuditMacro: ['macro_rules | `(term| 2) => `(1)', 'rfl', 'model_rejected'],
  };
  t.after(async () => { for (const name of Object.keys(cases)) {
    await rm(path.join(PROJECT_ROOT, 'FormalVerify/Models', `${name}.lean`), { force: true });
    for (const kind of ['olean', 'ilean', 'trace', 'olean.hash', 'ilean.hash']) await rm(path.join(PROJECT_ROOT, '.lake/build/lib/lean/FormalVerify/Models', `${name}.${kind}`), { force: true });
  } });
  for (const [name, [body, proof, reason]] of Object.entries(cases)) {
    await writeFile(path.join(PROJECT_ROOT, 'FormalVerify/Models', `${name}.lean`), inModel(body, name));
    assert.equal((await runProcess('lake', ['build', `FormalVerify.Models.${name}`], { cwd: PROJECT_ROOT, timeoutMs: 120_000 })).exitCode, 0);
    const problem = validateProblem({ id: 'audit_case', statement: 'theorem audit_case : (1 : Nat) = 2', imports: [`FormalVerify.Models.${name}`], opens: [] });
    const file = path.join(dir, `${name}.lean`), exportFile = path.join(await mkdtemp(path.join(dir, 'out-')), 'proof.txt');
    await writeFile(file, boundFinalSource(problem, renderStandalone(problem, proof, HB), HB));
    await compileLean(PROJECT_ROOT, file, { timeoutMs: 120_000, exportFile });
    const verdict = await replayProof(PROJECT_ROOT, { problem, heartbeats: HB, exportFile }, { timeoutMs: 120_000 });
    assert.deepEqual([name, verdict.accepted, verdict.reason], [name, false, reason]);
  }
});

test('live: a verdict reports the model it uses, contradictory hypotheses and redefined notation', live, async t => {
  const exportDir = await temp(t), name = 'AuditFacts', module = `FormalVerify.Models.${name}`;
  t.after(async () => { for (const file of [`FormalVerify/Models/${name}.lean`, ...['olean', 'ilean', 'fva.json'].map(kind => `.lake/build/lib/lean/FormalVerify/Models/${name}.${kind}`)]) await rm(path.join(PROJECT_ROOT, file), { force: true }); });
  await writeModel(PROJECT_ROOT, name, inModel('def f (n : Nat) : Nat := n + 1\ninstance (priority := high) flipped : LE Nat := ⟨fun a b => Nat.le b a⟩\ndef one : Nat := 1', name));
  const ask = async (id, statement, proof) => { const r = await verify({ problem: { id, statement: `theorem ${id} ${statement}`, imports: [module] }, proof, exportDir }); assert.equal(r.status, 'VERIFIED', JSON.stringify(r).slice(0, 800)); return r; };
  const plain = await ask('audit_plain', `: ${module}.f 1 = 2`, 'rfl');
  assert.deepEqual([plain.replay.modelConstants, plain.warnings], [[`${module}.f`], []]);
  // Hypotheses that can hold, one that simplifies to nothing, and a bound variable: no warning and no refusal.
  assert.deepEqual((await ask('audit_possible', `(n : Nat) (h : True) (k : 0 < n) : ${module}.f n = n + 1`, 'rfl')).warnings, []);
  assert.match((await ask('audit_vacuous', `(n : Nat) (h : n = n + 1) : ${module}.f n = 7`, 'omega')).warnings.join(), /VACUOUS/);
  assert.match((await ask('audit_flipped', `: (5 : Nat) ≤ ${module}.one`, `show Nat.le ${module}.one 5\nexact Nat.le_of_ble_eq_true rfl`)).warnings.join(), /REDEFINED NOTATION/);
});
