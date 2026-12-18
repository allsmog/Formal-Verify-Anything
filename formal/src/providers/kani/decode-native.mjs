// FVA-041 strict grammar for the tail of a native Kani regular-output transcript
// (everything after "SUMMARY:"), checked against captured Kani 0.68.0 output run
// with -Z concrete-playback --concrete-playback print. Pure, bounded, no I/O.
//
// Every non-blank line after SUMMARY must be recognized, appear in the documented
// order and appear no more often than Kani prints it. Concrete playback blocks are
// parsed line by line and carry the property class and description Kani names in
// their "/// Check for" header, so a cover witness can be told apart from a
// counterexample. Anything else is reported as a reason; nothing is guessed.

export const SUMMARY_RE = Object.freeze({
  failed: /^ \*\* (\d+) of (\d+) failed(?: \(([^)]*)\))?$/,
  covers: /^ \*\* (\d+) of (\d+) cover properties satisfied(?: \(([^)]*)\))?$/,
  verdict: /^VERIFICATION:- (SUCCESSFUL|FAILED)$/,
  complete: /^Complete - (\d+) successfully verified harness(?:es)?, (\d+) failures?, (\d+) total\.$/,
});

export const VERSION_BANNER = /^Kani Rust Verifier (\d{1,4}\.\d{1,4}\.\d{1,4})(?: \(([a-z][a-z-]{0,31})\))?$/;
export const CHECK_CLASS = /\.([a-z][a-z_]{0,63})\.(\d+)$/;

const NATIVE = Object.freeze({
  failedCheck: /^Failed Checks: (.*)$/,
  file: /^ File: "[^"]+", line \d+, in \S.*$/,
  time: /^Verification Time: \d+(?:\.\d+)?(?:e-?\d+)?s$/,
  manual: /^Manual Harness Summary:$/,
  failedFor: /^Verification failed for - (\S+)$/,
  head: /^Concrete playback unit test for `([^`]+)`:$/,
  generated: /^\/\/\/ Test generated for harness `([^`]+)` ?$/,
  checkFor: /^\/\/\/ Check for `([a-z][a-z_]{0,63})`: "(.*)"$/,
  start: /^ {4}let concrete_vals: Vec<Vec<u8>> = vec!\[$/,
  comment: /^ {8}\/\/ (.*)$/,
  vec: /^ {8}vec!\[([0-9, ]*)\],$/,
  end: /^ {4}\];$/,
  run: /^ {4}kani::concrete_playback_run\(concrete_vals, ([A-Za-z0-9_]+)\);$/,
});

const INFO_LINES = new Map([
  ['INFO: To automatically add the concrete playback unit test(s) to the src code, run Kani with `--concrete-playback=inplace`.', 'inplace-hint'],
  ['INFO: The concrete playback feature never generated unit tests because there were no failing harnesses.', 'no-failing-harnesses'],
]);

const PHASE = Object.freeze({ failed: 0, cover: 1, failedChecks: 2, verdict: 3, time: 4, playback: 5, info: 6, manual: 7, failedFor: 8, complete: 9 });

/** Little-endian byte list from a concrete playback vec![...] body, or null when invalid. */
export function parseByteList(body) {
  const trimmed = body.trim();
  if (trimmed === '') return [];
  const parts = trimmed.split(',').map((s) => s.trim());
  if (parts.at(-1) === '') parts.pop();
  if (!parts.every((p) => /^(0|[1-9]\d{0,2})$/.test(p))) return null;
  const bytes = parts.map(Number);
  return bytes.every((b) => b <= 255) && bytes.length <= 16 ? bytes : null;
}

/** Parse "(N unreachable, M undetermined)" detail from a summary count line. */
export function parseParenCounts(text, reasons) {
  const out = { unreachable: 0, undetermined: 0 };
  if (text === undefined) return out;
  for (const part of text.split(',').map((s) => s.trim())) {
    const m = /^(\d+) (unreachable|undetermined)$/.exec(part);
    if (!m || out[m[2]]) { reasons.push('unrecognized-summary-detail'); continue; }
    out[m[2]] = Number(m[1]);
  }
  return out;
}

/**
 * Parse one concrete playback block starting at its "Concrete playback unit test" line.
 * Returns { block, next } or { error }.
 */
function parseBlock(lines, at, { harness, short, maxValues }) {
  let i = at;
  const line = () => (i < lines.length ? lines[i] : null);
  const expect = (test) => {
    const l = line();
    if (l === null) return { error: 'unterminated-playback-block' };
    const m = typeof test === 'string' ? (l === test ? [l] : null) : test.exec(l);
    if (!m) return { error: 'malformed-playback-block' };
    i += 1;
    return { m };
  };
  let r = expect(NATIVE.head); if (r.error) return r;
  if (r.m[1] !== harness) return { error: 'playback-harness-mismatch' };
  r = expect('```'); if (r.error) return r;
  r = expect(NATIVE.generated); if (r.error) return r;
  if (r.m[1] !== harness) return { error: 'playback-harness-mismatch' };
  r = expect('///'); if (r.error) return r;
  r = expect(NATIVE.checkFor); if (r.error) return r;
  const propertyClass = r.m[1];
  const description = r.m[2];
  for (const s of ['', '#[test]']) { r = expect(s); if (r.error) return r; }
  const fn = line();
  if (fn === null) return { error: 'unterminated-playback-block' };
  const prefix = `fn kani_concrete_playback_${short}_`;
  if (!fn.startsWith(prefix) || !/^\d{1,20}\(\) \{$/.test(fn.slice(prefix.length))) {
    return { error: fn.startsWith('fn kani_concrete_playback_') ? 'playback-harness-mismatch' : 'malformed-playback-block' };
  }
  i += 1;
  r = expect(NATIVE.start); if (r.error) return r;
  const values = [];
  let pendingComment = null;
  for (;;) {
    const l = line();
    if (l === null) return { error: 'unterminated-playback-block' };
    i += 1;
    if (NATIVE.end.test(l)) break;
    const c = NATIVE.comment.exec(l);
    if (c) {
      if (pendingComment !== null) return { error: 'playback-comment-without-value' };
      pendingComment = c[1];
      continue;
    }
    const v = NATIVE.vec.exec(l);
    if (!v) return { error: 'unrecognized-playback-line' };
    const bytes = parseByteList(v[1]);
    if (!bytes) return { error: 'invalid-playback-bytes' };
    values.push({ bytes, comment: pendingComment });
    pendingComment = null;
    if (values.length > maxValues) return { error: 'too-many-playback-values' };
  }
  if (pendingComment !== null) return { error: 'playback-comment-without-value' };
  r = expect(NATIVE.run); if (r.error) return r;
  if (r.m[1] !== short) return { error: 'playback-harness-mismatch' };
  for (const s of ['}', '```']) { r = expect(s); if (r.error) return r; }
  return { block: { propertyClass, description, values }, next: i };
}

/**
 * Parse the native tail. Lines from `from` to the end are all interpreted.
 * @returns {{failedLine, coverLine, verdicts: string[], complete, failedChecks: string[],
 *   playbacks: Array<{propertyClass, description, values}>, info: string[], manual: number,
 *   failedFor: string[], timed: number, reasons: string[]}}
 */
export function parseNativeTail(lines, from, { harness, short, maxValues }) {
  const out = {
    failedLine: null, coverLine: null, verdicts: [], complete: null, failedChecks: [], playbacks: [],
    info: [], manual: 0, failedFor: [], timed: 0, reasons: [],
  };
  const reasons = out.reasons;
  let phase = -1;
  const advance = (p, code) => {
    if (p < phase) reasons.push(`summary-out-of-order:${code}`);
    else phase = p;
  };
  for (let i = from; i < lines.length; i += 1) {
    const l = lines[i];
    if (l === '') continue;
    if (phase === PHASE.complete) { reasons.push('content-after-completion'); break; }
    let m = SUMMARY_RE.failed.exec(l);
    if (m) {
      advance(PHASE.failed, 'failed');
      if (out.failedLine) reasons.push('repeated-summary');
      out.failedLine = { failed: Number(m[1]), of: Number(m[2]), ...parseParenCounts(m[3], reasons) };
      continue;
    }
    if ((m = SUMMARY_RE.covers.exec(l))) {
      advance(PHASE.cover, 'cover');
      if (out.coverLine) reasons.push('repeated-cover-summary');
      if (m[3] !== undefined) reasons.push('unrecognized-summary-detail');
      out.coverLine = { satisfied: Number(m[1]), of: Number(m[2]) };
      continue;
    }
    if ((m = NATIVE.failedCheck.exec(l))) {
      advance(PHASE.failedChecks, 'failed-checks');
      if (i + 1 < lines.length && NATIVE.file.test(lines[i + 1])) i += 1;
      else reasons.push('failed-check-location-missing');
      out.failedChecks.push(m[1]);
      continue;
    }
    if ((m = SUMMARY_RE.verdict.exec(l))) {
      advance(PHASE.verdict, 'verdict');
      out.verdicts.push(m[1]);
      continue;
    }
    if (NATIVE.time.test(l)) {
      advance(PHASE.time, 'time');
      out.timed += 1;
      continue;
    }
    if (NATIVE.head.test(l)) {
      advance(PHASE.playback, 'playback');
      const b = parseBlock(lines, i, { harness, short, maxValues });
      if (b.error) { reasons.push(b.error); break; }
      out.playbacks.push(b.block);
      i = b.next - 1;
      continue;
    }
    if (INFO_LINES.has(l)) {
      advance(PHASE.info, 'info');
      const code = INFO_LINES.get(l);
      if (out.info.includes(code)) reasons.push('repeated-info-line');
      out.info.push(code);
      continue;
    }
    if (NATIVE.manual.test(l)) {
      advance(PHASE.manual, 'manual');
      out.manual += 1;
      continue;
    }
    if ((m = NATIVE.failedFor.exec(l))) {
      advance(PHASE.failedFor, 'failed-for');
      out.failedFor.push(m[1]);
      continue;
    }
    if ((m = SUMMARY_RE.complete.exec(l))) {
      advance(PHASE.complete, 'complete');
      out.complete = { verified: Number(m[1]), failures: Number(m[2]), total: Number(m[3]) };
      continue;
    }
    reasons.push('unrecognized-summary-line');
  }
  if (out.timed !== 1) reasons.push(out.timed ? 'repeated-verification-time' : 'verification-time-missing');
  if (out.manual !== 1) reasons.push(out.manual ? 'repeated-harness-summary' : 'harness-summary-missing');
  return out;
}
