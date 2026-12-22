import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { exportTla, readBackExport, verifyExportSurvival } from '../src/experiments/finite/tla-export.mjs';
import { retryModel, safety, liveness } from '../src/experiments/finite/fixtures.mjs';

const sha = (text) => createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
const fairModel = () => retryModel({ fairness: [{ action: 'deliver', kind: 'weak' }] });
const filteredModel = () => retryModel({ dedup: 'volatile', filter: { maxApplied: 2 } });

test('liveness export carries fairness, constants and the temporal property', () => {
  const out = exportTla(fairModel(), liveness(1));
  assert.match(out.tla, /^---- MODULE FvaRetry ----\n/);
  assert.match(out.tla, /\nFairness == WF_vars\(Deliver\)\n/);
  assert.match(out.tla, /\nSpec == Init \/\\ \[\]\[Next\]_vars \/\\ Fairness\n/);
  assert.match(out.tla, /\nProgress == <>\(applied >= GoalMin\)\n/);
  assert.match(out.tla, /\n====\n$/);
  assert.match(out.cfg, /\n {2}Durable = TRUE\n {2}GoalMin = 1\nSPECIFICATION Spec\nPROPERTY Progress\nCHECK_DEADLOCK FALSE\n$/);
  assert.doesNotMatch(out.cfg, /CONSTRAINT/);
  assert.deepEqual(out.manifest.fairness, [{ action: 'deliver', kind: 'weak' }]);
  assert.equal(out.manifest.nativeRun, 'not-run');
  assert.equal(out.manifest.tlaSha256, sha(out.tla));
  assert.equal(out.manifest.cfgSha256, sha(out.cfg));
  assert.doesNotMatch(out.tla + out.cfg, /[^\x0a\x20-\x7e]/, 'exports are printable ASCII');
});

test('safety export carries the state filter as a TLC constraint', () => {
  const out = exportTla(filteredModel(), safety(3));
  assert.match(out.cfg, /\n {2}Durable = FALSE\n {2}FilterMax = 2\n {2}SafetyMax = 3\n/);
  assert.match(out.cfg, /\nCONSTRAINT StateFilter\nINVARIANT Safety\n/);
  assert.match(out.tla, /\nStateFilter == applied <= FilterMax\n/);
  assert.match(out.tla, /\nFairness == TRUE\n/);
  assert.deepEqual(out.manifest.filter, { maxApplied: 2 });
});

test('export is deterministic and round-trips through the strict reader', () => {
  for (const [model, property] of [[fairModel(), liveness(1)], [filteredModel(), safety(3)],
    [retryModel({ fairness: [{ action: 'restart', kind: 'strong' }, { action: 'deliver', kind: 'weak' }], checkDeadlock: true }), liveness(1)]]) {
    const first = exportTla(model, property);
    assert.deepEqual(exportTla(structuredClone(model), structuredClone(property)), first);
    const back = readBackExport(first);
    assert.equal(back.textMatches, true);
    const verdict = verifyExportSurvival(model, property, first);
    assert.equal(verdict.ok, true, verdict.problems.join(','));
    assert.deepEqual(verdict.survived.filter, model.filter);
    assert.equal(verdict.survived.checkDeadlock, model.checkDeadlock);
  }
});

test('changed or removed fairness is detected', () => {
  const model = fairModel();
  const property = liveness(1);
  const out = exportTla(model, property);
  const strong = verifyExportSurvival(model, property, { ...out, tla: out.tla.replace('WF_vars(Deliver)', 'SF_vars(Deliver)') });
  assert.equal(strong.ok, false);
  assert.ok(strong.problems.includes('FAIRNESS_CHANGED'));
  assert.ok(strong.problems.includes('TEXT_MISMATCH'));

  const dropped = verifyExportSurvival(model, property, { ...out, tla: out.tla.replace('Fairness == WF_vars(Deliver)', 'Fairness == TRUE') });
  assert.ok(dropped.problems.includes('FAIRNESS_CHANGED'));

  const missing = verifyExportSurvival(model, property, { ...out, tla: out.tla.replace('Fairness == WF_vars(Deliver)\n', '') });
  assert.deepEqual(missing.problems, ['FAIRNESS_MISSING']);

  const foreign = verifyExportSurvival(model, property, { ...out, tla: out.tla.replace('WF_vars(Deliver)', 'WF_vars(Next)') });
  assert.deepEqual(foreign.problems, ['FAIRNESS_UNRECOGNIZED']);
});

test('a lost or partial state filter is detected', () => {
  const model = filteredModel();
  const property = safety(3);
  const out = exportTla(model, property);
  const noConstraint = verifyExportSurvival(model, property, { ...out, cfg: out.cfg.replace('CONSTRAINT StateFilter\n', '') });
  assert.deepEqual(noConstraint.problems, ['FILTER_INCONSISTENT']);

  const stripped = verifyExportSurvival(model, property, {
    ...out, cfg: out.cfg.replace('CONSTRAINT StateFilter\n', '').replace('  FilterMax = 2\n', ''),
  });
  assert.ok(stripped.problems.includes('FILTER_CHANGED'));
  assert.ok(stripped.problems.includes('TEXT_MISMATCH'));

  const widened = verifyExportSurvival(model, property, { ...out, cfg: out.cfg.replace('FilterMax = 2', 'FilterMax = 9') });
  assert.ok(widened.problems.includes('FILTER_CHANGED'));
});

test('edited actions, options, properties and unknown directives are detected', () => {
  const model = filteredModel();
  const property = safety(3);
  const out = exportTla(model, property);
  const restart = verifyExportSurvival(model, property, { ...out, tla: out.tla.replace("ELSE (seen' = FALSE /\\ UNCHANGED applied)", 'ELSE UNCHANGED vars') });
  assert.deepEqual(restart.problems, ['TEXT_MISMATCH']);

  const deadlock = verifyExportSurvival(model, property, { ...out, cfg: out.cfg.replace('CHECK_DEADLOCK FALSE', 'CHECK_DEADLOCK TRUE') });
  assert.ok(deadlock.problems.includes('DEADLOCK_OPTION_CHANGED'));

  const bound = verifyExportSurvival(model, property, { ...out, cfg: out.cfg.replace('SafetyMax = 3', 'SafetyMax = 4') });
  assert.ok(bound.problems.includes('PROPERTY_CHANGED'));

  const symmetry = verifyExportSurvival(model, property, { ...out, cfg: `${out.cfg}SYMMETRY Perms\n` });
  assert.deepEqual(symmetry.problems, ['UNRECOGNIZED_CONFIG_LINE']);

  const durable = verifyExportSurvival(model, property, { ...out, cfg: out.cfg.replace('Durable = FALSE', 'Durable = TRUE') });
  assert.ok(durable.problems.includes('DEDUP_CHANGED'));

  const both = verifyExportSurvival(model, property, { ...out, cfg: out.cfg.replace('INVARIANT Safety\n', 'INVARIANT Safety\nPROPERTY Progress\n') });
  assert.deepEqual(both.problems, ['PROPERTY_INCONSISTENT']);

  assert.deepEqual(verifyExportSurvival(model, property, null).problems, ['INVALID_EXPORT']);
});
