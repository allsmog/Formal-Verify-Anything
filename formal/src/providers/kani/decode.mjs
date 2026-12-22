// FVA-041 strict, bounded decoder for Kani "regular" text output.
// Pure: takes captured bytes or text and the recorded expectations, returns a typed
// result. It never infers success. Any malformed, contradictory, truncated or
// unrecognized material yields outcome "unknown" with the reasons listed.
//
// Two dialects are accepted, never mixed:
// - "kani-native": a transcript that starts with the "Kani Rust Verifier X.Y.Z"
//   banner. The grammar was checked against captured Kani 0.68.0 output run with
//   -Z concrete-playback --concrete-playback print. Every line after SUMMARY must
//   be recognized (see decode-native.mjs), the full harness path must match, the
//   per-harness and final summaries must be present and consistent, and each
//   concrete playback block is tied to the property class and description Kani
//   names for it. Cover playback is a reachability witness, never a counterexample.
// - "documented-shape": the earlier shape used by the synthetic offline fixtures,
//   kept with its original rules. A native banner cannot be removed to fall back to
//   it silently, because the two dialects render the property description
//   differently and a mismatch leaves the property check missing.

import { panicKindForMessage } from './types.mjs';
import { COVER_MESSAGE, PROPERTY_MESSAGE } from './harness.mjs';
import { CHECK_CLASS, SUMMARY_RE, VERSION_BANNER, parseByteList, parseNativeTail, parseParenCounts } from './decode-native.mjs';

export const DECODER_VERSION = 'fva.kani.decode/3';
export const DECODE_LIMITS = Object.freeze({ bytes: 4 * 1024 * 1024, lines: 200_000, lineChars: 16_384, checks: 10_000, playbackValues: 64 });
export const DIALECTS = Object.freeze({ native: 'kani-native', documented: 'documented-shape' });

const STATUSES = new Set(['SUCCESS', 'FAILURE', 'UNREACHABLE', 'UNDETERMINED', 'SATISFIED', 'UNSATISFIABLE']);
const SGR = /\u001b\[[0-9;]*m/g;
const RE = Object.freeze({
  harness: /^Checking harness (\S+)\.\.\.$/,
  // Native check names can contain spaces, e.g. "<impl std::cmp::PartialOrd for i8>::lt".
  check: /^Check (\d+): (\S(?:.*\S)?)$/,
  status: /^\s+- Status: (\S+)$/,
  description: /^\s+- Description: "(.*)"$/,
  location: /^\s+- Location: .+$/,
  playbackStart: /^\s*let concrete_vals: Vec<Vec<u8>> = vec!\[$/,
  playbackEnd: /^\s*\];$/,
  playbackComment: /^\s*\/\/ (.*)$/,
  playbackVec: /^\s*vec!\[([0-9, ]*)\],?$/,
  playbackFn: /^\s*fn kani_concrete_playback_([A-Za-z0-9_]+)\(\) \{$/,
});

function toText(input) {
  if (typeof input === 'string') {
    if (input.length > DECODE_LIMITS.bytes || Buffer.byteLength(input, 'utf8') > DECODE_LIMITS.bytes) return { error: 'output-too-large' };
    return { text: input };
  }
  if (!(input instanceof Uint8Array)) return { error: 'output-not-text' };
  if (input.length > DECODE_LIMITS.bytes) return { error: 'output-too-large' };
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(input) };
  } catch {
    return { error: 'malformed-utf8' };
  }
}

// Kani 0.68.0 prints an assert! message with its own quotes inside the quoted
// description (Description: ""fva:property""); the documented shape does not.
// A message may carry the subject digest the generator appends. Transcripts captured
// before that have the bare message: they still decode, with subjectSha256 null.
const BOUND = /^(fva:(?:property|reachable))(?::([0-9a-f]{64}))?$/;
function boundMessageOf(check, dialect) {
  const quoted = /^"(.*)"$/.exec(check.description);
  const asProperty = BOUND.exec(dialect === DIALECTS.native ? quoted?.[1] ?? '' : check.description);
  if (asProperty?.[1] === PROPERTY_MESSAGE) return { category: 'fva-property', subject: asProperty[2] ?? null };
  const asCover = BOUND.exec(check.description);
  return asCover?.[1] === COVER_MESSAGE ? { category: 'fva-cover', subject: asCover[2] ?? null } : null;
}

function categorize(check, dialect) {
  if (/\.unwind\.\d+$/.test(check.name) || check.description.startsWith('unwinding assertion')) return 'unwind';
  const bound = boundMessageOf(check, dialect);
  if (bound) return bound.category;
  if (check.status === 'SATISFIED' || check.status === 'UNSATISFIABLE' || /\.cover\.\d+$/.test(check.name)) return 'cover';
  if (panicKindForMessage(check.description)) return 'arithmetic';
  return 'other';
}

/** Documented-shape playback: exactly one headerless block. Returns status absent, decoded or unknown. */
function parsePlayback(lines, shortHarness) {
  const starts = [];
  lines.forEach((l, i) => { if (RE.playbackStart.test(l)) starts.push(i); });
  if (starts.length === 0) return { status: 'absent', values: [], reasons: [] };
  if (starts.length > 1) return { status: 'unknown', values: [], reasons: ['multiple-playback-blocks'] };
  const reasons = [];
  const fnNames = lines.map((l) => RE.playbackFn.exec(l)).filter(Boolean).map((m) => m[1]);
  if (fnNames.length > 1) reasons.push('multiple-playback-functions');
  if (fnNames.length === 1 && !fnNames[0].startsWith(`${shortHarness}_`)) reasons.push('playback-harness-mismatch');
  const values = [];
  let pendingComment = null;
  let closed = false;
  for (let i = starts[0] + 1; i < lines.length; i += 1) {
    const l = lines[i];
    if (RE.playbackEnd.test(l)) { closed = true; break; }
    const c = RE.playbackComment.exec(l);
    if (c) {
      if (pendingComment !== null) { reasons.push('playback-comment-without-value'); break; }
      pendingComment = c[1];
      continue;
    }
    const v = RE.playbackVec.exec(l);
    if (!v) { reasons.push('unrecognized-playback-line'); break; }
    const bytes = parseByteList(v[1]);
    if (!bytes) { reasons.push('invalid-playback-bytes'); break; }
    values.push({ bytes, comment: pendingComment });
    pendingComment = null;
    if (values.length > DECODE_LIMITS.playbackValues) { reasons.push('too-many-playback-values'); break; }
  }
  if (!closed && !reasons.length) reasons.push('unterminated-playback-block');
  if (pendingComment !== null && !reasons.length) reasons.push('playback-comment-without-value');
  return reasons.length ? { status: 'unknown', values: [], reasons } : { status: 'decoded', values, reasons };
}

/** Documented-shape summary: the original permissive line scan, unchanged. */
function parseDocumentedTail(lines, from, reasons) {
  const out = { failedLine: null, coverLine: null, verdicts: [], complete: null };
  for (let i = from; i < lines.length; i += 1) {
    const l = lines[i];
    const v = SUMMARY_RE.verdict.exec(l);
    if (v) { out.verdicts.push(v[1]); continue; }
    const f = SUMMARY_RE.failed.exec(l);
    if (f) {
      if (out.failedLine) reasons.push('repeated-summary');
      out.failedLine = { failed: Number(f[1]), of: Number(f[2]), ...parseParenCounts(f[3], reasons) };
      continue;
    }
    const cv = SUMMARY_RE.covers.exec(l);
    if (cv) {
      if (out.coverLine) reasons.push('repeated-cover-summary');
      out.coverLine = { satisfied: Number(cv[1]), of: Number(cv[2]) };
      continue;
    }
    const cm = SUMMARY_RE.complete.exec(l);
    if (cm) {
      if (out.complete) reasons.push('repeated-completion-line');
      out.complete = { verified: Number(cm[1]), failures: Number(cm[2]), total: Number(cm[3]) };
    }
  }
  return out;
}

function sameMultiset(a, b) {
  if (a.length !== b.length) return false;
  const sb = [...b].sort();
  return [...a].sort().every((x, i) => x === sb[i]);
}

/**
 * Native-only cross-checks between RESULTS and the parsed tail. Selects the
 * counterexample playback: only a non-cover block whose class and description name
 * a FAILURE check. Cover blocks are kept apart as reachability witnesses.
 */
function checkNative(result, tail, failures, expect) {
  const reasons = result.reasons;
  const harness = expect.harness;
  for (const c of result.checks) {
    if (!CHECK_CLASS.test(c.name)) reasons.push(`unrecognized-check-name-${c.number}`);
    if ((c.category === 'fva-property' || c.category === 'fva-cover') && !c.name.startsWith(`${harness}.`)) {
      reasons.push(`fva-check-outside-harness-${c.number}`);
    }
  }
  if (!tail.coverLine) reasons.push('cover-summary-missing');
  if (!tail.complete) reasons.push('completion-line-missing');
  if (!sameMultiset(tail.failedChecks, failures.map((c) => c.description))) reasons.push('failed-checks-list-mismatch');
  const failedVerdict = result.verdict === 'FAILED';
  if (failedVerdict ? !(tail.failedFor.length === 1 && tail.failedFor[0] === harness) : tail.failedFor.length) {
    reasons.push('harness-summary-mismatch');
  }
  if (failedVerdict && tail.info.includes('no-failing-harnesses')) reasons.push('info-contradicts-verdict');

  const counterexamples = [];
  const seen = new Set();
  for (const pb of tail.playbacks) {
    const key = `${pb.propertyClass}\u0000${pb.description}`;
    if (seen.has(key)) reasons.push('duplicate-playback-block');
    seen.add(key);
    if (pb.propertyClass === 'cover') {
      const covered = result.checks.some((c) => (c.category === 'cover' || c.category === 'fva-cover')
        && c.status === 'SATISFIED' && c.description === pb.description && CHECK_CLASS.exec(c.name)?.[1] === 'cover');
      if (!covered) reasons.push('cover-playback-unmatched');
      result.coverPlaybacks.push({ description: pb.description, values: pb.values });
      continue;
    }
    const matched = failures.filter((c) => CHECK_CLASS.exec(c.name)?.[1] === pb.propertyClass && c.description === pb.description);
    if (!matched.length) { reasons.push('playback-check-not-failed'); continue; }
    counterexamples.push({ ...pb, checks: matched.map((c) => c.number) });
  }
  if (counterexamples.length > 1) return { status: 'unknown', values: [], reasons: ['multiple-failure-playbacks'] };
  if (counterexamples.length === 0) return { status: 'absent', values: [], reasons: [] };
  const [pb] = counterexamples;
  return {
    status: 'decoded', values: pb.values, reasons: [],
    source: { propertyClass: pb.propertyClass, description: pb.description, checks: pb.checks },
  };
}

/**
 * Decode captured Kani output for one recorded harness.
 * @param {string|Uint8Array} output captured stdout (stderr is not interpreted)
 * @param {{harness: string, kaniVersion?: string}} expect harness path such as
 *   fva_kani::check_x; optional pinned Kani version, enforced on native transcripts
 */
export function decodeKaniOutput(output, expect) {
  const result = {
    decoder: DECODER_VERSION, dialect: null, toolVersion: null, outcome: 'unknown', reasons: [], harness: null, subjectSha256: null, verdict: null,
    checks: [], failures: [], unwindFailed: false, property: null, cover: null,
    summary: null, playback: { status: 'absent', values: [], reasons: [] }, coverPlaybacks: [],
  };
  const unknown = (...codes) => { result.reasons.push(...codes); return result; };
  if (typeof expect?.harness !== 'string' || !expect.harness) throw new TypeError('expected harness path is required');

  const t = toText(output);
  if (t.error) return unknown(t.error);
  if (t.text.includes('\0')) return unknown('nul-byte');
  const text = t.text.replace(SGR, '');
  // Tab, LF and CR are the only control characters admitted after colour removal.
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(text)) return unknown('control-characters');
  const lines = text.split('\n').map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l));
  if (lines.length > DECODE_LIMITS.lines) return unknown('too-many-lines');
  if (lines.some((l) => l.length > DECODE_LIMITS.lineChars)) return unknown('line-too-long');

  const banners = lines.flatMap((l, i) => (VERSION_BANNER.test(l) ? [i] : []));
  const native = banners.length > 0;
  result.dialect = native ? DIALECTS.native : DIALECTS.documented;
  if (native) {
    if (banners.length > 1) result.reasons.push('multiple-version-banners');
    if (banners[0] !== lines.findIndex((l) => l.trim() !== '')) result.reasons.push('version-banner-misplaced');
    const b = VERSION_BANNER.exec(lines[banners[0]]);
    result.toolVersion = { kani: b[1], flavor: b[2] ?? null };
    if (expect.kaniVersion !== undefined && expect.kaniVersion !== b[1]) result.reasons.push('kani-version-mismatch');
  }

  const shortHarness = expect.harness.split('::').at(-1);
  const harnesses = lines.map((l) => RE.harness.exec(l)).filter(Boolean).map((m) => m[1]);
  if (harnesses.length !== 1) result.reasons.push(harnesses.length ? 'multiple-harnesses' : 'harness-line-missing');
  else if (harnesses[0] !== expect.harness && (native || harnesses[0] !== shortHarness)) result.reasons.push('harness-mismatch');
  else result.harness = harnesses[0];

  const resultsAt = lines.flatMap((l, i) => (l === 'RESULTS:' ? [i] : []));
  const summaryAt = lines.flatMap((l, i) => (l === 'SUMMARY:' ? [i] : []));
  if (resultsAt.length !== 1 || summaryAt.length !== 1 || summaryAt[0] < resultsAt[0]) {
    return unknown(...(resultsAt.length !== 1 ? ['results-block-missing-or-repeated'] : []),
      ...(summaryAt.length !== 1 || summaryAt[0] < (resultsAt[0] ?? 0) ? ['summary-block-missing-or-misplaced'] : []));
  }
  if (native && harnesses.length === 1 && lines.findIndex((l) => RE.harness.test(l)) > resultsAt[0]) result.reasons.push('harness-line-misplaced');

  let cur = null;
  const finish = () => {
    if (!cur) return;
    if (cur.status === null || cur.description === null || (native && !cur.located)) result.reasons.push(`incomplete-check-${cur.number}`);
    else { delete cur.located; result.checks.push(cur); }
    cur = null;
  };
  for (let i = resultsAt[0] + 1; i < summaryAt[0]; i += 1) {
    const l = lines[i];
    if (l.trim() === '') continue;
    const head = RE.check.exec(l);
    if (head) {
      finish();
      const number = Number(head[1]);
      if (number !== result.checks.length + 1) result.reasons.push('check-numbering');
      if (number > DECODE_LIMITS.checks) return unknown('too-many-checks');
      cur = { number, name: head[2], status: null, description: null, located: false };
      continue;
    }
    if (!cur) { result.reasons.push('unrecognized-results-line'); continue; }
    const s = RE.status.exec(l);
    if (s) {
      if (cur.status !== null) result.reasons.push(`duplicate-status-${cur.number}`);
      else if (!STATUSES.has(s[1])) result.reasons.push(`unknown-status-${cur.number}`);
      else cur.status = s[1];
      continue;
    }
    const d = RE.description.exec(l);
    if (d) {
      if (cur.description !== null) result.reasons.push(`duplicate-description-${cur.number}`);
      else cur.description = d[1];
      continue;
    }
    if (RE.location.test(l)) {
      if (cur.located) result.reasons.push(`duplicate-location-${cur.number}`);
      cur.located = true;
      continue;
    }
    result.reasons.push('unrecognized-results-line');
  }
  finish();
  for (const c of result.checks) c.category = categorize(c, result.dialect);

  const tail = native
    ? parseNativeTail(lines, summaryAt[0] + 1, { harness: expect.harness, short: shortHarness, maxValues: DECODE_LIMITS.playbackValues })
    : parseDocumentedTail(lines, summaryAt[0] + 1, result.reasons);
  if (native) result.reasons.push(...tail.reasons);
  const { failedLine, coverLine, complete } = tail;
  if (tail.verdicts.length !== 1) result.reasons.push(tail.verdicts.length ? 'multiple-verdicts' : 'verdict-missing');
  else result.verdict = tail.verdicts[0];
  result.summary = { failedLine, coverLine, complete };

  const by = (pred) => result.checks.filter(pred);
  const failures = by((c) => c.status === 'FAILURE');
  const covers = by((c) => c.category === 'cover' || c.category === 'fva-cover');
  const nonCover = result.checks.length - covers.length;
  if (!failedLine) result.reasons.push('failure-count-missing');
  else {
    if (failedLine.failed !== failures.length) result.reasons.push('failure-count-mismatch');
    if (failedLine.of !== nonCover && (native || failedLine.of !== result.checks.length)) result.reasons.push('check-count-mismatch');
    if (failedLine.unreachable !== by((c) => c.status === 'UNREACHABLE' && c.category !== 'cover' && c.category !== 'fva-cover').length
      && failedLine.unreachable !== by((c) => c.status === 'UNREACHABLE').length) result.reasons.push('unreachable-count-mismatch');
    if (failedLine.undetermined !== by((c) => c.status === 'UNDETERMINED').length) result.reasons.push('undetermined-count-mismatch');
  }
  if (coverLine && (coverLine.of !== covers.length || coverLine.satisfied !== by((c) => c.status === 'SATISFIED').length)) {
    result.reasons.push('cover-count-mismatch');
  }
  if (complete) {
    if (complete.total !== 1 || complete.verified + complete.failures !== 1) result.reasons.push('completion-line-inconsistent');
    else if ((complete.verified === 1) !== (result.verdict === 'SUCCESSFUL')) result.reasons.push('completion-verdict-contradiction');
  }
  if (result.verdict === 'SUCCESSFUL' && failures.length) result.reasons.push('verdict-contradicts-failed-checks');
  if (result.verdict === 'FAILED' && !failures.length) result.reasons.push('verdict-without-failed-check');

  const props = by((c) => c.category === 'fva-property');
  const fvaCovers = by((c) => c.category === 'fva-cover');
  if (props.length !== 1) result.reasons.push(props.length ? 'property-check-repeated' : 'property-check-missing');
  else result.property = props[0].status;
  if (fvaCovers.length !== 1) result.reasons.push(fvaCovers.length ? 'reachability-cover-repeated' : 'reachability-cover-missing');
  else result.cover = fvaCovers[0].status;
  if (props.length === 1 && fvaCovers.length === 1) {
    const [p, c] = [props[0], fvaCovers[0]].map((x) => boundMessageOf(x, result.dialect).subject);
    if (p !== c) result.reasons.push('subject-digest-inconsistent');
    else result.subjectSha256 = p;
  }
  if (by((c) => c.status === 'UNDETERMINED').length) result.reasons.push('undetermined-check');
  if (by((c) => (c.category === 'cover' || c.category === 'fva-cover') && !['SATISFIED', 'UNSATISFIABLE', 'UNREACHABLE'].includes(c.status)).length) {
    result.reasons.push('cover-status-invalid');
  }
  if (by((c) => c.category !== 'cover' && c.category !== 'fva-cover' && (c.status === 'SATISFIED' || c.status === 'UNSATISFIABLE')).length) {
    result.reasons.push('assertion-with-cover-status');
  }

  result.unwindFailed = failures.some((c) => c.category === 'unwind');
  result.failures = failures.filter((c) => c.category !== 'unwind').map((c) => ({
    number: c.number, name: c.name, category: c.category, description: c.description,
    panic: c.category === 'arithmetic' ? panicKindForMessage(c.description) : null,
  }));
  result.playback = native ? checkNative(result, tail, failures, expect) : parsePlayback(lines, shortHarness);

  if (result.reasons.length) return result;
  if (result.cover !== 'SATISFIED') {
    result.outcome = 'vacuous';
    result.reasons.push(`reachability-${result.cover.toLowerCase()}`);
  } else if (result.failures.length) {
    result.outcome = 'failure-reported';
  } else if (result.unwindFailed) {
    result.outcome = 'unwind-failure';
  } else if (result.property === 'UNREACHABLE') {
    result.outcome = 'vacuous';
    result.reasons.push('property-unreachable');
  } else if (result.property === 'SUCCESS' && result.verdict === 'SUCCESSFUL'
    && result.checks.every((c) => ['SUCCESS', 'SATISFIED', 'UNREACHABLE'].includes(c.status))) {
    result.outcome = 'bounded-success';
  } else {
    result.reasons.push('no-rule-matched');
  }
  return result;
}
