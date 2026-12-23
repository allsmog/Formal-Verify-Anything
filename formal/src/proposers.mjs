import { runProcess } from './compiler.mjs';

const simpleName = /^[A-Za-z_][A-Za-z0-9_']*$/;

/** One fixed, statement-independent proposal policy. Only Lean judges success. */
export function deterministicProposer(context) {
  const goal = context.goal;
  const proposals = [];
  if (goal.targetHead === 'forall') proposals.push({ tactic: 'intro' });
  if (['And', 'Iff'].includes(goal.targetHead)) proposals.push({ tactic: 'constructor' });
  for (const h of goal.hypotheses) {
    if (['And', 'Or', 'Exists'].includes(h.typeHead) && simpleName.test(h.name))
      proposals.push({ tactic: `cases ${h.name}` });
  }
  // Check alternatives separately. This emits only retained tactics in the
  // final proof and avoids unused/unreachable-alternative linter warnings.
  for (const tactic of ['assumption', 'rfl', 'simp_all', 'omega', 'norm_num at *', 'ring', 'linarith', 'nlinarith',
    'positivity', 'norm_cast at *', 'field_simp at *', 'ring_nf at *', 'aesop'])
    proposals.push({ tactic });
  if (goal.targetHead === 'Or') proposals.push({ tactic: 'left' }, { tactic: 'right' });
  for (const h of goal.hypotheses) {
    if (['Nat', 'List'].includes(h.typeHead) && simpleName.test(h.name))
      proposals.push({ tactic: `induction ${h.name}` });
  }
  return { proposals, modelTokens: 0, policy: 'deterministic-v2' };
}
deterministicProposer.policy = 'deterministic-v2';
deterministicProposer.fixed = true;

const leanName = /^[A-Za-z_][A-Za-z0-9_']*(?:\.[A-Za-z_][A-Za-z0-9_']*)*$/;

/**
 * The same policy for a goal about a model, which no tactic above can unfold. It
 * tries `grind` with the model's definitions, and `decide`, before the fixed list.
 * Both work through binders, so one attempt at the start covers a chain of `intro`.
 */
export function modelProposer(definitions) {
  const unfold = definitions.filter(name => leanName.test(name));
  let started = false;
  const propose = context => {
    const { goal } = context;
    const first = !started;
    started = true;
    const extra = [];
    if (first || goal.targetHead !== 'forall') {
      if (unfold.length) extra.push({ tactic: `grind [${unfold.join(', ')}]` });
      if (!goal.hypotheses.length) extra.push({ tactic: 'decide' });
    }
    return { proposals: [...extra, ...deterministicProposer(context).proposals], modelTokens: 0, policy: propose.policy };
  };
  propose.policy = 'deterministic-model-v1';
  propose.fixed = true;
  return propose;
}

/** Optional trusted local JSON-lines proposer; command is an argv array, never a shell. */
export function commandProposer(argv, { timeoutMs = 30000, maxOutputBytes = 65536 } = {}) {
  if (!Array.isArray(argv) || !argv.length || argv.some(x => typeof x !== 'string'))
    throw new TypeError('Proposer command must be a nonempty argv array');
  return async context => {
    const result = await runProcess(argv[0], argv.slice(1), {
      timeoutMs: Math.min(timeoutMs, context.budget.remainingMs), maxOutputBytes,
      input: JSON.stringify(context) + '\n',
    });
    if (result.exitCode !== 0 || result.timedOut || result.launchError || result.truncated)
      throw new Error(`External proposer ${result.launchError ? `did not start: ${result.launchError}` : result.timedOut ? 'ran out of time'
        : result.truncated ? 'printed too much' : `exited with ${result.exitCode ?? result.signal}`}${result.stderr.trim() ? `: ${result.stderr.trim().slice(-500)}` : ''}`);
    let response;
    try { response = JSON.parse(result.stdout); }
    catch (error) { throw new Error(`External proposer did not print one JSON object: ${error.message}`); }
    if (!Array.isArray(response.proposals) || !Number.isSafeInteger(response.modelTokens) || response.modelTokens < 0)
      throw new Error('Proposer must return proposals and measured modelTokens');
    return response;
  };
}
