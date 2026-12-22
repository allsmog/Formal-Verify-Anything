// FVA-014: the mutation harness keeps killed, survived, equivalent, timed-out and
// harness-error results apart, and only excuses a survivor with a reason.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { classify, documentedEquivalence, isDiagnosticLiteral, literalMask, mutants } from '../scripts/mutate-gate.mjs';

const claimsFile = fileURLToPath(new URL('../src/claims.mjs', import.meta.url));
const at = (line, token, from = 0) => [line, line.indexOf(token, from), token.length];

test('only text inside an error message counts as a diagnostic literal', () => {
  const message = "  if (typeof attacker.isOperator !== 'boolean') throw new GuardError('finding.attacker.isOperator must be true or false');";
  assert.equal(isDiagnosticLiteral(...at(message, 'true')), true);
  assert.equal(isDiagnosticLiteral(...at(message, 'false')), true);
  assert.equal(isDiagnosticLiteral(...at(message, '!==')), false);
  const guard = "  if (!input || typeof input !== 'object' || input.schemaVersion !== FINDING_V2) throw new GuardError('finding.schemaVersion must be 2');";
  assert.equal(isDiagnosticLiteral(...at(guard, '||')), false);
  const template = '  throw new GuardError(`flag ${a === true} is true`);';
  assert.equal(isDiagnosticLiteral(...at(template, '===')), false, 'code inside a substitution is not literal');
  assert.equal(isDiagnosticLiteral(...at(template, 'true')), false);
  assert.equal(isDiagnosticLiteral(...at(template, 'true', template.indexOf('is '))), true);
  assert.equal(isDiagnosticLiteral(...at("  const mode = 'true';", 'true')), false, 'a value literal is not a message');
  assert.equal(literalMask('  const open = `text ${'), null, 'a line that does not end in code is never classified');
  assert.equal(isDiagnosticLiteral(...at("  throw new GuardError('a' + (x === true));", 'true')), false);
});

test('the claims.mjs mutants are classified as expected', async () => {
  const source = await readFile(claimsFile, 'utf8');
  const all = mutants(source, 'claims.mjs');
  const onLine = needle => all.filter(m => m.fullText.includes(needle));
  const operatorCheck = onLine('finding.attacker.isOperator must be true or false');
  assert.deepEqual(operatorCheck.filter(m => m.diagnosticLiteral).map(m => `${m.from}->${m.to}`).sort(), ['false->true', 'true->false']);
  assert.ok(operatorCheck.some(m => m.from === '!==' && !m.diagnosticLiteral));
  const versionCheck = onLine('finding.schemaVersion must be 2');
  assert.ok(versionCheck.length > 0);
  assert.ok(versionCheck.every(m => !m.diagnosticLiteral), 'the schema guard has only semantic mutants');
});

test('dispositions are distinct and only explained survivors are equivalent', () => {
  const mutant = { file: 'ledger.mjs', line: 9, column: 5, from: 'true', to: 'false', fullText: 'x = true;', diagnosticLiteral: false };
  const ok = { code: 0, timedOut: false, error: null };
  assert.equal(classify(mutant, { code: 1, timedOut: false, error: null }, []).disposition, 'killed');
  assert.equal(classify(mutant, { code: null, timedOut: true, error: null }, []).disposition, 'timed-out');
  assert.equal(classify(mutant, { code: null, timedOut: false, error: 'spawn ENOENT' }, []).disposition, 'harness-error');
  assert.equal(classify(mutant, ok, []).disposition, 'survived');
  assert.equal(classify({ ...mutant, diagnosticLiteral: true }, ok, []).disposition, 'equivalent');
  const entry = { file: 'ledger.mjs', text: 'x = true;', from: 'true', to: 'false', reason: 'no test can observe this flag because of a written argument' };
  assert.equal(classify(mutant, ok, [entry]).disposition, 'equivalent');
  assert.equal(documentedEquivalence(mutant, [{ ...entry, text: 'x = true; // edited' }]), null, 'a stale entry excuses nothing');
  assert.equal(documentedEquivalence(mutant, [{ ...entry, reason: 'short' }]), null, 'an entry needs a real reason');
  assert.equal(documentedEquivalence(mutant, [{ ...entry, column: 6 }]), null);
  // A killed or timed-out result is never rewritten as equivalent.
  assert.equal(classify({ ...mutant, diagnosticLiteral: true }, { code: null, timedOut: true, error: null }, [entry]).disposition, 'timed-out');
});

test('the equivalence registry has the expected schema', async () => {
  const doc = JSON.parse(await readFile(fileURLToPath(new URL('../scripts/mutation-equivalents.json', import.meta.url)), 'utf8'));
  assert.equal(doc.schema, 'fva.mutation-equivalents/1');
  assert.ok(Array.isArray(doc.entries));
  for (const entry of doc.entries) assert.ok(typeof entry.reason === 'string' && entry.reason.trim().length >= 20);
});
