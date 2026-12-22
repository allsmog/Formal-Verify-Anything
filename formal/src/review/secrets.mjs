// Shared secret and host path patterns for every export path. Matching is
// pattern based. It reduces accidental disclosure and cannot exclude it.

const SECRET_PATTERNS = Object.freeze([
  ['private_key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['aws_access_key', /A(?:KIA|SIA)[0-9A-Z]{16}/],
  ['github_token', /gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{22,}/],
  ['gitlab_token', /\bglpat-[A-Za-z0-9_-]{20,}/],
  ['google_api_key', /\bAIza[A-Za-z0-9_-]{35}/],
  ['huggingface_token', /\bhf_[A-Za-z0-9]{30,}/],
  ['api_key', /\bsk-[A-Za-z0-9_-]{20,}/],
  ['slack_token', /xox[abeprs]-[A-Za-z0-9-]{10,}|\bxapp-[A-Za-z0-9-]{10,}/],
  ['local_home_path', /(?:\/Users\/|\/home\/|(?<![\w.~-])\/root\/|[A-Za-z]:[\\/]+Users[\\/]+)[^\s"'/\\]+/],
]);

// JSON text can hide a value behind escapes, so its decoded strings are scanned too.
function decodedStrings(text) {
  let value;
  try { value = JSON.parse(text); } catch { return []; }
  const out = [], queue = [value];
  while (queue.length) {
    const item = queue.pop();
    if (typeof item === 'string') out.push(item);
    else if (item && typeof item === 'object') for (const [key, child] of Object.entries(item)) { out.push(key); queue.push(child); }
  }
  return out;
}

/** Names of the patterns found in `text`, in a fixed order. Never returns the matched bytes. */
export function scanForSecrets(text) {
  const texts = [text, ...decodedStrings(text)];
  return SECRET_PATTERNS.filter(([, pattern]) => texts.some(item => pattern.test(item))).map(([name]) => name);
}
