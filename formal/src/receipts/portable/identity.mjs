// Protected builder identity for portable evidence (FVA-058).
//
// A builder signs a statement over a manifest digest with Ed25519. Approval
// requires ALL of the following, checked against a locally supplied trust
// policy and never against anything the envelope says about itself:
//
//   1. the signing key is listed in the policy (keyId = SHA-256 of SPKI DER),
//   2. the signature verifies over the DSSE pre-authentication encoding,
//   3. the identity the statement claims is exactly the identity the policy
//      binds to that key (a key cannot speak for someone else),
//   4. that bound identity equals the policy requirement for the purpose
//      (a different trusted key with another identity cannot approve),
//   5. the key is authorized for the purpose, inside its validity window and
//      not revoked,
//   6. purpose, subject digest, inputs and outputs equal what the verifier
//      computed independently from the bytes it holds.
//
// This module never stores, prints or exports private keys. `generateEphemeralKeyPair`
// exists for tests and local dry runs only and returns in-memory KeyObjects.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, KeyObject, sign, verify } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  PortableError, canonicalBytesOf, decodeBase64, exactKeys, fail, isIsoTime, isName, isPlainObject, isSha256, isText,
  parseCanonical, parseJsonBytes, readFileBounded, sha256Hex, sortRefs, validateRefs,
} from './common.mjs';

export const POLICY_SCHEMA = 'fva.portable.trust-policy/1';
export const STATEMENT_SCHEMA = 'fva.portable.statement/1';
export const ENVELOPE_SCHEMA = 'fva.portable.envelope/1';
export const PAYLOAD_TYPE = 'application/vnd.fva.portable.statement+json';
export const PURPOSES = Object.freeze(['lean-replay', 'release-inventory', 'private-export', 'legacy-migration']);
export const IDENTITY_FIELDS = Object.freeze(['issuer', 'subject', 'repository', 'workflow']);
export const MAX_ENVELOPE_BYTES = 64 * 1024;
/** Tolerated clock skew for a statement issued slightly in the verifier's future. */
export const CLOCK_SKEW_MS = 5 * 60 * 1000;
const REVISION = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/** keyId is the SHA-256 of the SubjectPublicKeyInfo DER encoding. */
export function keyIdOf(publicKey) {
  return createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
}

/**
 * In-memory Ed25519 pair for tests and local dry runs. Nothing is written to
 * disk. Production signing keys belong in a protected builder, never here.
 */
export function generateEphemeralKeyPair() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return { privateKey, publicKey, keyId: keyIdOf(publicKey), publicKeyBase64: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') };
}

function validateIdentity(identity, label) {
  exactKeys(identity, IDENTITY_FIELDS, [], label);
  for (const field of IDENTITY_FIELDS) if (!isText(identity[field])) fail('malformed', `${label}.${field} must be nonempty plain text`);
  return identity;
}

const pickIdentity = identity => Object.fromEntries(IDENTITY_FIELDS.map(field => [field, identity[field]]));

function importPublicKey(base64, label) {
  const der = decodeBase64(base64, label);
  let key;
  try { key = createPublicKey({ key: der, format: 'der', type: 'spki' }); }
  catch { fail('malformed', `${label} is not an SPKI public key`); }
  if (key.asymmetricKeyType !== 'ed25519') fail('unsupported_algorithm', `${label} must be an Ed25519 key`);
  if (!key.export({ type: 'spki', format: 'der' }).equals(der)) fail('malformed', `${label} is not a canonical SPKI encoding`);
  return key;
}

/**
 * Build one policy key entry from a public KeyObject. Convenience for
 * maintainers writing a policy; the result is plain JSON.
 */
export function policyKeyEntry({ publicKey, identity, purposes, notBefore, notAfter, revokedAt = null }) {
  if (!(publicKey instanceof KeyObject) || publicKey.type !== 'public' || publicKey.asymmetricKeyType !== 'ed25519')
    fail('unsupported_algorithm', 'policyKeyEntry needs an Ed25519 public KeyObject');
  return {
    algorithm: 'ed25519', keyId: keyIdOf(publicKey),
    publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    identity: pickIdentity(identity), purposes: [...purposes].sort(), notBefore, notAfter, revokedAt,
  };
}

/**
 * Validate a trust policy and return an indexed, frozen view. Throws
 * PortableError on any malformed entry so a broken policy never approves.
 */
export function loadTrustPolicy(policy) {
  const value = policy instanceof Uint8Array ? parseJsonBytes(policy, 'trust policy') : policy;
  exactKeys(value, ['schema', 'keys', 'requirements'], [], 'trust policy');
  if (value.schema !== POLICY_SCHEMA) fail('unsupported_version', 'Unsupported trust policy schema');
  if (!Array.isArray(value.keys) || value.keys.length > 256) fail('malformed', 'trust policy keys must be an array');
  const keys = new Map();
  for (const [index, entry] of value.keys.entries()) {
    const label = `keys[${index}]`;
    exactKeys(entry, ['algorithm', 'keyId', 'publicKey', 'identity', 'purposes', 'notBefore', 'notAfter', 'revokedAt'], [], label);
    if (entry.algorithm !== 'ed25519') fail('unsupported_algorithm', `${label} must use ed25519`);
    const publicKey = importPublicKey(entry.publicKey, `${label}.publicKey`);
    if (!isSha256(entry.keyId) || keyIdOf(publicKey) !== entry.keyId) fail('malformed', `${label}.keyId does not match the public key`);
    if (keys.has(entry.keyId)) fail('malformed', `${label} duplicates a key`);
    validateIdentity(entry.identity, `${label}.identity`);
    if (!Array.isArray(entry.purposes) || !entry.purposes.length || entry.purposes.some(p => !PURPOSES.includes(p)) ||
        new Set(entry.purposes).size !== entry.purposes.length) fail('malformed', `${label}.purposes must be known and unique`);
    if (!isIsoTime(entry.notBefore) || !isIsoTime(entry.notAfter) || Date.parse(entry.notBefore) >= Date.parse(entry.notAfter))
      fail('malformed', `${label} needs an ISO validity window with notBefore < notAfter`);
    if (entry.revokedAt !== null && !isIsoTime(entry.revokedAt)) fail('malformed', `${label}.revokedAt must be null or an ISO time`);
    keys.set(entry.keyId, Object.freeze({ ...entry, identity: Object.freeze(pickIdentity(entry.identity)), publicKeyObject: publicKey }));
  }
  if (!isPlainObject(value.requirements)) fail('malformed', 'trust policy requirements must be an object');
  const requirements = new Map();
  for (const [purpose, identity] of Object.entries(value.requirements)) {
    if (!PURPOSES.includes(purpose)) fail('malformed', `Unknown purpose in requirements: ${purpose}`);
    requirements.set(purpose, Object.freeze(pickIdentity(validateIdentity(identity, `requirements.${purpose}`))));
  }
  return Object.freeze({ schema: POLICY_SCHEMA, keys, requirements });
}

/** Validate a statement's closed shape. */
export function validateStatement(statement) {
  exactKeys(statement, ['schema', 'purpose', 'subject', 'inputs', 'outputs', 'builder', 'issuedAt'], [], 'statement');
  if (statement.schema !== STATEMENT_SCHEMA) fail('unsupported_version', 'Unsupported statement schema');
  if (!PURPOSES.includes(statement.purpose)) fail('malformed', 'Unknown statement purpose');
  exactKeys(statement.subject, ['format', 'manifestSha256'], [], 'statement.subject');
  if (!isName(statement.subject.format) || !isSha256(statement.subject.manifestSha256)) fail('malformed', 'Invalid statement subject');
  validateRefs(statement.inputs, 'statement.inputs');
  validateRefs(statement.outputs, 'statement.outputs');
  exactKeys(statement.builder, ['keyId', 'identity', 'revision'], [], 'statement.builder');
  if (!isSha256(statement.builder.keyId)) fail('malformed', 'Invalid builder keyId');
  validateIdentity(statement.builder.identity, 'statement.builder.identity');
  if (typeof statement.builder.revision !== 'string' || !REVISION.test(statement.builder.revision))
    fail('malformed', 'builder.revision must be a full lowercase commit digest');
  if (!isIsoTime(statement.issuedAt)) fail('malformed', 'issuedAt must be an ISO time');
  return statement;
}

/** DSSE v1 pre-authentication encoding: domain-separates the payload type. */
export function preAuthEncoding(payloadType, payload) {
  const type = Buffer.from(payloadType, 'utf8');
  return Buffer.concat([Buffer.from(`DSSEv1 ${type.length} `), type, Buffer.from(` ${payload.length} `), payload]);
}

/** Make a statement with sorted inputs and outputs. */
export function makeStatement({ purpose, subject, inputs = [], outputs = [], keyId, identity, revision, issuedAt = new Date().toISOString() }) {
  return validateStatement({
    schema: STATEMENT_SCHEMA, purpose, subject: { format: subject.format, manifestSha256: subject.manifestSha256 },
    inputs: sortRefs(inputs), outputs: sortRefs(outputs), builder: { keyId, identity: pickIdentity(identity), revision }, issuedAt,
  });
}

/**
 * Sign a statement. The private key must be an Ed25519 KeyObject (or PEM text
 * held in memory) whose public half matches `statement.builder.keyId`.
 * @returns {{envelope: object, envelopeBytes: Buffer, envelopeSha256: string}}
 */
export function signStatement(statement, privateKey) {
  validateStatement(statement);
  const key = privateKey instanceof KeyObject ? privateKey : createPrivateKey(privateKey);
  if (key.type !== 'private' || key.asymmetricKeyType !== 'ed25519') fail('unsupported_algorithm', 'Signing needs an Ed25519 private key');
  const keyId = keyIdOf(createPublicKey(key));
  if (keyId !== statement.builder.keyId) fail('key_mismatch', 'Statement builder.keyId does not match the signing key');
  const payload = canonicalBytesOf(statement);
  const signature = sign(null, preAuthEncoding(PAYLOAD_TYPE, payload), key);
  const envelope = { schema: ENVELOPE_SCHEMA, payloadType: PAYLOAD_TYPE, payload: payload.toString('base64'),
    signatures: [{ keyId, sig: signature.toString('base64') }] };
  const canonical = canonicalBytesOf(envelope);
  // The file form ends with one newline; the digest is over the canonical JSON only.
  return { envelope, envelopeBytes: Buffer.concat([canonical, Buffer.from('\n')]), envelopeSha256: sha256Hex(canonical) };
}

/** Parse an envelope (bytes or object) and its canonical payload without trusting either. */
export function decodeEnvelope(input) {
  let envelope = input;
  if (input instanceof Uint8Array) {
    if (input.length > MAX_ENVELOPE_BYTES) fail('limit_exceeded', 'Envelope is too large');
    envelope = parseJsonBytes(input, 'envelope');
  }
  exactKeys(envelope, ['schema', 'payloadType', 'payload', 'signatures'], [], 'envelope');
  if (envelope.schema !== ENVELOPE_SCHEMA) fail('unsupported_version', 'Unsupported envelope schema');
  if (envelope.payloadType !== PAYLOAD_TYPE) fail('malformed', 'Unexpected payload type');
  if (!Array.isArray(envelope.signatures) || envelope.signatures.length !== 1) fail('malformed', 'Exactly one signature is required');
  const [signature] = envelope.signatures;
  exactKeys(signature, ['keyId', 'sig'], [], 'envelope.signatures[0]');
  if (!isSha256(signature.keyId)) fail('malformed', 'Invalid signature keyId');
  const sig = decodeBase64(signature.sig, 'signature');
  if (sig.length !== 64) fail('malformed', 'An Ed25519 signature is 64 bytes');
  const payload = decodeBase64(envelope.payload, 'payload');
  const statement = validateStatement(parseCanonical(payload, 'statement'));
  return { envelope, payload, statement, keyId: signature.keyId, sig };
}

/** Read a detached attestation file: regular file, no links, at most MAX_ENVELOPE_BYTES. */
export async function readAttestationFile(file) {
  return readFileBounded(file, MAX_ENVELOPE_BYTES, 'attestation');
}

const refused = (reason, extra = {}) => ({ status: 'REFUSED', reason, ...extra });

/**
 * Verify an attestation against a trust policy and the verifier's own
 * expectations. Never throws for untrusted input: returns REFUSED with a
 * stable reason instead.
 *
 * @param {object} options
 * @param {Buffer|object} options.envelope   detached attestation (untrusted)
 * @param {object} options.policy            raw policy JSON or loadTrustPolicy() result (trusted, local)
 * @param {object} options.expect            values the verifier computed itself
 * @param {string} options.expect.purpose
 * @param {string} options.expect.format
 * @param {string} options.expect.manifestSha256
 * @param {{name: string, sha256: string}[]} options.expect.inputs   required, may be empty
 * @param {{name: string, sha256: string}[]} options.expect.outputs  required, may be empty
 * @param {string} [options.expect.revision] optional pinned builder revision
 * @param {Date} [options.now]
 */
export function verifyAttestation({ envelope, policy, expect, now = new Date() }) {
  if (!isPlainObject(expect) || !PURPOSES.includes(expect.purpose) || !isName(expect.format) || !isSha256(expect.manifestSha256) ||
      !Array.isArray(expect.inputs) || !Array.isArray(expect.outputs))
    return refused('expectation_required');
  let trust;
  try { trust = policy?.keys instanceof Map ? policy : loadTrustPolicy(policy); }
  catch (error) { if (error instanceof PortableError) return refused('policy_invalid', { message: error.message }); throw error; }
  let decoded;
  try { decoded = decodeEnvelope(envelope); }
  catch (error) { if (error instanceof PortableError) return refused(`envelope_${error.code}`, { message: error.message }); throw error; }
  const { statement, payload, keyId, sig } = decoded;
  const envelopeSha256 = sha256Hex(canonicalBytesOf(decoded.envelope));
  const base = { keyId, purpose: statement.purpose, manifestSha256: statement.subject.manifestSha256, envelopeSha256 };

  const key = trust.keys.get(keyId);
  if (!key) return refused('untrusted_key', base);
  if (!verify(null, preAuthEncoding(PAYLOAD_TYPE, payload), key.publicKeyObject, sig)) return refused('bad_signature', base);
  if (statement.builder.keyId !== keyId) return refused('key_mismatch', base);
  if (!isDeepStrictEqual(statement.builder.identity, { ...key.identity })) return refused('identity_not_bound_to_key', base);

  const at = now instanceof Date ? now.getTime() : NaN;
  if (!Number.isFinite(at)) return refused('clock_unavailable', base);
  const issued = Date.parse(statement.issuedAt);
  if (key.revokedAt !== null && (at >= Date.parse(key.revokedAt) || issued >= Date.parse(key.revokedAt))) return refused('key_revoked', base);
  if (at < Date.parse(key.notBefore) || issued < Date.parse(key.notBefore)) return refused('key_not_yet_valid', base);
  if (at >= Date.parse(key.notAfter) || issued >= Date.parse(key.notAfter)) return refused('key_expired', base);
  if (issued > at + CLOCK_SKEW_MS) return refused('issued_in_future', base);

  if (statement.purpose !== expect.purpose) return refused('purpose_mismatch', base);
  if (!key.purposes.includes(statement.purpose)) return refused('purpose_not_authorized', base);
  const required = trust.requirements.get(statement.purpose);
  if (!required) return refused('no_identity_requirement', base);
  if (!isDeepStrictEqual({ ...key.identity }, { ...required })) return refused('identity_mismatch', base);

  if (statement.subject.format !== expect.format) return refused('format_mismatch', base);
  if (statement.subject.manifestSha256 !== expect.manifestSha256) return refused('subject_mismatch', base);
  if (!isDeepStrictEqual(statement.inputs, sortRefs(expect.inputs))) return refused('input_mismatch', base);
  if (!isDeepStrictEqual(statement.outputs, sortRefs(expect.outputs))) return refused('output_mismatch', base);
  if (expect.revision !== undefined && statement.builder.revision !== expect.revision) return refused('revision_mismatch', base);

  return { status: 'APPROVED', reason: null, ...base, identity: { ...key.identity }, revision: statement.builder.revision,
    issuedAt: statement.issuedAt, statement };
}
