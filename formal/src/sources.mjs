import { createHash } from 'node:crypto';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GuardError, stripLeanComments } from './guard.mjs';
import { makeEvidence } from './evidence.mjs';
import { MODEL_DIRECTORY } from './models.mjs';

// Read-only evidence producers. Each one checks the claim it records: a citation
// is written only if the quoted text is on the cited lines, a model link only if
// the model defines the named definition, and a prior-art record states exactly
// what it searched.

export const SOURCE_KINDS = Object.freeze([
  'vendor-advisory', 'vendor-docs', 'code-comment', 'code', 'test', 'config-default', 'other',
]);

const MAX_CITED_LINES = 200;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SEARCH_FILES = 20000;
const MAX_HITS = 200;
const PRODUCER = { tool: 'fva', toolVersion: 2 };

const sha256 = data => createHash('sha256').update(data).digest('hex');
const normalize = text => text.replace(/\s+/gu, ' ').trim();

// The folders that the connected MCP client says are open. Some clients start a
// plugin's server in the plugin's own folder, so the current directory is not the project.
let clientRoots = [];

/** Take the answer to `roots/list`. Entries that are not absolute file URLs are ignored. */
export function setClientRoots(roots) {
  clientRoots = (Array.isArray(roots) ? roots : []).flatMap(item => {
    try { const url = new URL(item.uri); return url.protocol === 'file:' ? [fileURLToPath(url)] : []; }
    catch { return []; }
  });
  return clientRoots;
}

/** The directories citations may come from: the client's open folders, the current directory and FVA_SOURCE_ROOTS. */
export function sourceRoots(extra = []) {
  const fromEnv = (process.env.FVA_SOURCE_ROOTS ?? '').split(path.delimiter).filter(Boolean);
  return [...new Set([...clientRoots, process.cwd(), ...fromEnv, ...extra].map(root => path.resolve(root)))];
}

/** The same, for the file that the path really names, so a link cannot lead out of the roots. */
async function resolveReal(file, roots) {
  const found = resolveInside(file, roots);
  const real = await realpath(found.absolute).catch(() => null);
  if (real === null) return { ...found, real: null };
  const realRoots = await Promise.all(roots.map(root => realpath(root).catch(() => root)));
  if (!realRoots.some(root => real === root || real.startsWith(root === path.sep ? root : root + path.sep)))
    throw new GuardError(`${file} is a link to a place outside the source roots`);
  return { ...found, real };
}

function resolveInside(file, roots) {
  if (typeof file !== 'string' || !file) throw new GuardError('path must be a non-empty string');
  const absolute = path.isAbsolute(file) ? path.resolve(file) : path.resolve(roots[0], file);
  const root = roots.find(r => absolute === r || absolute.startsWith(r + path.sep));
  if (!root) throw new GuardError(`${file} is outside the source roots (${roots.join(', ')}); set FVA_SOURCE_ROOTS to add one`);
  return { absolute, relative: path.relative(root, absolute) || path.basename(absolute), root };
}

const lineNumber = (value, field) => {
  if (!Number.isSafeInteger(value) || value < 1) throw new GuardError(`${field} must be a positive integer`);
  return value;
};

/**
 * Cite lines of a real file. With `about: { model, definition }` the record also
 * links that model definition to these lines (predicate fva.model-fidelity).
 */
export async function citeSource({ path: file, lineStart, lineEnd, quote, sourceKind, about }, { roots = sourceRoots(), fvaRoot } = {}) {
  const start = lineNumber(lineStart, 'lineStart');
  const end = lineNumber(lineEnd, 'lineEnd');
  if (end < start) throw new GuardError('lineEnd must not be before lineStart');
  if (end - start + 1 > MAX_CITED_LINES) throw new GuardError(`cite at most ${MAX_CITED_LINES} lines`);
  if (!SOURCE_KINDS.includes(sourceKind)) throw new GuardError(`sourceKind must be one of: ${SOURCE_KINDS.join(', ')}`);
  if (typeof quote !== 'string' || normalize(quote).length < 8 || quote.length > 2000)
    throw new GuardError('quote must be 8 to 2000 characters of the cited text');
  const { absolute, relative } = await resolveReal(file, roots);
  const info = await stat(absolute).catch(() => null);
  if (!info?.isFile()) throw new GuardError(`${file} is not a readable file`);
  if (info.size > MAX_FILE_BYTES) throw new GuardError(`${file} is larger than ${MAX_FILE_BYTES} bytes`);
  const bytes = await readFile(absolute);
  const lines = bytes.toString('utf8').split('\n');
  if (end > lines.length) throw new GuardError(`${file} has only ${lines.length} lines`);
  const cited = lines.slice(start - 1, end).join('\n');
  if (!normalize(cited).includes(normalize(quote)))
    throw new GuardError(`the quote is not in lines ${start}-${end} of ${file}. Those lines read:\n${cited.slice(0, 800)}`);

  const payload = { path: relative, realPath: await realpath(absolute), lineStart: start, lineEnd: end,
    quote, fileSha256: sha256(bytes), sourceKind, matched: true };
  let predicateType = 'fva.source-citation';
  if (about !== undefined) {
    if (!fvaRoot) throw new GuardError('a model link needs the FVA root');
    const model = typeof about?.model === 'string' && /^[A-Z][A-Za-z0-9_]*$/u.test(about.model) ? about.model : null;
    const definition = typeof about?.definition === 'string' && /^[A-Za-z_][A-Za-z0-9_.']*$/u.test(about.definition) ? about.definition : null;
    if (!model || !definition) throw new GuardError('about needs { model: "ModelName", definition: "defName" }');
    const modelPath = path.join(fvaRoot, MODEL_DIRECTORY, `${model}.lean`);
    const modelText = await readFile(modelPath, 'utf8').catch(() => null);
    if (modelText === null) throw new GuardError(`model ${model} does not exist; write it with fva_write_model first`);
    const escaped = definition.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    if (!new RegExp(`^\\s*(?:@\\[[^\\]]*\\]\\s*)?(?:def|abbrev|structure|inductive|class|instance)\\s+${escaped}(?![A-Za-z0-9_'])`, 'mu').test(stripLeanComments(modelText)))
      throw new GuardError(`model ${model} does not define ${definition}`);
    Object.assign(payload, { model, definition, modelSha256: sha256(modelText) });
    predicateType = 'fva.model-fidelity';
  }
  return makeEvidence({ predicateType, producer: PRODUCER, confidence: 'derived', payload,
    coverage: { complete: true, scope: `lines ${start}-${end} of ${relative}` },
    limitations: predicateType === 'fva.model-fidelity'
      ? ['Links a model definition to the source lines it models. It shows the lines exist and the definition exists; a person must still check the definition is faithful.']
      : ['Shows the quoted text is on these lines of this file version. It does not show the code runs this way.'] });
}

async function* walk(directory, budget) {
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => null);
  if (entries === null) { budget.unread.push(directory); return; }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (budget.files >= MAX_SEARCH_FILES) { budget.truncated = true; return; }
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git') budget.excluded.push(full);
      else yield* walk(full, budget);
    } else if (entry.isFile()) { budget.files++; yield full; }
    // A link is not followed, so what it names was not searched.
    else if (entry.isSymbolicLink()) budget.unread.push(full);
  }
}

/** Search a declared corpus (advisories, changelogs, commit logs) and record what was covered. */
export async function searchPriorArt({ corpus, terms }, { roots = sourceRoots() } = {}) {
  if (!Array.isArray(corpus) || !corpus.length || corpus.length > 20) throw new GuardError('corpus must list 1 to 20 files or directories');
  if (!Array.isArray(terms) || !terms.length || terms.length > 20 || terms.some(t => typeof t !== 'string' || t.trim().length < 3))
    throw new GuardError('terms must list 1 to 20 search terms of at least 3 characters');
  const needles = terms.map(t => t.trim().toLowerCase());
  const budget = { files: 0, truncated: false, unread: [], excluded: [] };
  const digests = [];
  const hits = [];
  let skipped = 0, binaries = 0, bytesScanned = 0, hitsTruncated = false;
  const scanFile = async (file, root) => {
    const info = await stat(file).catch(() => null);
    if (!info?.isFile() || info.size > MAX_FILE_BYTES) { skipped++; return; }
    const bytes = await readFile(file).catch(() => null);
    if (bytes === null) { skipped++; return; }
    if (bytes.includes(0)) { binaries++; return; }
    bytesScanned += bytes.length;
    const relative = path.relative(root, file);
    digests.push(`${relative}\0${sha256(bytes)}`);
    bytes.toString('utf8').split('\n').forEach((text, index) => {
      const lower = text.toLowerCase();
      for (const [i, needle] of needles.entries()) if (lower.includes(needle)) {
        if (hits.length >= MAX_HITS) { hitsTruncated = true; return; }
        hits.push({ file: relative, line: index + 1, term: terms[i], text: text.trim().slice(0, 200) });
      }
    });
  };
  const searched = [];
  for (const item of corpus) {
    const { absolute, relative, root } = await resolveReal(item, roots);
    const info = await stat(absolute).catch(() => null);
    if (!info) throw new GuardError(`${item} does not exist`);
    searched.push(relative);
    if (info.isDirectory()) for await (const file of walk(absolute, budget)) await scanFile(file, root);
    else { budget.files++; await scanFile(absolute, root); }
  }
  digests.sort();
  skipped += budget.unread.length;
  const named = list => list.map(file => path.relative(roots[0], file)).slice(0, 20);
  return makeEvidence({ predicateType: 'fva.prior-art', producer: PRODUCER, confidence: 'derived',
    payload: { corpus: searched, terms, corpusSha256: sha256(digests.join('\n')), hits },
    // Binary files hold no text to search. A file that was too large or unreadable, or a cut hit list, leaves a gap.
    coverage: { complete: !budget.truncated && !hitsTruncated && skipped === 0 && digests.length > 0,
      filesScanned: digests.length, filesSkipped: skipped, binaryFiles: binaries, bytesScanned, hitsTruncated,
      ...(budget.unread.length ? { notSearched: named(budget.unread) } : {}), ...(budget.excluded.length ? { excluded: named(budget.excluded) } : {}),
      scope: `${digests.length} files under ${searched.join(', ')}` },
    limitations: ['A substring search. No hit means no listed file contains these terms; it does not prove the issue is unreported.'] });
}
