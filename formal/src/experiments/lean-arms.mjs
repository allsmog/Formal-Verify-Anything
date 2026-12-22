// Proposer arms for the paired search experiment (FVA-043).
//
// Every arm is an ordinary engine proposer passed to the unchanged
// solveTheorem, so sublemma, sibling, backtracking, budget and final
// admission semantics are the engine's own. Arms differ only in proposal
// order and source:
//   current  the existing deterministicProposer, unchanged
//   prefix   the first k deterministic proposals for a node state, then
//            optional proposals from an injected model proposer
// Modifiers: `+lint` enables one recognized-lint repair (FVA-044) and
// `+retrieval` appends dependency-scoped premise proposals (FVA-061) to the
// deterministic prefix. No live provider exists here; the offline model is a
// scripted fixture with declared token usage.
import { isDeepStrictEqual } from 'node:util';
import { deterministicProposer } from '../proposers.mjs';
import { premiseProposals } from './lean-retrieval.mjs';

export const ARM_BASES = Object.freeze(['current', 'prefix']);
export const ARM_MODIFIERS = Object.freeze(['lint', 'retrieval']);
/** Feedback carries at most the last eight pruned branches; a longer prefix could not be tracked. */
export const MAX_PREFIX_LENGTH = 8;
export const DEFAULT_PREFIX_LENGTH = 4;

export class ArmError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ArmError';
    this.code = code;
  }
}

/** Parse `current`, `prefix`, `prefix+lint`, `prefix+retrieval+lint`, ... */
export function parseArm(spec) {
  if (typeof spec !== 'string' || !/^[a-z]+(?:\+[a-z]+)*$/u.test(spec)) throw new ArmError('invalid_arm', `Invalid arm: ${String(spec)}`);
  const [base, ...modifiers] = spec.split('+');
  if (!ARM_BASES.includes(base)) throw new ArmError('invalid_arm', `Unknown arm base: ${base}`);
  for (const modifier of modifiers) if (!ARM_MODIFIERS.includes(modifier)) throw new ArmError('invalid_arm', `Unknown arm modifier: ${modifier}`);
  if (new Set(modifiers).size !== modifiers.length) throw new ArmError('invalid_arm', `Repeated modifier in ${spec}`);
  if (base === 'current' && modifiers.includes('retrieval'))
    throw new ArmError('invalid_arm', 'Retrieval changes proposal order; use it with the prefix arm');
  const canonical = [base, ...ARM_MODIFIERS.filter(m => modifiers.includes(m))].join('+');
  return Object.freeze({ name: canonical, base, lintRetry: modifiers.includes('lint'), retrieval: modifiers.includes('retrieval') });
}

const sameProposal = (a, b) => isDeepStrictEqual(a, b);

/**
 * Short deterministic prefix, then optional model proposals.
 *
 * The engine calls a non-default proposer for up to maxProposalRounds rounds
 * per node visit and passes the node's pruned branches as feedback. The first
 * round returns the untried prefix (zero tokens). Once every prefix proposal
 * appears in feedback, the model is consulted. Without a model the proposer
 * returns no proposals, which ends the rounds for that visit.
 */
export function prefixProposer({ prefixLength = DEFAULT_PREFIX_LENGTH, model = null, retriever = null, base = deterministicProposer } = {}) {
  if (!Number.isSafeInteger(prefixLength) || prefixLength < 0 || prefixLength > MAX_PREFIX_LENGTH)
    throw new ArmError('invalid_prefix', `Prefix length must be an integer from 0 to ${MAX_PREFIX_LENGTH}`);
  if (model !== null && typeof model !== 'function') throw new ArmError('invalid_model', 'model must be a proposer function');
  const policy = `deterministic-prefix-${prefixLength}${retriever ? '+retrieval' : ''}${model ? `+${model.policy ?? 'model'}` : ''}`;
  const proposer = async request => {
    const baseResponse = await base(request);
    const prefix = baseResponse.proposals.slice(0, prefixLength);
    let metadata;
    if (retriever) {
      const retrieved = retriever.retrieve(request.goal);
      // The combined first round stays within the feedback window, so the
      // proposer can always tell when the deterministic part is exhausted.
      const extra = premiseProposals(retrieved.premiseIds).filter(p => !prefix.some(q => sameProposal(p, q)));
      prefix.push(...extra.slice(0, MAX_PREFIX_LENGTH - prefix.length));
      metadata = { retrieval: { premiseIds: retrieved.premiseIds, cost: retrieved.cost } };
    }
    const tried = (request.feedback ?? []).map(entry => entry.proposal);
    const untried = prefix.filter(p => !tried.some(q => sameProposal(p, q)));
    if (untried.length || !model) return { proposals: untried, modelTokens: 0, policy, ...(metadata ? { metadata } : {}) };
    const response = await model(request);
    return { ...response, policy, metadata: { ...(response?.metadata ?? {}), ...(metadata ?? {}), source: 'model' } };
  };
  proposer.policy = policy;
  return proposer;
}

/**
 * Offline scripted model. `script` maps a goal target to an ordered list of
 * rounds `{ proposals, modelTokens }`. The n-th consultation for a target
 * returns the n-th round; past the end it returns no proposals at zero cost.
 * Token counts are fixture declarations, not measurements of any provider.
 */
export function scriptedModelProposer(script, { policy = 'scripted-offline-model' } = {}) {
  if (script === null || typeof script !== 'object' || Array.isArray(script)) throw new ArmError('invalid_script', 'Script must be keyed by goal target');
  for (const [target, rounds] of Object.entries(script)) {
    if (!Array.isArray(rounds) || rounds.some(r => !r || !Array.isArray(r.proposals) || !Number.isSafeInteger(r.modelTokens) || r.modelTokens < 0))
      throw new ArmError('invalid_script', `Script rounds for ${target} need proposals and non-negative modelTokens`);
  }
  const consulted = new Map();
  const proposer = async request => {
    const target = request?.goal?.target;
    const n = consulted.get(target) ?? 0;
    consulted.set(target, n + 1);
    const round = Object.hasOwn(script, target) ? script[target][n] : undefined;
    if (!round) return { proposals: [], modelTokens: 0, policy, provider: 'offline-script' };
    return { proposals: structuredClone(round.proposals), modelTokens: round.modelTokens, policy, provider: 'offline-script' };
  };
  proposer.policy = policy;
  proposer.consulted = consulted;
  return proposer;
}

/** Build the engine proposer for one arm and task. `current` returns the exact default function. */
export function proposerForArm(arm, { prefixLength = DEFAULT_PREFIX_LENGTH, script = null, retriever = null } = {}) {
  if (arm.base === 'current') return deterministicProposer;
  const model = script ? scriptedModelProposer(script) : null;
  return prefixProposer({ prefixLength, model, retriever: arm.retrieval ? retriever : null });
}
