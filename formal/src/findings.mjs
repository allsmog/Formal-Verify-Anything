import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { GuardError } from './guard.mjs';

// The filing gate. A VERIFIED counterexample is a fact about a model. It becomes a
// reportable security finding only when the attacker, the entry point, the
// configuration, the claim and a benign reproduction all hold up. The gate does not
// judge severity. This is the version-1 format, whose evidence is typed into the record
// and checked by nobody, so it can only hold a finding. Version 2 (claims.mjs) cites
// sealed evidence and is the only format that can pass.

export const FINDING_SCHEMA_VERSION = 1;

export const CLAIM_SOURCES = ['vendor-advisory', 'vendor-docs', 'code-comment', 'test', 'prover'];
// attacker: the attacker sets it. default: the shipped default. license: a feature of a
// paid plan, a supported configuration. normal-use: an ordinary, documented action of a
// privileged user that the finding relies on (for example changing a role or configuring
// a feature). operator and admin: a non-default, security-relevant choice; these hold.
export const CONTROLLERS = ['attacker', 'default', 'license', 'normal-use', 'operator', 'admin'];
export const EVIDENCE_LEVELS = ['model-only', 'source-read', 'reproduced'];

// Ordered from the most fundamental reason to the most fixable one. The first
// blocking reason names the classification; the others are listed as well.
export const CLASSIFICATIONS = [
  'NO_COUNTEREXAMPLE', 'OUT_OF_THREAT_MODEL', 'CONFIG_DEPENDENT', 'UNREACHABLE_INPUT', 'HARDENING',
  'NEEDS_REPRODUCTION', 'NEEDS_PRIOR_ART_CHECK', 'POSSIBLE_DUPLICATE', 'UNSEALED_EVIDENCE',
];

const text = (value, field) => {
  if (typeof value !== 'string' || !value.trim()) throw new GuardError(`finding.${field} must be a non-empty string`);
  return value.trim();
};
const bool = (value, field) => {
  if (typeof value !== 'boolean') throw new GuardError(`finding.${field} must be true or false`);
  return value;
};
const oneOf = (value, allowed, field) => {
  if (!allowed.includes(value)) throw new GuardError(`finding.${field} must be one of: ${allowed.join(', ')}`);
  return value;
};
const object = (value, field) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new GuardError(`finding.${field} must be an object`);
  return value;
};
const list = (value, field) => {
  if (!Array.isArray(value)) throw new GuardError(`finding.${field} must be an array`);
  return value;
};

/** Validate the shape of a finding record. Every field the gate needs is required, so an agent must answer each question. */
export function validateFinding(input) {
  const finding = object(input, '(root)');
  const id = text(finding.id, 'id');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(id)) throw new GuardError('finding.id must be 1-64 letters, digits, dot, underscore or hyphen');
  const claim = object(finding.claim, 'claim');
  const source = object(claim.source, 'claim.source');
  const threat = object(finding.threatModel, 'threatModel');
  const config = object(finding.configuration, 'configuration');
  const reach = object(finding.reachability, 'reachability');
  const repro = object(finding.reproduction, 'reproduction');
  const prior = object(finding.priorArt, 'priorArt');
  const normalized = {
    schemaVersion: FINDING_SCHEMA_VERSION,
    id,
    title: text(finding.title, 'title'),
    claim: {
      text: text(claim.text, 'claim.text'),
      source: { kind: oneOf(source.kind, CLAIM_SOURCES, 'claim.source.kind'),
        reference: source.kind === 'prover' ? (source.reference ?? '') : text(source.reference, 'claim.source.reference'),
        quote: source.kind === 'prover' ? (source.quote ?? '') : text(source.quote, 'claim.source.quote') },
    },
    threatModel: {
      attacker: text(threat.attacker, 'threatModel.attacker'),
      attackerIsOperator: bool(threat.attackerIsOperator, 'threatModel.attackerIsOperator'),
      entryPoint: text(threat.entryPoint, 'threatModel.entryPoint'),
      inputType: text(threat.inputType, 'threatModel.inputType'),
      baseline: text(threat.baseline, 'threatModel.baseline'),
      gain: text(threat.gain, 'threatModel.gain'),
      exceedsBaseline: bool(threat.exceedsBaseline, 'threatModel.exceedsBaseline'),
      vendorThreatModel: text(threat.vendorThreatModel, 'threatModel.vendorThreatModel'),
    },
    configuration: {
      defaultConfiguration: bool(config.defaultConfiguration, 'configuration.defaultConfiguration'),
      preconditions: list(config.preconditions, 'configuration.preconditions').map((p, i) => {
        object(p, `configuration.preconditions[${i}]`);
        return { setting: text(p.setting, `configuration.preconditions[${i}].setting`),
          value: text(String(p.value ?? ''), `configuration.preconditions[${i}].value`),
          controlledBy: oneOf(p.controlledBy, CONTROLLERS, `configuration.preconditions[${i}].controlledBy`) };
      }),
    },
    reachability: {
      path: text(reach.path, 'reachability.path'),
      inputDomainMatchesEntryPoint: bool(reach.inputDomainMatchesEntryPoint, 'reachability.inputDomainMatchesEntryPoint'),
      evidence: oneOf(reach.evidence, EVIDENCE_LEVELS, 'reachability.evidence'),
    },
    counterexampleReceipts: list(finding.counterexampleReceipts, 'counterexampleReceipts')
      .map((r, i) => text(r, `counterexampleReceipts[${i}]`)),
    reproduction: {
      level: oneOf(repro.level, EVIDENCE_LEVELS, 'reproduction.level'),
      benign: bool(repro.benign, 'reproduction.benign'),
      command: repro.command === undefined ? '' : String(repro.command),
      expected: repro.expected === undefined ? '' : String(repro.expected),
      observed: repro.observed === undefined ? '' : String(repro.observed),
      environment: repro.environment === undefined ? '' : String(repro.environment),
    },
    priorArt: {
      searched: list(prior.searched, 'priorArt.searched').map((s, i) => text(s, `priorArt.searched[${i}]`)),
      matches: list(prior.matches ?? [], 'priorArt.matches').map((s, i) => text(s, `priorArt.matches[${i}]`)),
    },
  };
  if (!normalized.reproduction.benign) throw new GuardError('finding.reproduction.benign must be true: a reproduction shows the wrong decision with a harmless input and never uses a payload');
  return normalized;
}

async function loadReceipt(file) {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch { return null; }
}

/**
 * Run the filing gate. Receipt paths are resolved against baseDir. Returns the
 * classification, every blocking reason, and the evidence level of the finding.
 */
export async function gateFinding(input, { baseDir = process.cwd() } = {}) {
  const finding = validateFinding(input);
  const reasons = [];
  const block = (classification, reason) => reasons.push({ classification, reason });

  const receipts = [];
  for (const ref of finding.counterexampleReceipts) {
    const file = path.resolve(baseDir, ref);
    const receipt = await loadReceipt(file);
    receipts.push({ ref, status: receipt?.status ?? 'MISSING', role: receipt?.role ?? null, id: receipt?.id ?? null });
  }
  const good = receipts.filter(r => r.status === 'VERIFIED' && r.role === 'counterexample');
  if (!good.length) block('NO_COUNTEREXAMPLE', 'No VERIFIED receipt with role "counterexample". Verify the counterexample with fva_verify and role "counterexample".');
  for (const r of receipts.filter(r => !good.includes(r)))
    block('NO_COUNTEREXAMPLE', `Receipt ${r.ref} is ${r.status}${r.role ? ` with role ${r.role}` : ' without a counterexample role'}.`);

  const t = finding.threatModel;
  if (t.attackerIsOperator)
    block('OUT_OF_THREAT_MODEL', `The attacker (${t.attacker}) is an operator or administrator, who already controls the system.`);
  if (!t.exceedsBaseline)
    block('OUT_OF_THREAT_MODEL', `The attacker gains nothing beyond what ${t.attacker} can already do: ${t.baseline}`);

  const operatorSettings = finding.configuration.preconditions.filter(p => p.controlledBy === 'operator' || p.controlledBy === 'admin');
  if (operatorSettings.length)
    block('CONFIG_DEPENDENT', `Needs operator-chosen settings: ${operatorSettings.map(p => `${p.setting}=${p.value}`).join(', ')}. Report as hardening or documentation unless the vendor treats that setting as untrusted.`);
  else if (!finding.configuration.defaultConfiguration && !finding.configuration.preconditions.some(p => p.controlledBy === 'license' || p.controlledBy === 'normal-use'))
    block('CONFIG_DEPENDENT', 'The finding does not hold in the default configuration, and no precondition names who controls the difference.');
  const notes = [];
  for (const p of finding.configuration.preconditions.filter(p => p.controlledBy === 'license'))
    notes.push(`Needs the paid-plan feature ${p.setting}. State the plan in the report; lower severity one step if the plan is uncommon.`);
  for (const p of finding.configuration.preconditions.filter(p => p.controlledBy === 'normal-use'))
    notes.push(`Relies on ordinary use: ${p.setting}. Check that the vendor documents this as normal use, not as an unsafe choice.`);

  if (!finding.reachability.inputDomainMatchesEntryPoint)
    block('UNREACHABLE_INPUT', `The counterexample uses inputs that ${t.entryPoint} does not deliver (it delivers ${t.inputType}). Show a path from the entry point, or drop the finding.`);
  if (finding.reachability.evidence === 'model-only')
    block('UNREACHABLE_INPUT', 'The path from the entry point to the sink is shown only in the model. Read or run the real path.');

  if (finding.claim.source.kind === 'prover')
    block('HARDENING', 'The broken claim was written by the prover, not promised by the vendor. A stronger claim that fails is a hardening note, not a vulnerability.');

  const r = finding.reproduction;
  if (r.level !== 'reproduced')
    block('NEEDS_REPRODUCTION', `Evidence is ${r.level}. Run the real code with a harmless input that shows the wrong decision, and record the command, the expected result and the observed result.`);
  else if (!r.command.trim() || !r.expected.trim() || !r.observed.trim())
    block('NEEDS_REPRODUCTION', 'A reproduction needs the command, the expected result and the observed result.');
  else if (r.expected.trim() === r.observed.trim())
    block('NEEDS_REPRODUCTION', 'The observed result equals the expected result, so the reproduction shows no defect.');

  if (!finding.priorArt.searched.length)
    block('NEEDS_PRIOR_ART_CHECK', 'Search the vendor advisories, the changelog and the commits after the analysed revision before filing.');
  if (finding.priorArt.matches.length)
    block('POSSIBLE_DUPLICATE', `Possible prior reports or fixes: ${finding.priorArt.matches.join('; ')}`);

  block('UNSEALED_EVIDENCE', 'This version-1 record states its evidence instead of citing sealed records. Record the finding with schemaVersion 2 to file it.');

  reasons.sort((a, b) => CLASSIFICATIONS.indexOf(a.classification) - CLASSIFICATIONS.indexOf(b.classification));
  const classification = reasons[0].classification;
  const evidence = r.level === 'reproduced' && !reasons.some(x => x.classification === 'NEEDS_REPRODUCTION') ? 'reproduced'
    : r.level === 'source-read' ? 'source-read' : 'model-only';
  return {
    status: 'HELD',
    classification, evidence, reasons, notes, receipts, finding,
    wording: evidence === 'reproduced' ? 'The record says it was reproduced. Run it through fva witness before you call it confirmed.'
      : 'Do not call this confirmed. Say "the model predicts" or "the source suggests" and name what is still unchecked.',
  };
}
