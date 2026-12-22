import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256, stripLeanComments, validateModelDefinitionSource } from './guard.mjs';

const DEFAULT_PROJECT_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SHA256_HEX = /^[0-9a-f]{64}$/;
const SQL_METHODS = new Set(['prepare', 'exec', 'run', 'get', 'all', 'query', 'execute']);
const VALID_MODES = new Set(['parameterized', 'interpolated', 'allowlist']);
const VALID_CLAIMS = new Set(['no-injection', 'counterexample']);
const REVIEW_NOTE = 'This is a lexical check of the listed files. A person must confirm that the model matches the code. ' +
  'It does not prove that the application is free of SQL injection.';

function resolveInsideRoot(projectRoot, targetPath, label) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    throw new Error(`${label} must be a nonempty relative path`);
  }
  if (path.isAbsolute(targetPath)) {
    throw new Error(`${label} must be a relative path inside the project root: ${targetPath}`);
  }
  const root = path.resolve(projectRoot);
  const resolved = path.resolve(root, targetPath);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new Error(`${label} escapes the project root: ${targetPath}`);
  }
  return resolved;
}

const NAME = /[\p{ID_Start}$_#][\p{ID_Continue}$\u200c\u200d]*/uy;
const NUMBER = /(?:\d|\.\d)[\w.]*/y;
const SPACE = /[^\S\n]+/y;
const LINE_COMMENT = /\/\/[^\n\r\u2028\u2029]*/y;
const BLOCK_COMMENT = /\/\*[^]*?\*\//y;
const STRING = /'(?:[^'\\\n\r]|\\(?:\r\n|[^]))*'|"(?:[^"\\\n\r]|\\(?:\r\n|[^]))*"/y;
const REGEX = /\/(?:[^/\\[\n\r\u2028\u2029]|\\[^\n\r\u2028\u2029]|\[(?:[^\]\\\n\r\u2028\u2029]|\\[^\n\r\u2028\u2029])*\])+\/[A-Za-z]*/y;
const PUNCTUATOR = /=>|[=!]==?|\?\.(?!\d)|\.\.\.|\+\+|--|(?:\*\*|<<|>>>?|&&|\|\||\?\?|[-+*/%&|^])=|[<>]=|\*\*|&&|\|\||\?\?|[-+*/%&|^~!?:;,.<>=()[\]{}@]/y;
const REGEX_KEYWORDS = new Set(['return', 'typeof', 'case', 'in', 'delete', 'void', 'throw', 'new', 'else', 'do', 'instanceof']);
const MAYBE_KEYWORDS = new Set(['of', 'yield', 'await']); // Also legal variable names.
const CLOSERS = { '(': ')', '[': ']', '{': '}', '${': '}' };

/**
 * Split JavaScript into tokens { type, value, line } and link each bracket to its
 * partner (`match`) and its container (`parent`). Comments are dropped. A template
 * is a '`' pair around its `${ }` substitutions. Input that cannot be read with
 * certainty throws, so no code is skipped silently.
 */
export function scanJs(source) {
  const tokens = [];
  const open = []; // indices of unclosed brackets and templates
  let i = source.startsWith('#!') ? source.search(/\n|$/) : 0;
  let line = 1;
  const fail = reason => { throw new Error(`line ${line}: ${reason}`); };
  const take = pattern => {
    pattern.lastIndex = i;
    const text = pattern.exec(source)?.[0];
    if (text === undefined) return null;
    i += text.length;
    return text;
  };
  const push = (type, value, at = line) => tokens.push({ type, value, line: at, parent: open.at(-1) ?? -1, match: -1 });
  const close = value => {
    const start = open.pop();
    push('punct', value);
    tokens[start].match = tokens.length - 1;
    tokens.at(-1).match = start;
  };
  while (i < source.length) {
    if (open.length && tokens[open.at(-1)].value === '`') {
      if (source[i] === '`') { i++; close('`'); }
      else if (source.startsWith('${', i)) { i += 2; push('punct', '${'); open.push(tokens.length - 1); }
      else {
        if (source[i] === '\\') i++;
        if (source[i] === '\n') line++;
        i++;
      }
      continue;
    }
    if (source[i] === '\n') { line++; i++; continue; }
    if (take(SPACE) || take(LINE_COMMENT)) continue;
    const comment = take(BLOCK_COMMENT);
    if (comment) { line += comment.split('\n').length - 1; continue; }
    const start = line;
    const previous = tokens.at(-1);
    // True after a complete operand, where `/` divides and `<` compares.
    const ends = !previous ? false : previous.type === 'name'
      ? !REGEX_KEYWORDS.has(previous.value) || isMember(tokens, tokens.length - 1)
      : previous.type !== 'punct' || [')', ']', '}', '`', '++', '--'].includes(previous.value);
    let text;
    if (source.startsWith('<!--', i) || (source.startsWith('-->', i) && previous?.line !== line)) fail('HTML-like comments are not supported');
    if (source[i] === '<' && !ends) fail('JSX and type parameters are not supported');
    if (source[i] === '/') {
      if (previous?.type === 'name' && MAYBE_KEYWORDS.has(previous.value) && !isMember(tokens, tokens.length - 1))
        fail('cannot tell a regular expression from a division');
      const from = i;
      text = take(REGEX);
      if (text && !ends) { push('regex', text); continue; }
      i = from;
      if (!ends || (text && [')', '}', '++', '--'].includes(previous.value) && /['"`/]/.test(text.slice(1, text.lastIndexOf('/')))))
        fail('cannot tell a regular expression from a division');
    }
    if ((text = take(NAME))) push('name', text);
    else if ((text = take(NUMBER))) push('number', text);
    else if ((text = take(STRING))) { line += text.split('\n').length - 1; push('string', text, start); }
    else if (source[i] === '`') { i++; push('punct', '`'); open.push(tokens.length - 1); }
    else if ((text = take(PUNCTUATOR))) {
      if (')]}'.includes(text)) {
        if (!open.length || CLOSERS[tokens[open.at(-1)].value] !== text) fail(`unbalanced ${text}`);
        close(text);
      } else {
        push('punct', text);
        if (CLOSERS[text]) open.push(tokens.length - 1);
      }
    } else fail(`cannot read ${JSON.stringify(source[i])}`);
  }
  if (open.length) fail(`unclosed ${tokens[open.at(-1)].value}`);
  return tokens;
}

const isPunct = (token, ...values) => token?.type === 'punct' && values.includes(token.value);
const isWord = (token, ...values) => token?.type === 'name' && values.includes(token.value);
const isAssignment = token => token?.type === 'punct' && token.value.endsWith('=') &&
  !['==', '===', '!=', '!==', '<=', '>='].includes(token.value);
const isMember = (tokens, i) => isPunct(tokens[i - 1], '.', '?.');

/** True when the bracket at `i` belongs to a destructuring pattern or a parameter list. */
function isBindingList(tokens, i) {
  for (; i >= 0 && isPunct(tokens[i], '(', '{', '['); i = tokens[i].parent) {
    const after = tokens[tokens[i].match + 1];
    if (isPunct(tokens[i], '('))
      return !isWord(tokens[i - 1], 'if', 'while', 'for', 'switch', 'with') && isPunct(after, '{', '=>', ':');
    if (isPunct(after, '=') || isWord(after, 'of', 'in')) return true;
  }
  return false;
}

/** True unless the name at `i` is certainly a read. A doubtful use counts as a binding. */
function mayBind(tokens, i) {
  if (isWord(tokens[i - 1], 'const', 'let', 'var', 'function', 'class', 'import', 'as') || isPunct(tokens[i - 1], '++', '--')) return true;
  if (isAssignment(tokens[i + 1]) || isPunct(tokens[i + 1], '=>', '++', '--') || isWord(tokens[i + 1], 'of', 'in')) return true;
  return isBindingList(tokens, tokens[i].parent);
}

/** Uses of a variable in one block. Property names after a dot and object keys are not uses. */
function usesIn(tokens, name, from, to) {
  const uses = [];
  for (let i = from; i < to; i++) {
    if (!isWord(tokens[i], name) || isMember(tokens, i)) continue;
    if (isPunct(tokens[i + 1], ':') && isPunct(tokens[i - 1], '{', ',') && isPunct(tokens[tokens[i].parent], '{')) continue;
    uses.push(i);
  }
  return uses;
}

/** The only `const name = ...` visible at `at`, or null when another binding might be meant. */
function constDeclaration(tokens, name, at) {
  for (let block = tokens[at].parent; ; block = tokens[block].parent) {
    if (block >= 0 && !isPunct(tokens[block], '{')) continue;
    const uses = usesIn(tokens, name, block + 1, block < 0 ? tokens.length : tokens[block].match);
    const found = uses.filter(i => isWord(tokens[i - 1], 'const') && isPunct(tokens[i + 1], '=') && tokens[i].parent === block);
    if (found.length) {
      const others = uses.filter(i => i !== found[0]);
      return found.length === 1 && !others.some(i => mayBind(tokens, i)) ? { index: found[0], others } : null;
    }
    if (block < 0) return null;
  }
}

const isLiteral = (tokens, i) => tokens[i]?.type === 'string' || (isPunct(tokens[i], '`') && tokens[i].match === i + 1);
const literalEnd = (tokens, i) => tokens[i].type === 'string' ? i + 1 : i + 2;

/** Index of the depth-0 `?` when a conditional expression starts at `i`, else -1. */
function conditionEnd(tokens, i) {
  if (isWord(tokens[i], 'yield')) return -1;
  for (let k = i; k < tokens.length; k++) {
    const token = tokens[k];
    if (isPunct(token, '?')) return k > i ? k : -1;
    if (isPunct(token, ';', ',', ':', '=>', ')', ']', '}') || isAssignment(token)) return -1;
    // A line break between two operands can end the statement.
    if (k > i && token.line > tokens[k - 1].line && (token.type !== 'punct' || isPunct(token, '++', '--')) &&
        (tokens[k - 1].type !== 'punct' || isPunct(tokens[k - 1], ')', ']', '}', '`'))) return -1;
    if (token.match > k) k = token.match;
  }
  return -1;
}

/** End of a flat object or array of string literals at `i`, else -1. */
function literalTableEnd(tokens, i) {
  if (!isPunct(tokens[i], '{', '[')) return -1;
  const end = tokens[i].match;
  for (let k = i + 1; k < end;) {
    if (isPunct(tokens[i], '{')) {
      if (tokens[k].type === 'punct' || isWord(tokens[k], '__proto__') || !isPunct(tokens[k + 1], ':')) return -1;
      k += 2;
    }
    if (!isLiteral(tokens, k)) return -1;
    k = literalEnd(tokens, k);
    if (k < end && !isPunct(tokens[k], ',')) return -1;
    k++;
  }
  return end + 1;
}

/** True when `name` is a const table of string literals that nothing in view can change. */
function isClosedTable(tokens, name, at) {
  const declaration = constDeclaration(tokens, name, at);
  if (!declaration) return false;
  const start = declaration.index + 2;
  if (isWord(tokens[start], 'Object') && isPunct(tokens[start + 1], '.') && isWord(tokens[start + 2], 'freeze') && isPunct(tokens[start + 3], '('))
    return literalTableEnd(tokens, start + 4) === tokens[start + 3].match && endsStatement(tokens, tokens[start + 3].match + 1);
  const end = literalTableEnd(tokens, start);
  if (end < 0 || !endsStatement(tokens, end) || isWord(tokens[declaration.index - 2], 'export')) return false;
  return declaration.others.every(i => {
    if (isWord(tokens[i - 1], 'in')) return !isPunct(tokens[i + 1], '[', '.', '?.', '(', '`');
    if (!isPunct(tokens[i + 1], '[') || isPunct(tokens[i - 1], '++', '--')) return false;
    const after = tokens[tokens[i + 1].match + 1];
    return !isAssignment(after) && !isPunct(after, '++', '--', '.', '?.', '(', '[', '`') && !isWord(after, 'of', 'in') &&
      !isBindingList(tokens, tokens[i].parent);
  });
}

function endsStatement(tokens, i) {
  return i >= tokens.length || isPunct(tokens[i], ';', '}') ||
    (tokens[i].line > tokens[i - 1].line && tokens[i].type === 'name' && !isWord(tokens[i], 'in', 'instanceof'));
}

/** End of an expression at `i` whose every outcome is a string literal in the source, else -1. */
function closedEnd(tokens, i) {
  const question = conditionEnd(tokens, i);
  if (question >= 0) {
    const colon = closedEnd(tokens, question + 1);
    return colon >= 0 && isPunct(tokens[colon], ':') ? closedEnd(tokens, colon + 1) : -1;
  }
  if (isLiteral(tokens, i)) return literalEnd(tokens, i);
  let end = -1;
  if (isPunct(tokens[i], '(')) {
    if (closedEnd(tokens, i + 1) === tokens[i].match) end = tokens[i].match + 1;
  } else if (tokens[i]?.type === 'name' && isPunct(tokens[i + 1], '[') && isClosedTable(tokens, tokens[i].value, i)) {
    end = tokens[i + 1].match + 1;
  }
  return end >= 0 && isPunct(tokens[end], '??', '||') ? closedEnd(tokens, end + 1) : end;
}

function isClosedAllowlist(tokens, name, at) {
  const declaration = constDeclaration(tokens, name, at);
  if (!declaration) return false;
  const end = closedEnd(tokens, declaration.index + 2);
  return end >= 0 && endsStatement(tokens, end);
}

/** Calls like `x.prepare(...)`. `bound` marks `.prepare(...).all(...)` and similar, which take values and not SQL. */
function databaseCalls(tokens) {
  const calls = [];
  tokens.forEach((token, i) => {
    if (token.type !== 'name' || !SQL_METHODS.has(token.value.replace(/^#/, '')) || !isMember(tokens, i)) return;
    const paren = isPunct(tokens[i + 1], '?.') ? i + 2 : i + 1;
    if (!isPunct(tokens[paren], '(')) return;
    let bound = false;
    for (let k = i - 2; !bound && isWord(token, 'run', 'get', 'all') && isPunct(tokens[k], ')') && isMember(tokens, tokens[k].match - 1); k = tokens[k].match - 3)
      bound = isWord(tokens[tokens[k].match - 1], 'prepare');
    calls.push({ index: i, line: token.line, argument: paren + 1, end: tokens[paren].match, bound });
  });
  return calls;
}

/** Names that receive a SQL call, plus the names they are copied to with `x = db`. */
function databaseHandles(tokens) {
  const handles = new Set(databaseCalls(tokens).filter(({ index }) => isWord(tokens[index], 'prepare', 'exec', 'query', 'execute'))
    .map(({ index }) => tokens[index - 2]).filter(token => token.type === 'name' && !isWord(token, 'this', 'super')).map(token => token.value));
  for (let size = -1; size < handles.size;) {
    size = handles.size;
    tokens.forEach((token, i) => {
      if (token.type === 'name' && handles.has(token.value) && isPlainCopy(tokens, i)) handles.add(tokens[copyStart(tokens, i) - 2].value);
    });
  }
  return handles;
}

/** First token of a dotted path such as `this.db` that ends at `i`. */
function copyStart(tokens, i) {
  while (isPunct(tokens[i - 1], '.') && tokens[i - 2]?.type === 'name') i -= 2;
  return i;
}

/** True for `x = db` as a whole statement, where uses of `x` can be followed. */
function isPlainCopy(tokens, i) {
  const start = copyStart(tokens, i);
  return isPunct(tokens[start - 1], '=') && tokens[start - 2]?.type === 'name' && endsStatement(tokens, i + 1);
}

/** True when the handle at `i` goes somewhere that this check does not follow. A doubtful use counts. */
function handleEscapes(tokens, i) {
  const next = tokens[i + 1];
  const before = tokens[i - 1];
  const parent = tokens[tokens[i].parent];
  if (isPunct(next, '.', '?.', '[') || isPlainCopy(tokens, i)) return false;
  if (isPunct(next, '=') || isPunct(before, '!') || isWord(before, 'const', 'let', 'var', 'import', 'as', 'typeof')) return false;
  if (isPunct(parent, '(')) {
    const after = tokens[parent.match + 1];
    const test = isWord(tokens[tokens[i].parent - 1], 'if', 'while');
    if (test && parent.match === i + 1 && before === parent) return false;
    // A parameter, written `(db, x) =>`, `(db) {` or `(db: Database`.
    if (isPunct(before, '(', ',') && !test && (isPunct(after, '{', '=>') || isPunct(next, ':'))) return false;
  }
  if (isPunct(next, '=>')) return false;
  if (isPunct(parent, '{') && isPunct(before, '{', ',')) {
    if (isPunct(next, ':') || isWord(tokens[tokens[i].parent - 1], 'import')) return false;
    return !isBindingList(tokens, tokens[i].parent);
  }
  return true;
}

/** Ways to reach a database method that the call scan cannot follow. */
function untrackedAccess(tokens) {
  const found = [];
  const add = (i, what) => found.push({ line: tokens[i].line, what });
  const handles = databaseHandles(tokens);
  // A method copied into a variable is reported where it is copied, so calls to that variable are not reported again.
  const declared = new Set(tokens.filter((token, i) => token.type === 'name' && isWord(tokens[i - 1], 'function', 'const', 'let', 'var'))
    .map(token => token.value));
  const isMethod = token => token?.type === 'name' && SQL_METHODS.has(token.value.replace(/^#/, ''));
  tokens.forEach((token, i) => {
    const next = tokens[i + 1];
    if (token.type === 'name' && handles.has(token.value) && handleEscapes(tokens, i))
      add(i, `database handle "${token.value}" is passed on or copied`);
    if (isMethod(token) && isMember(tokens, i)) {
      if (isPunct(next, '(') || (isPunct(next, '?.') && isPunct(tokens[i + 2], '('))) return;
      if (isPunct(next, '.', '?.') && tokens[i + 2]?.type === 'name' && !isWord(tokens[i + 2], 'bind', 'call', 'apply')) return;
      add(i, `method "${token.value}" is used without a direct call`);
    } else if (isMethod(token)) {
      const parent = tokens[token.parent];
      if (isPunct(parent, '{') && isPunct(tokens[i - 1], '{', ',') && isPunct(next, ',', '}', ':', '=') && isBindingList(tokens, token.parent))
        add(i, `method "${token.value}" is taken out of its object`);
      else if (isPunct(next, '(') && !declared.has(token.value) && !isPunct(tokens[next.match + 1], '{', ':'))
        add(i, `"${token.value}" is called without its object`);
    } else if (isPunct(token, '[')) {
      const before = tokens[i - 1];
      const receiver = isPunct(before, '?.') ? tokens[i - 2] : before;
      if (!(receiver?.type === 'name' && !REGEX_KEYWORDS.has(receiver.value)) && !isPunct(receiver, ')', ']', '}', '`')) return;
      const after = tokens[token.match + 1];
      const called = isPunct(after, '(', '`') || (isPunct(after, '?.') && isPunct(tokens[token.match + 2], '('));
      const simple = token.match === i + 2 && ['string', 'number'].includes(next.type) ? next : null;
      const known = simple && !simple.value.includes('\\');
      if (known ? SQL_METHODS.has(simple.value.slice(1, -1)) : called || handles.has(receiver.value))
        add(i, 'a computed property may reach a database method');
    } else if (isWord(token, 'eval', 'Function') && isPunct(next, '(') && !isMember(tokens, i)) {
      add(i, `"${token.value}" runs code that this check cannot read`);
    }
  });
  return found;
}

/** Reason the SQL argument of a call does not fit its claimed mode, or null. */
function argumentProblem(tokens, call, mode) {
  const { argument, end } = call;
  if (isLiteral(tokens, argument)) {
    const after = literalEnd(tokens, argument);
    if (after === end || isPunct(tokens[after], ',')) return null;
  }
  const template = isPunct(tokens[argument], '`') ? tokens[argument].match : -1;
  const whole = template >= 0 && (template + 1 === end || isPunct(tokens[template + 1], ','));
  if (mode === 'allowlist' && whole) {
    for (let i = argument + 1; i < template; i = tokens[i].match + 1) {
      const name = tokens[i + 1];
      if (tokens[i].match !== i + 2 || name.type !== 'name' || !isClosedAllowlist(tokens, name.value, i))
        return `interpolates "${tokens.slice(i + 1, tokens[i].match).map(t => t.value).join(' ')}", which is not a const with only string-literal outcomes`;
    }
    return null;
  }
  let joined = template >= 0;
  for (let i = argument; i < end && !isPunct(tokens[i], ','); i = Math.max(i, tokens[i].match) + 1) joined ||= isPunct(tokens[i], '+', '`');
  return joined ? 'contains string interpolation or concatenation' : 'has a SQL argument that is not a plain string literal';
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function validateSchema(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new Error('Provenance manifest must be a JSON object');
  }
  if (doc.schemaVersion !== 1) {
    throw new Error('Provenance schemaVersion must be 1');
  }
  if (doc.bugClass !== 'sqli') {
    throw new Error('Provenance bugClass must be "sqli"');
  }
  if (doc.claim !== undefined && !VALID_CLAIMS.has(doc.claim)) {
    throw new Error('Provenance claim must be "no-injection" or "counterexample"');
  }
  if (typeof doc.sourceRoot !== 'string' || !doc.sourceRoot.trim()) {
    throw new Error('Provenance sourceRoot is required');
  }
  if (typeof doc.modelFile !== 'string' || !doc.modelFile.trim()) {
    throw new Error('Provenance modelFile is required');
  }
  if (typeof doc.modelSha256 !== 'string' || !SHA256_HEX.test(doc.modelSha256)) {
    throw new Error('Provenance modelSha256 must be a 64-character lowercase hex digest');
  }
  if (!Array.isArray(doc.sourceFiles) || !doc.sourceFiles.length) {
    throw new Error('Provenance sourceFiles must be a nonempty array');
  }
  for (const [idx, entry] of doc.sourceFiles.entries()) {
    if (!entry || typeof entry.path !== 'string' || !entry.path.trim() ||
        typeof entry.sha256 !== 'string' || !SHA256_HEX.test(entry.sha256)) {
      throw new Error(`Invalid sourceFiles[${idx}] entry`);
    }
  }
  if (!Array.isArray(doc.sinks)) {
    throw new Error('Provenance sinks must be an array');
  }
  for (const [idx, sink] of doc.sinks.entries()) {
    if (!sink || typeof sink.id !== 'string' || !sink.id.trim() ||
        typeof sink.file !== 'string' || !sink.file.trim() ||
        !Number.isSafeInteger(sink.line) || sink.line < 1 ||
        typeof sink.api !== 'string' || !sink.api.trim() ||
        typeof sink.leanSymbol !== 'string' || !sink.leanSymbol.trim() ||
        !VALID_MODES.has(sink.mode) ||
        typeof sink.snippet !== 'string' || !sink.snippet.trim()) {
      throw new Error(`Invalid sinks[${idx}] entry`);
    }
  }
  if (!Array.isArray(doc.exclusions)) {
    throw new Error('Provenance exclusions must be an array');
  }
  for (const [idx, excl] of doc.exclusions.entries()) {
    if (!excl || typeof excl.file !== 'string' || !excl.file.trim() ||
        !Number.isSafeInteger(excl.line) || excl.line < 1 ||
        typeof excl.snippet !== 'string' || !excl.snippet.trim() ||
        typeof excl.reason !== 'string' || !excl.reason.trim()) {
      throw new Error(`Invalid exclusions[${idx}] entry`);
    }
  }
  if (!Array.isArray(doc.assumptions) || !doc.assumptions.length ||
      doc.assumptions.some(item => typeof item !== 'string' || !item.trim())) {
    throw new Error('Provenance assumptions must be a nonempty array of strings');
  }
}

function checkLocationEntry(entry, label, sourceCache, errors) {
  const cached = sourceCache.get(entry.file);
  if (!cached) {
    errors.push(`${label} references file not listed in sourceFiles: ${entry.file}`);
    return null;
  }
  if (entry.line < 1 || entry.line > cached.lines.length) {
    errors.push(`${label} line ${entry.line} is out of range for ${entry.file} (1..${cached.lines.length})`);
    return null;
  }
  const lineText = cached.lines[entry.line - 1];
  if (!lineText.includes(entry.snippet.trim())) {
    errors.push(`${label} snippet mismatch at ${entry.file}:${entry.line}`);
    return null;
  }
  return cached;
}

async function listScripts(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules' && !entry.name.startsWith('.')) files.push(...await listScripts(full));
    } else if (/\.[cm]?[jt]sx?$/.test(entry.name)) files.push(full);
  }
  return files;
}

/**
 * `projectRoot` is the FVA root, which holds the Lean model. `sourceBase` is the folder
 * that the source paths of the manifest are relative to: the FVA root for a manifest
 * inside it, such as the bundled examples, and the folder of the manifest otherwise.
 */
export async function checkModelProvenance(provenancePath, { projectRoot = DEFAULT_PROJECT_ROOT, sourceBase, cwd = projectRoot } = {}) {
  const modelRoot = path.resolve(projectRoot);
  const absProvenancePath = path.resolve(cwd, provenancePath);
  const raw = await readFile(absProvenancePath, 'utf8').catch(error => { throw new Error(`Cannot read the manifest ${absProvenancePath}: ${error.message}`); });
  let doc;
  try { doc = JSON.parse(raw); } catch (error) { throw new Error(`${absProvenancePath} is not valid JSON: ${error.message}`); }
  const inFva = !path.relative(await realpath(modelRoot), await realpath(absProvenancePath)).startsWith('..');
  const root = path.resolve(sourceBase ?? (inFva ? modelRoot : path.dirname(absProvenancePath)));
  validateSchema(doc);

  const errors = [];
  const warnings = [];

  // The source files must exist below the folder that the user named.
  const absSourceRoot = resolveInsideRoot(root, doc.sourceRoot, 'sourceRoot');
  if (!(await stat(absSourceRoot).catch(() => null))?.isDirectory())
    throw new Error(`sourceRoot ${doc.sourceRoot} is not a folder in ${root}. Paths in the manifest are relative to that folder; use --project to name another one.`);

  // 1. Load and hash-check modelFile + definition-only check
  const absModelPath = resolveInsideRoot(modelRoot, doc.modelFile, 'modelFile');
  let modelSource = '';
  let actualModelSha = null;
  try {
    modelSource = await readFile(absModelPath, 'utf8');
    actualModelSha = sha256(modelSource);
    if (actualModelSha !== doc.modelSha256) {
      errors.push(`Model SHA-256 mismatch for ${doc.modelFile}: expected ${doc.modelSha256}, got ${actualModelSha}`);
    }
    try {
      validateModelDefinitionSource(modelSource, doc.modelFile);
    } catch (error) {
      errors.push(error.message);
    }
  } catch (error) {
    errors.push(`Cannot read modelFile ${doc.modelFile}: ${error.message}`);
  }
  const strippedModel = stripLeanComments(modelSource);

  // 2. Load and hash-check sourceFiles
  const sourceCache = new Map();
  for (const entry of doc.sourceFiles) {
    if (sourceCache.has(entry.path)) {
      errors.push(`Duplicate sourceFiles entry: ${entry.path}`);
      continue;
    }
    const absFile = resolveInsideRoot(root, entry.path, `sourceFiles[${entry.path}]`);
    try {
      const content = await readFile(absFile, 'utf8');
      const actualSha = sha256(content);
      if (actualSha !== entry.sha256) {
        errors.push(`Source SHA-256 mismatch for ${entry.path}: expected ${entry.sha256}, got ${actualSha}`);
      }
      const lines = content.split(/\r?\n/);
      sourceCache.set(entry.path, { lines, tokens: [], calls: [] });
      try {
        const tokens = scanJs(content);
        sourceCache.set(entry.path, { lines, tokens, calls: databaseCalls(tokens) });
      } catch (error) {
        errors.push(`Cannot scan source file ${entry.path} as JavaScript: ${error.message}`);
      }
    } catch (error) {
      errors.push(`Cannot read source file ${entry.path}: ${error.message}`);
    }
  }

  const claim = doc.claim ?? 'no-injection';
  const coveredLocations = new Set();
  const excludedLocations = new Set();

  // 3. Check sinks: file:line, snippet, Lean symbol, and the SQL argument against the claimed mode
  for (const sink of doc.sinks) {
    const label = `sink "${sink.id}"`;
    const cached = checkLocationEntry(sink, label, sourceCache, errors);
    coveredLocations.add(`${sink.file}:${sink.line}`);

    const symPattern = new RegExp(`\\b(?:def|inductive|structure)\\s+${escapeRegExp(sink.leanSymbol)}(?![\\w.'])`, 'g');
    const symbols = [...strippedModel.matchAll(symPattern)];
    if (modelSource && !symbols.length) {
      errors.push(`${label} references missing Lean symbol "${sink.leanSymbol}" in ${doc.modelFile}`);
    }
    for (const symbol of symbols) {
      const rest = strippedModel.slice(symbol.index + symbol[0].length);
      const next = rest.search(/^\s*(?:@\[|(?:private|protected|noncomputable|partial|abbrev|def|inductive|structure|instance|namespace|section|open|end)\b)/m);
      const interpolates = /\binterpolated\b/.test(next < 0 ? rest : rest.slice(0, next));
      if (interpolates !== (sink.mode === 'interpolated'))
        errors.push(`${label} claims mode "${sink.mode}" but Lean symbol "${sink.leanSymbol}" ${interpolates ? 'uses' : 'does not use'} interpolated parts`);
    }

    if (sink.mode === 'interpolated') {
      if (claim === 'no-injection') errors.push(`${label} is interpolated, which cannot support the claim "no-injection"`);
      continue;
    }
    if (!cached) continue;
    const calls = cached.calls.filter(call => call.line === sink.line && !call.bound);
    if (!calls.length) errors.push(`${label} has no database call that this check recognizes at ${sink.file}:${sink.line}`);
    for (const call of calls) {
      const problem = argumentProblem(cached.tokens, call, sink.mode);
      if (problem) errors.push(`${label} claims mode "${sink.mode}" but ${sink.file}:${sink.line} ${problem}`);
    }
  }

  // 4. Check exclusions: file:line, snippet
  for (const [idx, excl] of doc.exclusions.entries()) {
    const cached = checkLocationEntry(excl, `exclusions[${idx}]`, sourceCache, errors);
    coveredLocations.add(`${excl.file}:${excl.line}`);
    excludedLocations.add(`${excl.file}:${excl.line}`);
    if (cached?.calls.some(call => call.line === excl.line && !call.bound && argumentProblem(cached.tokens, call, 'parameterized')))
      warnings.push(`exclusions[${idx}] skips a call whose argument is not a string literal at ${excl.file}:${excl.line}; a person must confirm the reason`);
  }

  // 5. Syntactic DB sink coverage scan. Only an explicit exclusion covers access that cannot be followed.
  for (const [filePath, { lines, tokens, calls }] of sourceCache.entries()) {
    for (const line of new Set(calls.filter(call => !call.bound).map(call => call.line))) {
      if (!coveredLocations.has(`${filePath}:${line}`))
        errors.push(`Unmodeled database sink at ${filePath}:${line}: ${lines[line - 1].trim()}`);
    }
    for (const { line, what } of untrackedAccess(tokens)) {
      if (!excludedLocations.has(`${filePath}:${line}`))
        errors.push(`Untracked database access at ${filePath}:${line}: ${what}. Rewrite it or list it in exclusions with a reason`);
    }
  }

  // 6. Files under sourceRoot that the manifest leaves out are not scanned. Say so.
  const unlisted = (await listScripts(path.resolve(root, doc.sourceRoot)))
    .map(file => path.relative(root, file).split(path.sep).join('/')).filter(file => !sourceCache.has(file)).sort();
  if (unlisted.length) {
    warnings.push(`${unlisted.length} script file(s) under ${doc.sourceRoot} are not in sourceFiles and were not scanned: ` +
      unlisted.slice(0, 10).join(', ') + (unlisted.length > 10 ? ', ...' : ''));
  }

  const ok = errors.length === 0;
  return {
    ok,
    status: ok ? 'OK' : 'FAILED',
    claim,
    note: REVIEW_NOTE,
    provenancePath: absProvenancePath,
    modelFile: doc.modelFile,
    modelSha256: actualModelSha,
    checkedSourceFiles: doc.sourceFiles.length,
    checkedSinks: doc.sinks.length,
    checkedExclusions: doc.exclusions.length,
    errors,
    warnings,
  };
}
