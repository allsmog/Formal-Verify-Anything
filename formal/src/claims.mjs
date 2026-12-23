import { FINAL_VALIDATION_POLICY } from './compiler.mjs';
import { GuardError } from './guard.mjs';
import { atLeast } from './evidence.mjs';
import { GAINS } from './witness.mjs';

// The filing gate, schema version 2. A finding cites evidence IDs; the gate reads
// the sealed records from the ledger and decides. Requirements are constants here,
// never fields of the finding, so an agent cannot lower them. An agent's own
// assertion can block a claim (a review that contradicts it) but never satisfy one.

export const FINDING_V2 = 2;

export const CLAIMS = Object.freeze([
  'counterexample-holds', 'model-matches-code', 'wrong-decision-reproduced', 'claim-is-the-vendors',
  'attacker-below-baseline', 'gain-demonstrated', 'config-supported', 'no-prior-report',
]);

export const CONTROLLERS = Object.freeze(['attacker', 'default', 'license', 'normal-use', 'operator', 'admin']);
const VENDOR_SOURCE_KINDS = ['vendor-advisory', 'vendor-docs', 'code-comment', 'test'];

// Programs that print what they are given. Their output shows nothing about the target.
const OUTPUT_ONLY = new Set(['echo', 'printf', 'cat', 'yes', 'head', 'tail', 'tee']);

/**
 * Why a run cannot show the claimed result, or null. This catches a careless or
 * lazy reproduction. A script that prints a fixed string still passes, which is why
 * a review can dispute a run and why a person reads the recorded command.
 */
function emptyRun({ argv, expect }) {
  if (OUTPUT_ONLY.has(argv[0].split(/[\\/]/u).at(-1).replace(/\.exe$/iu, ''))) return `the command ${argv[0]} only prints its input`;
  const expected = new RegExp(expect, 'mu');
  if (expected.test('')) return 'the expected pattern also matches empty output';
  if (argv.some(arg => expected.test(arg)) || expected.test(argv.join(' '))) return 'the command line already contains the expected output';
  return null;
}

// Whole words that carry meaning. A plural counts as its singular.
const COMMON = new Set(('the and for are but not you all any can had her was one our out has his how its may new now old see two way who did get let put say she too use ' +
  'about above after again against also another because been before being below between both cannot could does during each from ' +
  'have having here into itself more most only other over same should some such than that their them then there these they this those through under until ' +
  'user users value very what when where which while will with without would your code file test tests function return true false null none').split(' '));
const words = value => new Set((String(value).toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []).filter(word => !COMMON.has(word)).map(word => word.replace(/(?<!s)s$/u, '')));

// A record without an exit rule was sealed before one existed, when an error message could pass as a result.
const reproduced = p => p.matched === true && !p.timedOut && Number.isSafeInteger(p.expectExit) && p.exitCode === p.expectExit;

/** What a record is about, without the parts that differ between two runs. A dispute covers every record with the same subject. */
function subject({ predicateType, payload: p }) {
  const about = predicateType === 'fva.proof' ? [p.statementHash ?? p.statement, (p.models ?? []).map(m => m.sha256)]
    : predicateType === 'fva.reproduction' ? [p.argv, p.expect, p.target?.sha256]
    : predicateType === 'fva.prior-art' ? [p.corpusSha256, p.terms]
    : [p.fileSha256, p.lineStart, p.lineEnd, p.model, p.definition, p.modelSha256];
  return JSON.stringify([predicateType, about]);
}

// What qualifies as support for each claim. `positive` reads the record's own
// result, so a run that did not match or a proof that was rejected never counts.
const REQUIREMENTS = Object.freeze({
  'counterexample-holds': { predicates: ['fva.proof'], confidence: 'inferred',
    // Records sealed under an earlier policy trusted the proof's own process or the model's compiled file.
    positive: r => r.payload.status === 'VERIFIED' && r.payload.role === 'counterexample' && r.payload.validationPolicy === FINAL_VALIDATION_POLICY,
    // A theorem such as `True` is verified too. It must say something about the model, in the notation it shows.
    extra: r => !r.payload.modelConstants?.length ? 'its statement uses no definition of the model, so it says nothing about the code'
      : r.payload.vacuous ? 'its hypotheses contradict each other, so it holds for any conclusion'
      : r.payload.independent ? 'it still holds when the model functions in it are replaced by any others, so it says nothing about the code'
      : r.payload.overrides?.length ? `the model redefines library notation that the statement uses (${r.payload.overrides.join(', ')})` : null },
  'model-matches-code': { predicates: ['fva.model-fidelity'], confidence: 'derived', positive: r => r.payload.matched === true },
  'wrong-decision-reproduced': { predicates: ['fva.reproduction'], confidence: 'observed',
    positive: r => reproduced(r.payload) },
  'claim-is-the-vendors': { predicates: ['fva.source-citation'], confidence: 'derived',
    positive: r => r.payload.matched === true && VENDOR_SOURCE_KINDS.includes(r.payload.sourceKind) },
  'attacker-below-baseline': { predicates: ['fva.source-citation'], confidence: 'derived', positive: r => r.payload.matched === true },
  'gain-demonstrated': { predicates: ['fva.reproduction'], confidence: 'observed',
    positive: (r, f) => reproduced(r.payload) && r.payload.decision === 'gain' && r.payload.gain === f.gain },
  'config-supported': { predicates: ['fva.source-citation'], confidence: 'derived', positive: r => r.payload.matched === true },
  'no-prior-report': { predicates: ['fva.prior-art'], confidence: 'derived', positive: r => r.coverage?.complete === true },
});

const text = (value, field) => {
  if (typeof value !== 'string' || !value.trim()) throw new GuardError(`finding.${field} must be a non-empty string`);
  return value.trim();
};
const ids = (value, field) => {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some(v => typeof v !== 'string' || !/^ev_[0-9a-f]{24}$/u.test(v)))
    throw new GuardError(`finding.${field} must be a list of evidence IDs (ev_ + 24 hex)`);
  return [...new Set(value)];
};

/** Check a version-2 finding's shape. It holds claims and evidence IDs, never inline evidence. */
export function validateFindingV2(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || input.schemaVersion !== FINDING_V2) throw new GuardError('finding.schemaVersion must be 2');
  const id = text(input.id, 'id');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(id)) throw new GuardError('finding.id must be 1-64 letters, digits, dot, underscore or hyphen');
  if (!GAINS.includes(input.gain)) throw new GuardError(`finding.gain must be one of: ${GAINS.join(', ')}`);
  if (!['vendor', 'prover'].includes(input.claimSource)) throw new GuardError('finding.claimSource must be vendor or prover');
  const attacker = input.attacker ?? {};
  if (typeof attacker.isOperator !== 'boolean') throw new GuardError('finding.attacker.isOperator must be true or false');
  const evidence = input.evidence ?? {};
  for (const key of Object.keys(evidence))
    if (!CLAIMS.includes(key) || key === 'config-supported') throw new GuardError(`finding.evidence.${key} is not a claim that takes evidence directly`);
  const preconditions = input.configuration?.preconditions ?? [];
  if (!Array.isArray(preconditions)) throw new GuardError('finding.configuration.preconditions must be a list');
  const matches = input.priorArt?.matches ?? [];
  if (!Array.isArray(matches)) throw new GuardError('finding.priorArt.matches must be a list');
  return {
    schemaVersion: FINDING_V2, id, title: text(input.title, 'title'), gain: input.gain, claimSource: input.claimSource,
    attacker: { role: text(attacker.role, 'attacker.role'), isOperator: attacker.isOperator,
      baseline: text(attacker.baseline, 'attacker.baseline'), gainBeyondBaseline: text(attacker.gainBeyondBaseline, 'attacker.gainBeyondBaseline') },
    evidence: Object.fromEntries(CLAIMS.filter(c => c !== 'config-supported').map(c => [c, ids(evidence[c], `evidence.${c}`)])),
    configuration: { preconditions: preconditions.map((p, i) => {
      if (!CONTROLLERS.includes(p?.controlledBy)) throw new GuardError(`finding.configuration.preconditions[${i}].controlledBy must be one of: ${CONTROLLERS.join(', ')}`);
      return { setting: text(p.setting, `configuration.preconditions[${i}].setting`), value: String(p.value ?? ''),
        controlledBy: p.controlledBy, evidence: ids(p.evidence, `configuration.preconditions[${i}].evidence`) };
    }) },
    priorArt: { matches: matches.map((m, i) => ({ evidence: ids([m?.evidence], `priorArt.matches[${i}].evidence`)[0],
      file: text(m?.file, `priorArt.matches[${i}].file`), line: Number(m?.line), note: String(m?.note ?? '') })) },
  };
}

/** What no tool can judge, in the words of the records, for the person who decides. */
function humanReview(proofs, runs, vendor) {
  const kept = list => [...new Map(list.filter(c => c.qualifies).map(c => [c.id, c.record.payload])).values()];
  return [
    ...kept(proofs).map(p => `Does this theorem describe the bug? ${p.statement}`),
    ...kept(runs).map(p => `Does this command exercise the real code? ${JSON.stringify(p.argv)} (in ${p.cwd}, expecting ${JSON.stringify(p.expect)})`),
    ...kept(vendor).map(p => `Did the vendor write this file? ${p.path}:${p.lineStart} "${p.quote}"`),
  ];
}

/**
 * Gate a version-2 finding against a ledger. Returns each claim's status, the tier
 * (what the finding is) and fileableAs (whether it is ready to report, and as what).
 */
export async function gateFindingV2(input, ledger) {
  const finding = validateFindingV2(input);
  const chain = await ledger.verify();
  const problems = chain.ok ? [] : chain.problems.map(p => `ledger: ${p}`);
  const cache = new Map();
  const load = async id => {
    if (!cache.has(id)) cache.set(id, await ledger.get(id));
    return cache.get(id);
  };

  // Find every review in the ledger aimed at this finding, cited or not: a finding cannot hide a dispute.
  // A dispute names the finding and the evidence, so a new finding ID or a repeated run does not lose it.
  const disputes = {};
  const elsewhere = new Set();
  const citedFor = claim => claim === 'config-supported' ? finding.configuration.preconditions.flatMap(p => p.evidence) : finding.evidence[claim];
  const subjects = async list => (await Promise.all(list.map(load))).filter(got => got.ok).map(got => subject(got.record));
  for (const entry of await ledger.entries()) {
    const got = await load(entry.evidenceId);
    if (!got.ok || got.record.predicateType !== 'fva.review' || got.record.stance !== 'contradicts') continue;
    const [findingId, claim] = String(got.record.claimRef ?? '').split('#');
    if (!CLAIMS.includes(claim)) continue;
    const disputed = await subjects(got.record.payload.disputes ?? []);
    if (findingId === finding.id || (await subjects(citedFor(claim))).some(s => disputed.includes(s))) (disputes[claim] ??= []).push(got.record.evidenceId);
    else elsewhere.add(findingId);
  }

  const assess = async (claim, evidenceIds, extra = () => null) => {
    const requirement = REQUIREMENTS[claim];
    const checked = [];
    for (const id of evidenceIds) {
      const got = await load(id);
      if (!got.ok) { problems.push(`${claim}: ${got.reason}`); checked.push({ id, qualifies: false, why: got.reason }); continue; }
      const r = got.record;
      const why = !requirement.predicates.includes(r.predicateType) ? `is ${r.predicateType}, needs ${requirement.predicates.join(' or ')}`
        : r.stance !== 'supports' ? 'does not support the claim'
        : !atLeast(r.confidence, requirement.confidence) ? `is ${r.confidence}, needs ${requirement.confidence}`
        : !requirement.positive(r, finding) ? 'does not show the claimed result'
        : requirement.extra?.(r) ?? extra(r);
      checked.push({ id, qualifies: !why, why: why ?? 'qualifies', record: r });
    }
    return checked;
  };

  const claims = {};
  const set = (claim, status, reason, evidence = []) => {
    if (disputes[claim]?.length) { status = 'disputed'; reason = `contradicted by review ${disputes[claim].join(', ')}`; }
    claims[claim] = { status, reason, evidence: evidence.map(({ record, ...rest }) => rest) };
  };
  const supported = (claim, checked, missing) => checked.some(c => c.qualifies)
    ? set(claim, 'verified', 'qualifying evidence', checked) : set(claim, 'open', missing, checked);

  const proofs = await assess('counterexample-holds', finding.evidence['counterexample-holds']);
  supported('counterexample-holds', proofs, 'needs a VERIFIED fva_verify receipt with role "counterexample", made with the current kernel replay');

  // Every model the counterexample used needs a link to source, made for that same model version.
  const fidelity = await assess('model-matches-code', finding.evidence['model-matches-code']);
  const usedModels = proofs.filter(p => p.qualifies).flatMap(p => p.record.payload.models ?? []);
  const linked = fidelity.filter(f => f.qualifies).map(f => f.record.payload);
  // The linked definition must be one that the statement reaches. A link to an unrelated definition shows nothing.
  const reached = new Set(proofs.filter(p => p.qualifies).flatMap(p => p.record.payload.modelConstants));
  const reaches = l => [...reached].some(name => name === l.definition || name.endsWith(`.${l.definition}`));
  const unlinked = usedModels.filter(m => !linked.some(l => `FormalVerify.Models.${l.model}` === m.module && l.modelSha256 === m.sha256 && reaches(l)));
  if (!usedModels.length) set('model-matches-code', 'open', 'needs a verified counterexample first, so the gate knows which models to check', fidelity);
  else if (unlinked.length) set('model-matches-code', 'open', `no fva_cite_source link (about: model, definition) from a definition that the counterexample uses, for this version of ${unlinked.map(m => m.module).join(', ')}`, fidelity);
  else set('model-matches-code', 'verified', 'every model the counterexample uses is linked to cited source', fidelity);

  // A reproduction must run the command for real, against the file that the model was linked to.
  const citedFiles = new Set(linked.map(l => l.fileSha256));
  const ranTarget = r => emptyRun(r.payload) ??
    (citedFiles.has(r.payload.target.sha256) ? null : 'its --target is not the source file that the model is linked to, in the cited version');
  const reproductions = await assess('wrong-decision-reproduced', finding.evidence['wrong-decision-reproduced'], ranTarget);
  supported('wrong-decision-reproduced', reproductions,
    'needs an observed fva witness run whose output matched');

  const vendor = await assess('claim-is-the-vendors', finding.evidence['claim-is-the-vendors']);
  if (finding.claimSource === 'prover') set('claim-is-the-vendors', 'refuted', 'the broken property was written by the prover, not promised by the vendor', vendor);
  else supported('claim-is-the-vendors', vendor, `needs a citation of a vendor advisory, doc, code comment or test (${VENDOR_SOURCE_KINDS.join(', ')})`);

  const role = await assess('attacker-below-baseline', finding.evidence['attacker-below-baseline']);
  if (finding.attacker.isOperator) set('attacker-below-baseline', 'refuted', 'the attacker is an operator, who already controls the system', role);
  else supported('attacker-below-baseline', role, 'needs a citation of what this role is allowed to do');

  const gain = await assess('gain-demonstrated', finding.evidence['gain-demonstrated'], ranTarget);
  if (finding.gain === 'none') set('gain-demonstrated', 'refuted', 'the finding names no gain', gain);
  else supported('gain-demonstrated', gain, `needs an observed fva witness run with --decision gain --gain ${finding.gain} whose output matched`);

  // Configuration: each precondition must cite its source; operator choices make the finding config-dependent.
  const notes = [];
  if (elsewhere.size) notes.push(`This ledger holds contradicting reviews of other findings: ${[...elsewhere].sort().join(', ')}. Check that this is not one of them under a new name.`);
  const configEvidence = [];
  let configStatus = 'verified', configReason = 'every precondition is cited and none is an operator choice';
  for (const p of finding.configuration.preconditions) {
    const checked = await assess('config-supported', p.evidence);
    configEvidence.push(...checked);
    if (!checked.some(c => c.qualifies) && p.controlledBy !== 'attacker') {
      configStatus = 'open'; configReason = `precondition "${p.setting}" needs a citation of its default, license gate or documentation`;
    }
    if (p.controlledBy === 'operator' || p.controlledBy === 'admin') {
      configStatus = 'refuted'; configReason = `needs the operator choice ${p.setting}=${p.value}; report as hardening or documentation unless the vendor treats it as untrusted`;
    }
    if (p.controlledBy === 'license') notes.push(`Needs the paid-plan feature ${p.setting}. State the plan in the report.`);
    if (p.controlledBy === 'normal-use') notes.push(`Relies on ordinary use: ${p.setting}.`);
  }
  set('config-supported', configStatus, configReason, configEvidence);

  // Prior art: a complete search, and every declared match must point at a hit that search really returned.
  // One search term must come from the finding or the code it cites; a search for anything else proves nothing.
  const topic = words([finding.title, finding.id, finding.gain, ...Object.values(finding.attacker).filter(v => typeof v === 'string'),
    ...linked.flatMap(l => [l.path, l.definition, l.model, l.quote])].join(' '));
  const related = term => [...words(term)].some(word => topic.has(word));
  const search = await assess('no-prior-report', finding.evidence['no-prior-report'],
    r => r.payload.terms.some(related) ? null : 'no search term comes from the finding or the code it cites');
  const searches = search.filter(s => s.qualifies).map(s => s.record);
  const bogus = finding.priorArt.matches.filter(m => !searches.some(r => r.evidenceId === m.evidence && r.payload.hits.some(h => h.file === m.file && h.line === m.line)));
  if (bogus.length) problems.push(`priorArt: ${bogus.length} declared match(es) are not hits of a cited search`);
  if (!searches.length) set('no-prior-report', 'open', 'needs a complete fva_search_prior_art record', search);
  else if (finding.priorArt.matches.length) set('no-prior-report', 'refuted', `possible prior report: ${finding.priorArt.matches.map(m => `${m.file}:${m.line} ${m.note}`).join('; ')}`, search);
  else set('no-prior-report', 'verified', 'searched, and no hit was judged a prior report', search);

  const is = claim => claims[claim].status === 'verified';
  const disputed = CLAIMS.filter(c => claims[c].status === 'disputed');
  let tier, reasons = [];
  if (!chain.ok) { tier = 'NOT-ESTABLISHED'; reasons.push('the evidence ledger does not verify, so no record in it counts'); }
  else if (disputed.length) { tier = 'NOT-ESTABLISHED'; reasons.push(`DISPUTED: ${disputed.join(', ')}. A person decides.`); }
  else if (!is('counterexample-holds') || !is('model-matches-code')) {
    tier = 'NOT-ESTABLISHED';
    reasons.push(...['counterexample-holds', 'model-matches-code'].filter(c => !is(c)).map(c => `${c}: ${claims[c].reason}`));
  } else if (['claim-is-the-vendors', 'attacker-below-baseline', 'gain-demonstrated', 'config-supported'].every(is)) tier = 'VULNERABILITY';
  else {
    tier = 'HARDENING';
    reasons.push(...['claim-is-the-vendors', 'attacker-below-baseline', 'gain-demonstrated', 'config-supported'].filter(c => !is(c)).map(c => `${c}: ${claims[c].reason}`));
  }
  const readiness = [];
  if (tier !== 'NOT-ESTABLISHED') {
    if (!is('wrong-decision-reproduced') && !is('gain-demonstrated')) readiness.push(`wrong-decision-reproduced: ${claims['wrong-decision-reproduced'].reason}`);
    if (!is('no-prior-report')) readiness.push(`no-prior-report: ${claims['no-prior-report'].reason}`);
  }
  if (problems.length) readiness.push('evidence problems must be fixed first');
  const fileableAs = tier === 'NOT-ESTABLISHED' || readiness.length ? null : tier === 'VULNERABILITY' ? 'vulnerability' : 'hardening';
  return {
    schemaVersion: FINDING_V2, id: finding.id, tier, fileableAs, reasons, readiness, notes, problems,
    ledger: { ok: chain.ok, length: chain.length },
    claims,
    humanReview: humanReview(proofs, [...gain, ...reproductions], vendor),
    wording: is('gain-demonstrated') || is('wrong-decision-reproduced')
      ? 'Observed: a recorded run printed the expected output. Write "confirmed" only after a person has read the command in humanReview and agrees that it exercises the real code.'
      : 'Nothing was observed running. Write "the model predicts" or "the source suggests", never "confirmed".',
    finding,
  };
}
