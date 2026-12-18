// FVA-021 one-byte edit control: change the Rust return alone and reject old evidence.
// Order matters: staleness is decided before any fresh result is consulted.
// A fresh result can never certify zero on the changed return.

import { checkEditVariant } from '../../../formal/src/providers/anneal/plan.mjs';
import { parseStrictJson, safeText } from '../../../formal/src/providers/anneal/json.mjs';

const digestsOf = (inputs) => Object.fromEntries((inputs ?? []).map((x) => [x.name, x.sha256]));

// At the scalar pin, Lean reports a pair of diagnostics during the audit.
// An exit code, a missing tool and an unrelated type error are inconclusive.
function matchesScalarAudit(result) {
  if (result.phase !== 'audit' || result.schema_version !== 3 ||
      !Array.isArray(result.taint_reasons) || result.taint_reasons.length ||
      typeof result.detail !== 'string' || result.detail.length > 16384) return false;
  const lines = result.detail.trim().split('\n');
  if (lines.length !== 3 || lines.shift() !== 'Lean exited with status 1: stdout:') return false;
  try {
    const diagnostics = lines.map(line => parseStrictJson(line));
    const matches = (d, line, column) => d.severity === 'error' &&
      typeof d.fileName === 'string' && d.fileName.endsWith('/Proof.lean') &&
      d.pos?.line === line && d.pos?.column === column && typeof d.data === 'string';
    const [claim, value] = diagnostics;
    return matches(claim, 20, 56) && matches(value, 18, 8) &&
      claim.fileName === value.fileName && claim.data.startsWith('Type mismatch') &&
      claim.data.includes('execProg (entryProgForBody Captured.program 0)') &&
      claim.data.endsWith('outcome = Spec.expectedReturn') &&
      value.data.startsWith('Not a definitional equality:') &&
      value.data.includes('TerminalOut.returned') && value.data.includes('BitVec.ofNat 128 1)') &&
      value.data.trimEnd().endsWith('Spec.expectedReturn');
  } catch { return false; }
}

export function evaluateEditControl({ base, variant, oldEvidence, freshResult, behavior } = {}) {
  const steps = [];
  const issues = [];

  // 1. Variant shape: only lib.rs changed, to the reviewed digest.
  const shape = checkEditVariant(base, variant);
  steps.push('variant-shape');
  if (!shape.ok) issues.push(...shape.issues);

  // 2. Staleness first.
  steps.push('stale-check');
  const current = digestsOf(variant);
  const original = digestsOf(base);
  const subject = oldEvidence?.subject ?? {};
  const changed = Object.keys(current).filter((k) => subject[k] !== current[k]);
  const stale = changed.length > 0;
  const priorMatches = Object.keys(subject).length === Object.keys(original).length &&
    Object.keys(original).every(k => original[k] === subject[k]);
  if (oldEvidence && !priorMatches) issues.push('old evidence does not name exactly the original inputs');
  if (!oldEvidence) issues.push('no prior evidence supplied to prove staleness');
  else if (!stale) issues.push('old evidence was not detected as stale for the variant');

  // 3. Proof control on the variant.
  steps.push('proof-control');
  let proofControl;
  let certifiesZeroOnVariant = false;
  if (!freshResult) {
    proofControl = 'missing';
  } else if (freshResult.status === 'selected_unit_verified' || freshResult.status === 'verified') {
    proofControl = 'failed';
    certifiesZeroOnVariant = true;
    issues.push('variant was reported verified against the zero claim');
  } else if (freshResult.status === 'proof_failed' && (matchesScalarAudit(freshResult)
    || (freshResult.phase === 'proof' && typeof freshResult.detail === 'string'
      && /(return|Expected\.claim|zero)/i.test(freshResult.detail)))) {
    proofControl = 'consistent';
  } else {
    proofControl = 'inconclusive';
    issues.push(`variant failure not attributable to the return obligation (${safeText(freshResult.status)}/${safeText(freshResult.phase)})`);
  }

  // 4. Behavior control from a separate reviewed harness.
  steps.push('behavior-control');
  const ok = (r, expect) => r?.compiled === true && r?.captured === true && r?.observed === expect;
  let behaviorControl;
  if (!behavior?.base || !behavior?.variant) behaviorControl = 'incomplete';
  else if (ok(behavior.base, '0') && ok(behavior.variant, '1')) behaviorControl = 'complete';
  else if (behavior.base.compiled && behavior.variant.compiled && behavior.base.captured && behavior.variant.captured) behaviorControl = 'unexpected';
  else behaviorControl = 'incomplete';
  if (behaviorControl !== 'complete') issues.push(`behavior control ${behaviorControl}`);

  let control;
  if (certifiesZeroOnVariant || proofControl === 'failed' || behaviorControl === 'unexpected' || (oldEvidence && !stale)) control = 'failed';
  else if (shape.ok && priorMatches && stale && proofControl === 'consistent' && behaviorControl === 'complete') control = 'expected-rejection-observed';
  else control = 'incomplete';

  return { control, stale, changedInputs: changed, proofControl, behaviorControl, certifiesZeroOnVariant, steps, issues, promotable: false };
}
