import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256, stripLeanComments, validateModelDefinitionSource } from './guard.mjs';

const DEFAULT_PROJECT_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SHA256_HEX = /^[0-9a-f]{64}$/;
const DB_SINK_CALL = /\.(?:prepare|exec|run|get|all|query|execute)\s*\(/;
const INTERPOLATION_OR_CONCAT = /\$\{|['"`]\s*\+|\+\s*['"`]/;
const VALID_MODES = new Set(['parameterized', 'interpolated', 'allowlist']);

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

/**
 * Strip JS-style line and block comments while keeping newlines so line numbers
 * stay aligned with the original file.
 */
export function stripJsComments(source) {
  let out = '';
  let i = 0;
  let inLineComment = false;
  let inBlockComment = false;
  let quote = null;
  let escaped = false;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false;
        out += '\n';
      } else {
        out += ' ';
      }
      i++;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        out += '  ';
        i += 2;
      } else {
        out += ch === '\n' ? '\n' : ' ';
        i++;
      }
      continue;
    }
    if (quote !== null) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      i++;
      continue;
    }
    if (ch === '/' && next === '/') {
      inLineComment = true;
      out += '  ';
      i += 2;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      out += '  ';
      i += 2;
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      quote = ch;
    }
    out += ch;
    i++;
  }
  return out;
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

export async function checkModelProvenance(provenancePath, { projectRoot = DEFAULT_PROJECT_ROOT } = {}) {
  const root = path.resolve(projectRoot);
  const absProvenancePath = path.isAbsolute(provenancePath)
    ? path.resolve(provenancePath)
    : path.resolve(root, provenancePath);
  const raw = await readFile(absProvenancePath, 'utf8');
  const doc = JSON.parse(raw);
  validateSchema(doc);

  const errors = [];
  const warnings = [];

  // Validate sourceRoot stays inside projectRoot
  resolveInsideRoot(root, doc.sourceRoot, 'sourceRoot');

  // 1. Load and hash-check modelFile + definition-only check
  const absModelPath = resolveInsideRoot(root, doc.modelFile, 'modelFile');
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
      const strippedLines = stripJsComments(content).split(/\r?\n/);
      sourceCache.set(entry.path, { content, lines, strippedLines });
    } catch (error) {
      errors.push(`Cannot read source file ${entry.path}: ${error.message}`);
    }
  }

  const coveredLocations = new Set();

  // 3. Check sinks: file:line, snippet, Lean symbol, parameterization sanity
  for (const sink of doc.sinks) {
    const label = `sink "${sink.id}"`;
    const cached = checkLocationEntry(sink, label, sourceCache, errors);
    coveredLocations.add(`${sink.file}:${sink.line}`);

    const symPattern = new RegExp(`\\b(?:def|inductive|structure)\\s+${escapeRegExp(sink.leanSymbol)}\\b`);
    if (modelSource && !symPattern.test(strippedModel)) {
      errors.push(`${label} references missing Lean symbol "${sink.leanSymbol}" in ${doc.modelFile}`);
    }

    if (cached && sink.mode === 'parameterized') {
      const sinkLine = cached.strippedLines[sink.line - 1] ?? '';
      if (INTERPOLATION_OR_CONCAT.test(sinkLine)) {
        errors.push(`${label} claims mode "parameterized" but ${sink.file}:${sink.line} contains string interpolation or concatenation`);
      } else {
        // Check up to 3 preceding lines for query construction into an argument variable
        const callArgMatch = sinkLine.match(/\.(?:prepare|exec|run|get|all|query|execute)\s*\(\s*([A-Za-z_$][A-Za-z0-9_$]*)/);
        const startIdx = Math.max(0, sink.line - 4);
        const preceding = cached.strippedLines.slice(startIdx, sink.line - 1).join('\n');
        if (callArgMatch) {
          const varName = escapeRegExp(callArgMatch[1]);
          const varAssign = new RegExp(`\\b(?:const|let|var)\\s+${varName}\\s*=\\s*[^;\\n]*(?:\\$\\{|['"\`]\\s*\\+|\\+\\s*['"\`])`);
          if (varAssign.test(preceding)) {
            errors.push(`${label} claims mode "parameterized" but query variable "${callArgMatch[1]}" is built with interpolation or concatenation above ${sink.file}:${sink.line}`);
          }
        } else if (INTERPOLATION_OR_CONCAT.test(preceding)) {
          warnings.push(`${label} is near interpolation or concatenation within 3 lines above ${sink.file}:${sink.line}; verify manually`);
        }
      }
    }
  }

  // 4. Check exclusions: file:line, snippet
  for (const [idx, excl] of doc.exclusions.entries()) {
    checkLocationEntry(excl, `exclusions[${idx}]`, sourceCache, errors);
    coveredLocations.add(`${excl.file}:${excl.line}`);
  }

  // 5. Syntactic DB sink coverage scan
  for (const [filePath, cached] of sourceCache.entries()) {
    for (let i = 0; i < cached.strippedLines.length; i++) {
      const lineNum = i + 1;
      if (DB_SINK_CALL.test(cached.strippedLines[i]) && !coveredLocations.has(`${filePath}:${lineNum}`)) {
        errors.push(`Unmodeled database sink at ${filePath}:${lineNum}: ${cached.lines[i].trim()}`);
      }
    }
  }

  const ok = errors.length === 0;
  return {
    ok,
    status: ok ? 'OK' : 'FAILED',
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
