// FVA-019 supervisor controls. Pure validators and state, no process creation.
// A future executor must pass every check here before it may start a worker.

import {
  LIMITS, SHA256_RE, StrictJsonError, decodeUtf8Strict, parseStrictJson,
} from '../../formal/src/providers/anneal/json.mjs';
import { SCALAR_BUDGET } from '../../formal/src/providers/anneal/plan.mjs';

export const PROTOCOL = 'fva.worker/1';

export const REQUIRED_CONTROLS = Object.freeze([
  'networkDisabled', 'readOnlyInputs', 'privateScratch', 'unprivilegedUser', 'emptyEnvironment',
  'processGroupKill', 'approvedExecutables', 'noHostHome', 'noContainerSocket', 'noAgentSocket',
  'noCloudIdentity', 'noSharedWritableCache', 'nativeContainment', 'stableVirtualPaths',
]);

const CREDENTIAL_NAME = /(TOKEN|SECRET|PASSW|CREDENTIAL|API_?KEY|PRIVATE|SESSION|COOKIE|AUTH)/i;
const CREDENTIAL_PREFIX = /^(AWS_|GOOGLE_|GCLOUD|AZURE_|GH_|GITHUB_|ANTHROPIC_|OPENAI_|CLAUDE_|CODEX_|SSH_|GPG_|DOCKER_|KUBE|NPM_|CARGO_REGISTRIES|HOME$|XDG_|USERPROFILE$)/i;

// Build a child environment from nothing. Only allowlisted, non-credential names are
// inherited; fixed values are supervisor-chosen virtual settings.
export function buildChildEnvironment({ allow = [], inherit = {}, fixed = {} } = {}) {
  const env = {};
  const refused = [];
  const consider = (name, value, origin) => {
    if (typeof name !== 'string' || !/^[A-Z_][A-Z0-9_]*$/.test(name)) { refused.push({ name: String(name), reason: 'invalid-name' }); return; }
    if (CREDENTIAL_NAME.test(name) || CREDENTIAL_PREFIX.test(name)) { refused.push({ name, reason: 'credential-or-host-identity' }); return; }
    if (typeof value !== 'string' || value.includes('\0')) { refused.push({ name, reason: 'invalid-value' }); return; }
    if (origin === 'inherit' && !allow.includes(name)) return;
    env[name] = value;
  };
  for (const [name, value] of Object.entries(fixed)) consider(name, value, 'fixed');
  for (const name of allow) if (Object.hasOwn(inherit, name)) consider(name, inherit[name], 'inherit');
  return { env, refused };
}

export function checkExecutionProfile(profile, ceilings = SCALAR_BUDGET) {
  const missing = [];
  const violations = [];
  const controls = profile?.controls ?? {};
  for (const c of REQUIRED_CONTROLS) if (controls[c] !== true) missing.push(c);
  const budget = profile?.budget ?? {};
  for (const key of ['wallSeconds', 'memoryBytes', 'cores', 'scratchBytes', 'processes']) {
    const v = budget[key];
    if (!Number.isSafeInteger(v) || v <= 0) violations.push({ code: 'missing-budget', key });
    else if (v > ceilings[key]) violations.push({ code: 'over-ceiling', key });
  }
  const exes = Array.isArray(profile?.executables) ? profile.executables : [];
  if (!exes.length) violations.push({ code: 'no-approved-executables' });
  for (const e of exes) {
    if (typeof e?.path !== 'string' || !e.path.startsWith('/') || e.path.includes('..')) violations.push({ code: 'executable-path', path: String(e?.path) });
    if (typeof e?.sha256 !== 'string' || !SHA256_RE.test(e.sha256)) violations.push({ code: 'executable-unhashed', path: String(e?.path) });
  }
  return { ok: missing.length === 0 && violations.length === 0, promotable: missing.length === 0, missing, violations };
}

// argv is a direct array, never a shell string. argv[0] must be an approved executable name.
export function validateArgv(argv, approvedNames) {
  if (!Array.isArray(argv) || argv.length === 0) return { ok: false, reason: 'argv must be a non-empty array' };
  if (!argv.every((a) => typeof a === 'string' && !a.includes('\0') && a.length <= 4096)) return { ok: false, reason: 'argv entries must be strings' };
  if (!approvedNames.includes(argv[0])) return { ok: false, reason: 'executable is not approved' };
  if (argv.some((a) => a.includes('<') && a.includes('>'))) return { ok: false, reason: 'unresolved placeholder in argv' };
  return { ok: true };
}

const FORWARD = Object.freeze({
  planned: 'authorized', authorized: 'running', running: 'collected', collected: 'checked', checked: 'recorded',
});
export const NON_PASS = Object.freeze(['refused', 'cancelled', 'timed_out', 'lost_worker', 'inspection_failed', 'infrastructure_failed']);

// Job journal: planned -> authorized -> running -> collected -> checked -> recorded,
// or one non-pass terminal. Only the supervisor commits a terminal state.
export function createJournal(runId) {
  const entries = [];
  let state = 'planned';
  let terminal = false;
  const log = (next, detail = {}) => entries.push({ seq: entries.length, runId, state: next, ...detail });
  log('planned');
  return {
    get state() { return state; },
    get terminal() { return terminal; },
    get entries() { return entries.map((e) => ({ ...e })); },
    advance(next, { actor, inputsSha256 } = {}) {
      if (terminal) return { ok: false, reason: 'already-terminal' };
      if (FORWARD[state] !== next) return { ok: false, reason: `illegal transition ${state} -> ${next}` };
      if (next === 'recorded' && actor !== 'supervisor') return { ok: false, reason: 'only the supervisor commits' };
      if (inputsSha256 !== undefined && !SHA256_RE.test(inputsSha256)) return { ok: false, reason: 'malformed input hash' };
      state = next;
      terminal = next === 'recorded';
      log(next, { actor: actor ?? 'worker', inputsSha256: inputsSha256 ?? null });
      return { ok: true };
    },
    fail(kind, { actor } = {}) {
      if (!NON_PASS.includes(kind)) return { ok: false, reason: 'unknown non-pass kind' };
      if (actor !== 'supervisor') return { ok: false, reason: 'only the supervisor commits' };
      if (terminal) return { ok: false, reason: 'already-terminal' };
      state = kind;
      terminal = true;
      log(kind, { actor });
      return { ok: true };
    },
    cancel() {
      if (terminal) return 'gone';
      state = 'cancelled';
      terminal = true;
      log('cancelled', { actor: 'supervisor' });
      return 'stopping';
    },
  };
}

const EVENTS = Object.freeze(['describe', 'progress', 'artifact', 'result', 'error', 'cancelled']);
const TERMINAL_EVENTS = Object.freeze(['result', 'error', 'cancelled']);
const FRAME_FIELDS = Object.freeze(['protocol', 'id', 'seq', 'event', 'payload']);

// Validate worker-to-supervisor JSON Lines frames. Any violation poisons the stream.
export function createFrameReader({ id, maxFrameBytes = LIMITS.frameBytes }) {
  let expected = 0;
  let done = false;
  let poisoned = null;
  const refuse = (code, message) => { poisoned = { ok: false, code, message }; return poisoned; };
  return {
    accept(line) {
      if (poisoned) return { ok: false, code: 'stream-poisoned', message: poisoned.code };
      const bytes = typeof line === 'string' ? Buffer.from(line, 'utf8') : line;
      if (!Buffer.isBuffer(bytes) && !(bytes instanceof Uint8Array)) return refuse('bad-frame', 'frame must be bytes or text');
      if (bytes.length > maxFrameBytes) return refuse('frame-too-large', `frame exceeds ${maxFrameBytes} bytes`);
      if (done) return refuse('extra-terminal-frame', 'frame after terminal event');
      let frame;
      try {
        frame = parseStrictJson(decodeUtf8Strict(bytes));
      } catch (error) {
        return refuse(error instanceof StrictJsonError && /duplicate/.test(error.message) ? 'duplicate-field' : 'malformed-frame', error.message);
      }
      if (frame === null || typeof frame !== 'object' || Array.isArray(frame)) return refuse('malformed-frame', 'frame must be an object');
      const keys = Object.keys(frame);
      if (keys.some((k) => !FRAME_FIELDS.includes(k))) return refuse('unknown-field', 'unexpected frame field');
      if (FRAME_FIELDS.some((k) => !Object.hasOwn(frame, k))) return refuse('missing-field', 'frame field missing');
      if (frame.protocol !== PROTOCOL) return refuse('wrong-protocol', 'unsupported protocol');
      if (frame.id !== id) return refuse('wrong-id', 'job id mismatch');
      if (frame.seq !== expected) return refuse('sequence-gap', `expected seq ${expected}`);
      if (!EVENTS.includes(frame.event)) return refuse('unknown-event', 'unknown event');
      if (frame.payload === null || typeof frame.payload !== 'object' || Array.isArray(frame.payload)) return refuse('bad-payload', 'payload must be an object');
      expected += 1;
      if (TERMINAL_EVENTS.includes(frame.event)) done = true;
      return { ok: true, frame };
    },
    get finished() { return done; },
  };
}
