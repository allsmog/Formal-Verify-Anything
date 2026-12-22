// Typed errors for the review service. Every error carries a stable reason code,
// an optional field path and an exit class so renderers never guess.

export const EXIT = Object.freeze({
  OK: 0, REFUTED: 1, HOLD: 2, DISPUTED: 3,
  INVALID_INPUT: 64, INTERNAL: 70, CANCELLED: 130,
});

export class ReviewError extends Error {
  /**
   * @param {string} code stable reason code such as INVALID_JSON or DIGEST_MISMATCH
   * @param {string} message bounded, data-free human text
   * @param {{path?: string, expected?: unknown, observed?: unknown, exit?: number}} [detail]
   */
  constructor(code, message, detail = {}) {
    super(message);
    this.name = 'ReviewError';
    this.code = code;
    this.path = detail.path ?? null;
    this.expected = detail.expected;
    this.observed = detail.observed;
    this.exit = detail.exit ?? EXIT.INVALID_INPUT;
  }

  toJSON() {
    const out = { code: this.code, message: this.message, path: this.path };
    if (this.expected !== undefined) out.expected = this.expected;
    if (this.observed !== undefined) out.observed = this.observed;
    return out;
  }
}

export function inputError(code, message, detail) {
  return new ReviewError(code, message, { ...detail, exit: EXIT.INVALID_INPUT });
}

/** Remove control characters, ANSI escapes and bidi overrides from untrusted text. */
export function safeText(value, max = 500) {
  const text = String(value)
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '?')
    .replace(/[\r\n\t]/g, ' ');
  return text.length > max ? `${text.slice(0, max)}...[truncated]` : text;
}
