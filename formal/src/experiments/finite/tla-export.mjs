// TLA+ export for the retry pilot (FVA-053). Experimental only.
//
// Produces a module and a TLC configuration from a validated retry model and
// property. The export is deterministic and carries the model digest. The
// read-back parser accepts only the exact subset this exporter writes,
// reconstructs the model, regenerates the text and compares bytes, so a lost
// state filter, a changed fairness condition or an edited action is detected.
//
// No TLC or Quint run happens here. Running the exported files with a pinned
// native tool is a separate qualification step.

import { inputError } from '../../review/errors.mjs';
import { canonicalize, digestObject, sha256Hex } from '../../review/canonical.mjs';
import { MODEL_VERSION, PROPERTY_VERSION, validateModel, validateProperty } from './retry.mjs';

export const EXPORT_VERSION = 'fva.pilot.tla-export/1';
export const MODULE_NAME = 'FvaRetry';
const ACTION_NAME = Object.freeze({ deliver: 'Deliver', restart: 'Restart' });
const ACTION_FROM_NAME = Object.freeze({ Deliver: 'deliver', Restart: 'restart' });

function constantsFor(model, property) {
  const out = [['Durable', model.dedup === 'durable' ? 'TRUE' : 'FALSE']];
  if (model.filter) out.push(['FilterMax', String(model.filter.maxApplied)]);
  if (property.kind === 'safety') out.push(['SafetyMax', String(property.maxApplied)]);
  else out.push(['GoalMin', String(property.minApplied)]);
  return out;
}

function fairnessFormula(fairness) {
  if (fairness.length === 0) return 'TRUE';
  return fairness.map(({ action, kind }) => `${kind === 'weak' ? 'WF' : 'SF'}_vars(${ACTION_NAME[action]})`).join(' /\\ ');
}

function renderTla(model, property, modelSha256, propertySha256) {
  const names = constantsFor(model, property).map(([name]) => name);
  const lines = [
    `---- MODULE ${MODULE_NAME} ----`,
    `\\* ${EXPORT_VERSION} from ${MODEL_VERSION}`,
    `\\* modelSha256 ${modelSha256}`,
    `\\* propertySha256 ${propertySha256}`,
    '\\* Generated text. No native TLC run is part of this export.',
    '\\* Deliver and Restart may be stuttering steps; fairness uses <<A>>_vars.',
    'EXTENDS Naturals',
    '',
    `CONSTANTS ${names.join(', ')}`,
    'VARIABLES applied, seen',
    'vars == <<applied, seen>>',
    '',
    'Init == applied = 0 /\\ seen = FALSE',
    '',
    'Deliver ==',
    '  IF seen',
    '  THEN UNCHANGED vars',
    "  ELSE (applied' = applied + 1 /\\ seen' = TRUE)",
    '',
    'Restart ==',
    '  IF Durable',
    '  THEN UNCHANGED vars',
    "  ELSE (seen' = FALSE /\\ UNCHANGED applied)",
    '',
    'Next == Deliver \\/ Restart',
    '',
    `Fairness == ${fairnessFormula(model.fairness)}`,
    '',
    'Spec == Init /\\ [][Next]_vars /\\ Fairness',
  ];
  if (model.filter) lines.push('', 'StateFilter == applied <= FilterMax');
  if (property.kind === 'safety') lines.push('', 'Safety == applied <= SafetyMax');
  else lines.push('', 'Progress == <>(applied >= GoalMin)');
  lines.push('', '====', '');
  return lines.join('\n');
}

function renderCfg(model, property, modelSha256) {
  const lines = [`\\* ${EXPORT_VERSION} modelSha256 ${modelSha256}`, 'CONSTANTS'];
  for (const [name, value] of constantsFor(model, property)) lines.push(`  ${name} = ${value}`);
  lines.push('SPECIFICATION Spec');
  if (model.filter) lines.push('CONSTRAINT StateFilter');
  lines.push(property.kind === 'safety' ? 'INVARIANT Safety' : 'PROPERTY Progress');
  lines.push(`CHECK_DEADLOCK ${model.checkDeadlock ? 'TRUE' : 'FALSE'}`);
  lines.push('');
  return lines.join('\n');
}

/** Export a validated model and property as TLA+ text plus a manifest. */
export function exportTla(modelInput, propertyInput) {
  const model = validateModel(modelInput);
  const property = validateProperty(propertyInput);
  const modelSha256 = digestObject(model);
  const propertySha256 = digestObject(property);
  const tla = renderTla(model, property, modelSha256, propertySha256);
  const cfg = renderCfg(model, property, modelSha256);
  const manifest = {
    version: EXPORT_VERSION, moduleName: MODULE_NAME, files: [`${MODULE_NAME}.tla`, `${MODULE_NAME}.cfg`],
    modelSha256, propertySha256, tlaSha256: sha256Hex(Buffer.from(tla, 'utf8')), cfgSha256: sha256Hex(Buffer.from(cfg, 'utf8')),
    constants: Object.fromEntries(constantsFor(model, property)), filter: model.filter, fairness: model.fairness,
    checkDeadlock: model.checkDeadlock, property: property.kind, nativeRun: 'not-run',
  };
  return { tla, cfg, manifest };
}

const readError = (code, message, path) => inputError(code, message, { path });

function parseCfg(cfg) {
  const constants = new Map();
  const directives = new Map();
  let inConstants = false;
  let sawConstants = false;
  cfg.split('\n').forEach((line, index) => {
    const path = `cfg:${index + 1}`;
    if (line === '' || line.startsWith('\\*')) return;
    if (line === 'CONSTANTS') {
      if (sawConstants) throw readError('DUPLICATE_CONFIG_LINE', 'CONSTANTS appears twice', path);
      sawConstants = true;
      inConstants = true;
      return;
    }
    const constant = /^ {2}([A-Za-z]+) = (TRUE|FALSE|0|[1-9][0-9]{0,5})$/.exec(line);
    if (constant) {
      if (!inConstants) throw readError('UNRECOGNIZED_CONFIG_LINE', 'Constant outside the CONSTANTS block', path);
      if (constants.has(constant[1])) throw readError('DUPLICATE_CONFIG_LINE', 'Constant assigned twice', path);
      constants.set(constant[1], constant[2]);
      return;
    }
    inConstants = false;
    const directive = /^(SPECIFICATION|CONSTRAINT|INVARIANT|PROPERTY|CHECK_DEADLOCK) ([A-Za-z]+)$/.exec(line);
    if (!directive) throw readError('UNRECOGNIZED_CONFIG_LINE', 'Line is outside the exported subset', path);
    if (directives.has(directive[1])) throw readError('DUPLICATE_CONFIG_LINE', `${directive[1]} appears twice`, path);
    directives.set(directive[1], directive[2]);
  });
  return { constants, directives };
}

function parseFairness(tla) {
  const lines = tla.split('\n').filter(line => line.startsWith('Fairness =='));
  if (lines.length === 0) throw readError('FAIRNESS_MISSING', 'No Fairness definition', 'tla');
  if (lines.length > 1) throw readError('FAIRNESS_AMBIGUOUS', 'Fairness is defined more than once', 'tla');
  const body = lines[0].slice('Fairness == '.length);
  if (body === 'TRUE') return [];
  return body.split(' /\\ ').map((term) => {
    const match = /^(WF|SF)_vars\((Deliver|Restart)\)$/.exec(term);
    if (!match) throw readError('FAIRNESS_UNRECOGNIZED', 'Fairness term is outside the exported subset', 'tla');
    return { action: ACTION_FROM_NAME[match[2]], kind: match[1] === 'WF' ? 'weak' : 'strong' };
  });
}

function integer(text, path) {
  if (text === undefined || !/^(0|[1-9][0-9]*)$/.test(text)) throw readError('CONSTANT_INVALID', 'Expected a natural number constant', path);
  return Number(text);
}

/**
 * Reconstruct the model and property from exported text. Throws a typed error
 * for anything outside the exporter's subset. textMatches is false when the
 * reconstructed model does not regenerate byte-identical text.
 */
export function readBackExport(exported) {
  if (!exported || typeof exported.tla !== 'string' || typeof exported.cfg !== 'string') {
    throw readError('INVALID_EXPORT', 'Expected tla and cfg strings', '$');
  }
  const { constants, directives } = parseCfg(exported.cfg);
  if (directives.get('SPECIFICATION') !== 'Spec') throw readError('SPECIFICATION_MISSING', 'SPECIFICATION Spec is required', 'cfg');
  const durable = constants.get('Durable');
  if (durable !== 'TRUE' && durable !== 'FALSE') throw readError('CONSTANT_INVALID', 'Durable must be TRUE or FALSE', 'cfg');
  const hasFilterConstant = constants.has('FilterMax');
  const constraint = directives.get('CONSTRAINT');
  if (hasFilterConstant !== (constraint !== undefined)) throw readError('FILTER_INCONSISTENT', 'FilterMax and CONSTRAINT must appear together', 'cfg');
  if (constraint !== undefined && constraint !== 'StateFilter') throw readError('FILTER_INCONSISTENT', 'Only CONSTRAINT StateFilter is exported', 'cfg');
  const invariant = directives.get('INVARIANT');
  const temporal = directives.get('PROPERTY');
  if ((invariant === undefined) === (temporal === undefined)) throw readError('PROPERTY_INCONSISTENT', 'Exactly one of INVARIANT or PROPERTY is required', 'cfg');
  let property;
  if (invariant !== undefined) {
    if (invariant !== 'Safety' || !constants.has('SafetyMax') || constants.has('GoalMin')) throw readError('PROPERTY_INCONSISTENT', 'INVARIANT Safety needs SafetyMax', 'cfg');
    property = { version: PROPERTY_VERSION, kind: 'safety', maxApplied: integer(constants.get('SafetyMax'), 'cfg') };
  } else {
    if (temporal !== 'Progress' || !constants.has('GoalMin') || constants.has('SafetyMax')) throw readError('PROPERTY_INCONSISTENT', 'PROPERTY Progress needs GoalMin', 'cfg');
    property = { version: PROPERTY_VERSION, kind: 'liveness', minApplied: integer(constants.get('GoalMin'), 'cfg') };
  }
  const known = new Set(['Durable', 'FilterMax', 'SafetyMax', 'GoalMin']);
  for (const name of constants.keys()) if (!known.has(name)) throw readError('CONSTANT_UNKNOWN', 'Unknown constant', 'cfg');
  const deadlock = directives.get('CHECK_DEADLOCK');
  if (deadlock !== 'TRUE' && deadlock !== 'FALSE') throw readError('DEADLOCK_OPTION_MISSING', 'CHECK_DEADLOCK TRUE or FALSE is required', 'cfg');
  const model = validateModel({
    version: MODEL_VERSION, dedup: durable === 'TRUE' ? 'durable' : 'volatile',
    filter: hasFilterConstant ? { maxApplied: integer(constants.get('FilterMax'), 'cfg') } : null,
    fairness: parseFairness(exported.tla), checkDeadlock: deadlock === 'TRUE',
  });
  const validProperty = validateProperty(property);
  const regenerated = exportTla(model, validProperty);
  return { model, property: validProperty, textMatches: regenerated.tla === exported.tla && regenerated.cfg === exported.cfg };
}

/**
 * Confirm that filters, fairness, deadlock option and property survived export.
 * Returns {ok, problems}. Never throws for malformed exported text.
 */
export function verifyExportSurvival(modelInput, propertyInput, exported) {
  const model = validateModel(modelInput);
  const property = validateProperty(propertyInput);
  let back;
  try {
    back = readBackExport(exported);
  } catch (error) {
    return { ok: false, problems: [error?.code ?? 'READ_BACK_FAILED'], detail: String(error?.message ?? error).slice(0, 200) };
  }
  const problems = [];
  if (canonicalize(back.model.fairness) !== canonicalize(model.fairness)) problems.push('FAIRNESS_CHANGED');
  if (canonicalize(back.model.filter) !== canonicalize(model.filter)) problems.push('FILTER_CHANGED');
  if (back.model.dedup !== model.dedup) problems.push('DEDUP_CHANGED');
  if (back.model.checkDeadlock !== model.checkDeadlock) problems.push('DEADLOCK_OPTION_CHANGED');
  if (digestObject(back.property) !== digestObject(property)) problems.push('PROPERTY_CHANGED');
  if (!back.textMatches) problems.push('TEXT_MISMATCH');
  if (!problems.length && digestObject(back.model) !== digestObject(model)) problems.push('MODEL_CHANGED');
  return { ok: problems.length === 0, problems,
    survived: { fairness: back.model.fairness, filter: back.model.filter, checkDeadlock: back.model.checkDeadlock, property: back.property } };
}
