import { createHash } from 'node:crypto';

export class GuardError extends Error {
  constructor(message) { super(message); this.name = 'GuardError'; this.code = 'guard_rejected'; }
}

export const sha256 = text => createHash('sha256').update(text).digest('hex');
const identifier = /^[A-Za-z_][A-Za-z0-9_']*$/;
const moduleNamePattern = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)*$/;
// A first filter, not the security boundary. It gives an early, readable refusal.
// Lean can still run code that no word list names, so proofs run in a sandbox
// (sandbox.mjs) and a separate process decides (kernel-replay.mjs).
const RUNS_CODE = 'unsafe\\w*|implemented_by|extern|csimp|native_decide|ofReduceBool|ofReduceNat|trustCompiler|run_\\w+|by_elab|elab|elab_rules|macro|macro_rules|syntax|declare_\\w+|register_\\w+|\\w*simproc(?:_\\w+)?|initialize|builtin_initialize|include_str|dbg_trace|dbgTrace\\w*';
// A word after `Name.` is part of a longer name, such as `LT.lt.def`, and is not a command.
// After a number, as in `1.def`, Lean starts a new word, so only a real name counts.
export const WORD = "(?<!(?<![\\p{L}\\p{N}_'!?]|\\p{N}\\.)[\\p{L}_][\\p{L}\\p{N}_'!?]*\\.)\\b";
const prohibited = new RegExp(`${WORD}(?:sorry|admit|sorryAx|axiom|${RUNS_CODE}|set_option|attribute|import|export|namespace|section|end|opaque|constant|def|abbrev|lemma|theorem|example|instance|structure|inductive|mutual|universe|variable|notation3?|infix[lr]?|unif_hint|alias|deriving|termination_by|decreasing_by)\\b`, 'u');
// Definition-only example modules. Each one is reviewed and contains no proofs.
export const reviewedModelModules = Object.freeze([
  'FormalVerify.Examples.TokenModel',
  'FormalVerify.Examples.ConcurrencyQueueModel',
  'FormalVerify.Examples.SqliModel',
]);
const modelProhibited = new RegExp(`${WORD}(?:sorry|sorryAx|axiom|theorem|lemma|${RUNS_CODE})\\b`, 'u');
// `open` may continue on the next line, up to the next command.
const NEXT_COMMAND = '(?:namespace|section|end|def|abbrev|structure|inductive|class|instance|mutual|variable|universe|noncomputable|private|protected|open|example|theorem|deriving)\\b';
const executableNamespace = new RegExp(`${WORD}(?:IO|Lean)\\s*\\.|\\b(?:open|namespace)\\b(?:\\s+(?!${NEXT_COMMAND})[^\\s]+)*?\\s+\\(?(?:IO|Lean)\\b|${WORD}(?:IO|EIO|BaseIO|CoreM|MetaM|TermElabM|TacticM|CommandElabM)\\b`, 'u');

/** The first word in Lean code that names a way to run code, or null. Comments must already be removed. */
export function executableEscape(code) {
  return (code.match(new RegExp(`${WORD}(?:${RUNS_CODE})\\b`, 'u')) ?? code.match(executableNamespace))?.[0] ?? null;
}

/**
 * The modules in a Lean file's header, read word by word as Lean does, so two
 * imports on one line or an import after `prelude` cannot hide. An import that
 * this parser cannot read is refused.
 */
export function leanImports(source) {
  const words = stripLeanComments(source).split(/\s+/u).filter(Boolean);
  const imports = [];
  let i = 0;
  while (['module', 'prelude'].includes(words[i])) i++;
  while (i < words.length) {
    let j = i;
    while (['public', 'private', 'meta'].includes(words[j])) j++;
    if (words[j] !== 'import') break;
    j++;
    if (words[j] === 'all') j++;
    if (!moduleNamePattern.test(words[j] ?? '')) throw new GuardError(`Unreadable import: ${words[j] ?? '(end of file)'}`);
    imports.push(words[j]);
    i = j + 1;
  }
  if (words.slice(i).includes('import')) throw new GuardError('Imports must come first in the file');
  return imports;
}

// Lean's own character classes for names. A quote after a name belongs to it; after anything else it opens a character.
const NAME_START = /[A-Za-z_\u00c0-\u00d6\u00d8-\u00f6\u00f8-\u017f\u03b1-\u03ba\u03bc-\u03c9\u0391-\u039f\u03a1\u03a2\u03a4-\u03a9\u03ca-\u03fb\u1f00-\u1ffe\u2100-\u214f]|\ud835[\udc9c-\udd9f]/u;
const NAME = new RegExp(`(?:${NAME_START.source})(?:${NAME_START.source}|[0-9'!?\\u2080-\\u2089\\u2090-\\u209c\\u1d62-\\u1d6a\\u2c7c])*`, 'uy');

/**
 * Blank out comments, strings and characters, keeping every line and column.
 * `unterminated` in the detailed form says that the file ends inside a string or comment.
 */
export const stripLeanComments = source => scanLean(source).code;

export function scanLean(source) {
  let out = '';
  let i = 0;
  let blockDepth = 0;
  let inString = false;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (blockDepth > 0) {
      if (ch === '/' && next === '-') {
        blockDepth++;
        out += '  ';
        i += 2;
      } else if (ch === '-' && next === '/') {
        blockDepth--;
        out += '  ';
        i += 2;
      } else {
        out += ch === '\n' ? '\n' : ' ';
        i++;
      }
      continue;
    }
    if (inString) {
      if (ch === '\\' && next !== undefined) {
        out += '  ';
        i += 2;
      } else if (ch === '"') {
        inString = false;
        out += '"';
        i++;
      } else {
        out += ch === '\n' ? '\n' : ' ';
        i++;
      }
      continue;
    }
    if (ch === '-' && next === '-') {
      while (i < source.length && source[i] !== '\n') {
        out += ' ';
        i++;
      }
      continue;
    }
    if (ch === '/' && next === '-') {
      blockDepth = 1;
      out += '  ';
      i += 2;
      continue;
    }
    NAME.lastIndex = i;
    const name = NAME.exec(source);
    if (name) {
      out += name[0];
      i += name[0].length;
      // A raw string has no escapes and ends at a quote with as many # as it began with.
      const raw = name[0] === 'r' ? /^(#*)"/u.exec(source.slice(i, i + 256)) : null;
      if (raw) {
        const close = source.indexOf(`"${raw[1]}`, i + raw[0].length);
        if (close < 0) return { code: out + source.slice(i).replace(/[^\n]/gu, ' '), unterminated: true };
        out += raw[0] + source.slice(i + raw[0].length, close).replace(/[^\n]/gu, ' ') + `"${raw[1]}`;
        i = close + 1 + raw[1].length;
      }
      continue;
    }
    // A quote inside a character literal does not start a string.
    const literal = ch === "'" ? /^'(?:\\(?:x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|.)|[^\\'])'/u.exec(source.slice(i, i + 12)) : null;
    if (literal) {
      out += `'${' '.repeat(literal[0].length - 2)}'`;
      i += literal[0].length;
      continue;
    }
    if (ch === '"') {
      inString = true;
    }
    out += ch;
    i++;
  }
  return { code: out, unterminated: inString || blockDepth > 0 };
}

export function validateAllowedModelName(name) {
  if (typeof name !== 'string' || !moduleNamePattern.test(name)) {
    throw new GuardError(`Invalid model module name: ${name}`);
  }
  if (name === 'MiniF2F' || name.startsWith('MiniF2F.') ||
      name === 'FormalVerify.Bridge' || name === 'FormalVerify.Examples.AtomicToken') {
    throw new GuardError(`Model module cannot be admitted: ${name}`);
  }
  return name;
}

export function validateModelDefinitionSource(source, fileLabel = 'model') {
  if (typeof source !== 'string' || !source.trim()) {
    throw new GuardError(`Model file ${fileLabel} must be nonempty`);
  }
  const { code: stripped, unterminated } = scanLean(source);
  if (unterminated) throw new GuardError(`Model file ${fileLabel} ends inside a string or a comment`);
  const match = stripped.match(modelProhibited) ?? stripped.match(executableNamespace);
  if (match) {
    throw new GuardError(`Model file ${fileLabel} contains forbidden declaration or escape: ${match[0]}`);
  }
  return true;
}

export function isDefaultAdmittedImport(name) {
  return /^(?:Mathlib(?:\.[A-Za-z0-9_]+)*|Std(?:\.[A-Za-z0-9_]+)*|Init|FormalVerify\.Security(?:\.[A-Za-z0-9_]+)+)$/.test(name) ||
    reviewedModelModules.includes(name) ||
    /^FormalVerify\.Models\.[A-Z][A-Za-z0-9]*$/.test(name);
}

function rejectCodeEscapes(text, kind) {
  if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 32768)
    throw new GuardError(`${kind} must be nonempty text of at most 32768 bytes`);
  // Comments/strings/quotations are unnecessary in tactic proposals and can
  // hide tokens, spoof bridge output, or escape the locked source scaffold.
  if (/--|\/-|-\/|["`«»\x00-\x08\x0b\x0c\x0e-\x1f]/u.test(text) || text.includes('#'))
    throw new GuardError(`${kind} contains a comment, quotation, control character, or command. If you need a text value, define it in the model and use its name`);
  if (prohibited.test(text) || executableNamespace.test(text))
    throw new GuardError(`${kind} contains a forbidden declaration, escape, or proof shortcut`);
  if (/\bfva_[A-Za-z0-9_]*\b/u.test(text))
    throw new GuardError(`${kind} uses the reserved observation bridge namespace`);
}

export function validateTactic(tactic) {
  rejectCodeEscapes(tactic, 'Tactic');
  return tactic;
}

// Every spelling of the statement digest that any FVA version has read or written.
// Exported problem files use only `statementSha256`; the others stay readable so
// older archives keep round-tripping. Every spelling that is present is checked.
// None is ever selected over another, and an empty value is not treated as absent.
export const STATEMENT_DIGEST_ALIASES = Object.freeze([
  Object.freeze({ container: null, key: 'statementHash', label: 'statementHash' }),
  Object.freeze({ container: null, key: 'statement_sha256', label: 'statement_sha256' }),
  Object.freeze({ container: null, key: 'statementSha256', label: 'statementSha256' }),
  Object.freeze({ container: 'provenance', key: 'statement_sha256', label: 'provenance.statement_sha256' }),
  Object.freeze({ container: 'provenance', key: 'statementSha256', label: 'provenance.statementSha256' }),
]);

const isPlainRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Check every supplied statement digest alias against the SHA-256 of the exact
 * UTF-8 statement bytes. Returns the labels that were present and agreed. Throws
 * on a malformed container, a malformed digest (null, empty, non-string,
 * uppercase, wrong length) or any disagreement.
 */
export function checkStatementDigests(input, actualHash) {
  if (!isPlainRecord(input)) throw new GuardError('A problem must be a JSON object');
  if (typeof input.statement !== 'string') throw new GuardError('The original theorem statement is required');
  if (Object.hasOwn(input, 'provenance') && !isPlainRecord(input.provenance))
    throw new GuardError('Invalid provenance container: expected a JSON object');
  actualHash ??= sha256(input.statement);
  const bound = [];
  for (const { container, key, label } of STATEMENT_DIGEST_ALIASES) {
    const owner = container === null ? input : (Object.hasOwn(input, container) ? input[container] : null);
    if (owner === null || !Object.hasOwn(owner, key)) continue;
    const expectedHash = owner[key];
    if (typeof expectedHash !== 'string' || !/^[0-9a-f]{64}$/.test(expectedHash))
      throw new GuardError(`Invalid original statement hash in ${label}`);
    if (expectedHash !== actualHash)
      throw new GuardError(`Original statement hash mismatch in ${label}`);
    bound.push(label);
  }
  return bound;
}

/**
 * Historical linkage of a problem record to an earlier statement. A record with
 * no stored digest can be checked afresh, but its link to any archived statement
 * is unknown rather than assumed.
 */
export function statementLinkage(input) {
  return checkStatementDigests(input).length ? 'bound' : 'unknown';
}

export function validateProblem(input, options = {}) {
  if (!isPlainRecord(input) || typeof input.id !== 'string' || !identifier.test(input.id)) throw new GuardError('A simple theorem identifier is required');
  if (typeof input.statement !== 'string') throw new GuardError('The original theorem statement is required');
  const header = new RegExp(`^theorem\\s+${input.id.replaceAll("'", "\\'")}(?=\\s|:|\\(|\\{|\\[|\\.\\{)`);
  const match = input.statement.match(header);
  if (!match) throw new GuardError('The declaration name must match the problem identifier');
  const remainder = input.statement.slice(match[0].length);
  rejectCodeEscapes(remainder, 'Statement');
  if (remainder.includes(':=')) throw new GuardError('Supply a theorem type, without a proof or local definition');
  // The statement defines what is proved. It must be readable as written, so no tactic may compute part of it.
  if (/\b(?:by|open)\b/u.test(remainder)) throw new GuardError('A theorem type cannot contain a tactic block or an open command');
  const allowedModels = new Set(
    Array.from(options.allowedModels ?? [], validateAllowedModelName),
  );
  const imports = input.imports ?? ['Mathlib'];
  if (!Array.isArray(imports) || imports.some(x => typeof x !== 'string' ||
      (!isDefaultAdmittedImport(x) && !allowedModels.has(x))))
    throw new GuardError('Only pinned Mathlib, Std, Init, reviewed example and security definition modules, FormalVerify.Models modules, and explicitly allowed models are admitted');
  const opens = input.opens ?? [];
  if (!Array.isArray(opens) || opens.some(x => typeof x !== 'string' || !/^(?:scoped )?[A-Za-z0-9_.]+(?: [A-Za-z0-9_.]+)*$/.test(x) ||
      /(?:^| )(?:in|hiding|renaming)(?: |$)/.test(x) || prohibited.test(x) || executableNamespace.test(`open ${x}`)))
    throw new GuardError('Invalid open namespaces');
  const actualHash = sha256(input.statement);
  // Every explicitly supplied provenance claim must agree, including the
  // top-level statementSha256 that exported problem files carry. A newer alias
  // cannot suppress an older authoritative digest, and empty values are not
  // treated as if no integrity check had been requested.
  checkStatementDigests(input, actualHash);
  return Object.freeze({ ...input, imports: Object.freeze([...imports]), opens: Object.freeze([...opens]), statementHash: actualHash });
}

const EXPORT_IMPORT = 'import FormalVerify.Export\n';

export function sourceHeader(problem, heartbeats, { exporting = false } = {}) {
  if (!Number.isSafeInteger(heartbeats) || heartbeats < 1) throw new GuardError('Positive heartbeat budget required');
  return [...problem.imports.map(x => `import ${x}`), 'import FormalVerify.Bridge',
    ...(exporting ? [EXPORT_IMPORT.trimEnd()] : []), '', ...problem.opens.map(x => `open ${x}`), `set_option maxHeartbeats ${heartbeats}`, '', ''].join('\n');
}

export function sourcePrefix(problem, heartbeats) {
  return sourceHeader(problem, heartbeats) + `${problem.statement} := by\n`;
}

const auditLine = problem => `#fva_audit ${problem.id}\n`;
const exportLine = problem => `#fva_export ${problem.id}\n`;

// Instrument only the compiler input. Portable proofs keep their original digests
// and must still pass the standalone guard before wrapping. The binding, export and
// audit commands run beside the proof, so their output is a diagnostic; the separate
// replay of the export decides.
export function boundFinalSource(problem, source, heartbeats) {
  validateStandalone(problem, source, heartbeats);
  const body = source.slice(sourceHeader(problem, heartbeats).length, -auditLine(problem).length);
  return sourceHeader(problem, heartbeats, { exporting: true }) + bindingPreamble(problem) + body + exportLine(problem) + auditLine(problem);
}

function bindingPreamble(problem) {
  return `#fva_bind ${problem.id}\n${referenceDeclaration(problem)}\n`;
}

const referenceDeclaration = problem => problem.statement.replace(/^theorem\b/u, 'axiom');

/** The approved statement alone, for the process that never sees the proof. */
export function referenceSource(problem, heartbeats) {
  return `${sourceHeader(problem, heartbeats, { exporting: true })}${referenceDeclaration(problem)}\n\n#fva_export_statement ${problem.id}\n#fva_vacuity ${problem.id}\n`;
}

// Translate only an exact driver-generated preamble. The caller must still
// check the original proof digest and validate its standalone structure.
export function standaloneView(problem, input, heartbeats) {
  const header = sourceHeader(problem, heartbeats, { exporting: true });
  const binding = bindingPreamble(problem);
  const suffix = exportLine(problem) + auditLine(problem);
  if (!input.startsWith(header + binding) || !input.endsWith(suffix)) return { source: input, lineOffset: 0 };
  return { source: sourceHeader(problem, heartbeats) + input.slice(header.length + binding.length, -suffix.length) + auditLine(problem),
    lineOffset: (EXPORT_IMPORT + binding).split('\n').length - 1 };
}

export function renderStandalone(problem, body, heartbeats) {
  validateTactic(body);
  return sourcePrefix(problem, heartbeats) + body.split('\n').map(x => `  ${x}`).join('\n') +
    `\n\n#fva_audit ${problem.id}\n`;
}

export function validateStandalone(problem, source, heartbeats) {
  const prefix = sourcePrefix(problem, heartbeats);
  const suffix = `\n\n#fva_audit ${problem.id}\n`;
  if (!source.startsWith(prefix) || !source.endsWith(suffix))
    throw new GuardError('The theorem, imports, budgets, or audit scaffold changed');
  if (/\b(?:sorry|admit|sorryAx|axiom)\b/u.test(source)) throw new GuardError('Forbidden proof token');
  const lines = source.slice(prefix.length, -suffix.length).split('\n');
  if (lines.some(x => !x.startsWith('  '))) throw new GuardError('Proof escaped its declaration');
  validateTactic(lines.map(x => x.slice(2)).join('\n'));
  // `sourceHash` is the legacy name for the digest of the generated Lean proof
  // file. `proofSourceSha256` names that role explicitly. Neither is ever the
  // digest of application source: a proof about a model has no program bytes.
  const proofSourceSha256 = sha256(source);
  return { statementHash: problem.statementHash, sourceHash: proofSourceSha256, proofSourceSha256, zeroPlaceholders: true };
}
