// FVA-040 reproducible pure Rust arithmetic harness.
// A closed JSON fragment (fva.kani.harness/1) is validated, typed and rendered to
// byte-identical Rust source and a Cargo manifest. Nothing is compiled or executed.
// Every value that can change Rust or Kani semantics is part of the digest.

import { canonicalize, sha256Hex } from '../../review/canonical.mjs';
import { PANIC_MESSAGES, SEMANTIC_PROFILE, isIntType, isScalarType, parseTypedLiteral, typeInfo } from './types.mjs';

export const SPEC_KIND = 'fva.kani.harness/1';
// Kani prints these messages back. Each generated harness appends the digest of its
// function and harness, so a transcript names the subject it was produced from.
export const PROPERTY_MESSAGE = 'fva:property';
export const COVER_MESSAGE = 'fva:reachable';
export const boundMessage = (message, subjectSha256) => `${message}:${subjectSha256}`;
export const HARNESS_MODULE = 'fva_kani';
export const LIMITS = Object.freeze({ nodes: 256, depth: 32, params: 8, assumptions: 16, unwind: 1000 });

const RUST_RESERVED = new Set(('as async await break const continue crate dyn else enum extern false fn for if impl in let loop match '
  + 'mod move mut pub ref return self static struct super trait true type unsafe use where while abstract become box do final '
  + 'gen macro override priv try typeof union unsized virtual yield core std alloc kani result concrete_vals main test').split(' '));
const IDENT = /^[a-z][a-z0-9_]{0,31}$/;
const SPEC_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const ARITH = new Set(['add', 'sub', 'mul']);
const ARITH_MODES = new Set(['plain', 'wrapping', 'saturating']);
const DIVISION = new Set(['div', 'rem']);
const ORDER = new Set(['lt', 'le', 'gt', 'ge']);
const EQUALITY = new Set(['eq', 'ne']);
const LOGIC = new Set(['and', 'or']);
const RUST_BINOP = Object.freeze({ add: '+', sub: '-', mul: '*', div: '/', rem: '%', lt: '<', le: '<=', gt: '>', ge: '>=', eq: '==', ne: '!=', and: '&&', or: '||' });

const SETTINGS_RULES = Object.freeze({
  kaniVersion: (v) => typeof v === 'string' && /^(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})$/.test(v) && v !== '0.0.0',
  rustToolchain: (v) => typeof v === 'string' && /^nightly-20\d\d-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(v),
  target: (v) => typeof v === 'string' && /^[a-z0-9_]{1,32}(-[a-z0-9_]{1,32}){2,3}$/.test(v),
  edition: (v) => v === '2021' || v === '2024',
  features: (v) => Array.isArray(v) && v.length <= 16 && v.every((f) => typeof f === 'string' && /^[a-z0-9_][a-z0-9_-]{0,63}$/.test(f))
    && v.every((f, i) => i === 0 || v[i - 1] < f),
  overflow: (v) => v === 'panic' || v === 'wrap',
  panicStrategy: (v) => v === 'unwind' || v === 'abort',
  optLevel: (v) => ['0', '1', '2', '3', 's', 'z'].includes(v),
});
export const SETTINGS_KEYS = Object.freeze(Object.keys(SETTINGS_RULES));

class SpecError extends Error {
  constructor(code, path, message) {
    super(`${path}: ${message}`);
    this.name = 'SpecError';
    this.code = code;
    this.path = path;
  }
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
  && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);

function exactKeys(obj, path, required, optional = []) {
  if (!isPlainObject(obj)) throw new SpecError('wrong-type', path, 'expected an object');
  for (const k of required) if (!Object.hasOwn(obj, k)) throw new SpecError('missing-field', `${path}.${k}`, 'required');
  for (const k of Object.keys(obj)) {
    if (!required.includes(k) && !optional.includes(k)) throw new SpecError('unknown-field', `${path}.${k}`, 'not part of the fragment');
  }
}

function checkIdent(name, path) {
  if (typeof name !== 'string' || !IDENT.test(name) || RUST_RESERVED.has(name) || name.startsWith('fva')) {
    throw new SpecError('invalid-identifier', path, 'identifier must match [a-z][a-z0-9_]{0,31} and avoid reserved names');
  }
}

/**
 * Type-check one expression node. Returns a normalized copy annotated with its
 * scalar type. Unsupported operators, keys or mixed widths fail closed.
 */
function checkExpr(node, env, path, budget, depth) {
  if (depth > LIMITS.depth) throw new SpecError('too-deep', path, `nesting exceeds ${LIMITS.depth}`);
  budget.nodes += 1;
  if (budget.nodes > LIMITS.nodes) throw new SpecError('too-large', path, `more than ${LIMITS.nodes} nodes`);
  if (!isPlainObject(node)) throw new SpecError('wrong-type', path, 'expected an expression object');

  if (Object.hasOwn(node, 'var')) {
    exactKeys(node, path, ['var']);
    if (typeof node.var !== 'string' || !env.has(node.var)) throw new SpecError('unbound-variable', path, `unknown variable ${String(node.var).slice(0, 40)}`);
    return { var: node.var, type: env.get(node.var) };
  }
  if (Object.hasOwn(node, 'lit')) {
    exactKeys(node, path, ['lit', 'type']);
    if (!isScalarType(node.type)) throw new SpecError('unsupported-type', `${path}.type`, 'unsupported scalar type');
    if (parseTypedLiteral(node.type, node.lit) === null) throw new SpecError('invalid-literal', `${path}.lit`, `not a ${node.type} decimal literal`);
    return { lit: node.lit, type: node.type };
  }
  if (typeof node.op !== 'string') throw new SpecError('unsupported-node', path, 'expected var, lit or op');
  const op = node.op;
  const withMode = ARITH.has(op);
  const withTo = op === 'cast';
  exactKeys(node, path, ['op', 'args', ...(withMode ? ['mode'] : []), ...(withTo ? ['to'] : [])]);
  if (!Array.isArray(node.args)) throw new SpecError('wrong-type', `${path}.args`, 'expected an array');
  const arity = op === 'not' || op === 'cast' ? 1 : op === 'if' ? 3 : 2;
  const known = withMode || withTo || DIVISION.has(op) || ORDER.has(op) || EQUALITY.has(op) || LOGIC.has(op)
    || op === 'not' || op === 'if' || op === 'min' || op === 'max';
  if (!known) throw new SpecError('unsupported-operator', `${path}.op`, `operator ${op.slice(0, 40)} is outside the fragment`);
  if (node.args.length !== arity) throw new SpecError('wrong-arity', `${path}.args`, `${op} takes ${arity} arguments`);
  const args = node.args.map((a, i) => checkExpr(a, env, `${path}.args[${i}]`, budget, depth + 1));
  const t = args.map((a) => a.type);
  const sameInt = () => {
    if (!isIntType(t[0]) || t[0] !== t[1]) throw new SpecError('type-mismatch', path, `${op} needs two operands of one integer type, got ${t.join(', ')}`);
    return t[0];
  };
  if (withMode) {
    if (!ARITH_MODES.has(node.mode)) throw new SpecError('unsupported-mode', `${path}.mode`, 'mode must be plain, wrapping or saturating');
    return { op, mode: node.mode, args, type: sameInt() };
  }
  if (DIVISION.has(op) || op === 'min' || op === 'max') return { op, args, type: sameInt() };
  if (withTo) {
    if (!isIntType(node.to) || !isIntType(t[0])) throw new SpecError('unsupported-cast', path, 'casts are integer to integer only');
    return { op, to: node.to, args, type: node.to };
  }
  if (ORDER.has(op)) { sameInt(); return { op, args, type: 'bool' }; }
  if (EQUALITY.has(op)) {
    if (t[0] !== t[1]) throw new SpecError('type-mismatch', path, `${op} compares one type, got ${t.join(', ')}`);
    return { op, args, type: 'bool' };
  }
  if (LOGIC.has(op) || op === 'not') {
    if (!t.every((x) => x === 'bool')) throw new SpecError('type-mismatch', path, `${op} needs bool operands`);
    return { op, args, type: 'bool' };
  }
  // if
  if (t[0] !== 'bool' || t[1] !== t[2]) throw new SpecError('type-mismatch', path, 'if needs a bool condition and equal branch types');
  return { op, args, type: t[1] };
}

const strip = (n) => {
  if (Object.hasOwn(n, 'var')) return { var: n.var };
  if (Object.hasOwn(n, 'lit')) return { lit: n.lit, type: n.type };
  const out = { op: n.op, args: n.args.map(strip) };
  if (n.mode) out.mode = n.mode;
  if (n.to) out.to = n.to;
  return out;
};

/**
 * Validate a harness spec. Returns { ok: true, spec, typed } with a normalized
 * spec (only fragment keys) or { ok: false, error: { code, path, message } }.
 */
export function validateSpec(input) {
  try {
    exactKeys(input, '$', ['kind', 'id', 'function', 'harness', 'settings']);
    if (input.kind !== SPEC_KIND) throw new SpecError('wrong-kind', '$.kind', `expected ${SPEC_KIND}`);
    if (typeof input.id !== 'string' || !SPEC_ID.test(input.id)) throw new SpecError('invalid-id', '$.id', 'id must match [a-z0-9][a-z0-9-]{0,63}');

    const fn = input.function;
    exactKeys(fn, '$.function', ['name', 'params', 'returns', 'body']);
    checkIdent(fn.name, '$.function.name');
    if (!Array.isArray(fn.params) || fn.params.length === 0 || fn.params.length > LIMITS.params) {
      throw new SpecError('invalid-params', '$.function.params', `between 1 and ${LIMITS.params} parameters`);
    }
    const env = new Map();
    const params = fn.params.map((p, i) => {
      const at = `$.function.params[${i}]`;
      exactKeys(p, at, ['name', 'type']);
      checkIdent(p.name, `${at}.name`);
      if (p.name === fn.name || env.has(p.name)) throw new SpecError('duplicate-identifier', `${at}.name`, 'duplicate name');
      if (!isScalarType(p.type)) throw new SpecError('unsupported-type', `${at}.type`, 'unsupported scalar type');
      env.set(p.name, p.type);
      return { name: p.name, type: p.type };
    });
    if (!isScalarType(fn.returns)) throw new SpecError('unsupported-type', '$.function.returns', 'unsupported scalar type');
    const budget = { nodes: 0 };
    const body = checkExpr(fn.body, env, '$.function.body', budget, 0);
    if (body.type !== fn.returns) throw new SpecError('type-mismatch', '$.function.body', `body has type ${body.type}, declared ${fn.returns}`);

    const h = input.harness;
    exactKeys(h, '$.harness', ['name', 'assume', 'property', 'unwind']);
    checkIdent(h.name, '$.harness.name');
    if (h.name === fn.name || env.has(h.name)) throw new SpecError('duplicate-identifier', '$.harness.name', 'duplicate name');
    if (!Number.isSafeInteger(h.unwind) || h.unwind < 1 || h.unwind > LIMITS.unwind) {
      throw new SpecError('invalid-unwind', '$.harness.unwind', `unwind must be an integer in 1..${LIMITS.unwind}`);
    }
    if (!Array.isArray(h.assume) || h.assume.length > LIMITS.assumptions) throw new SpecError('invalid-assume', '$.harness.assume', 'expected an array');
    const assume = h.assume.map((a, i) => {
      const typed = checkExpr(a, env, `$.harness.assume[${i}]`, budget, 0);
      if (typed.type !== 'bool') throw new SpecError('type-mismatch', `$.harness.assume[${i}]`, 'assumptions are bool');
      return typed;
    });
    const propEnv = new Map([...env, ['result', fn.returns]]);
    const property = checkExpr(h.property, propEnv, '$.harness.property', budget, 0);
    if (property.type !== 'bool') throw new SpecError('type-mismatch', '$.harness.property', 'property is bool');

    exactKeys(input.settings, '$.settings', SETTINGS_KEYS);
    for (const k of SETTINGS_KEYS) {
      if (!SETTINGS_RULES[k](input.settings[k])) throw new SpecError('unpinned-setting', `$.settings.${k}`, 'missing, floating or malformed value');
    }
    const settings = Object.fromEntries(SETTINGS_KEYS.map((k) => [k, k === 'features' ? [...input.settings.features] : input.settings[k]]));

    const typed = { params, returns: fn.returns, body, assume, property };
    const spec = {
      kind: SPEC_KIND,
      id: input.id,
      function: { name: fn.name, params, returns: fn.returns, body: strip(body) },
      harness: { name: h.name, assume: assume.map(strip), property: strip(property), unwind: h.unwind },
      settings,
    };
    return { ok: true, spec, typed };
  } catch (e) {
    if (e instanceof SpecError) return { ok: false, error: { code: e.code, path: e.path, message: e.message } };
    throw e;
  }
}

function rustLiteral(type, text) {
  const info = typeInfo(type);
  if (info.kind === 'bool') return text;
  const v = BigInt(text);
  if (info.signed && v === info.min) return `${type}::MIN`;
  return v < 0n ? `(${text}${type})` : `${text}${type}`;
}

/** Render a typed expression as Rust. Parenthesized so precedence never matters. */
export function renderRust(n) {
  if (Object.hasOwn(n, 'var')) return n.var;
  if (Object.hasOwn(n, 'lit')) return rustLiteral(n.type, n.lit);
  const a = n.args.map(renderRust);
  switch (n.op) {
    case 'add': case 'sub': case 'mul':
      return n.mode === 'plain' ? `(${a[0]} ${RUST_BINOP[n.op]} ${a[1]})` : `${a[0]}.${n.mode}_${n.op}(${a[1]})`;
    case 'min': case 'max': return `${a[0]}.${n.op}(${a[1]})`;
    case 'cast': return `(${a[0]} as ${n.to})`;
    case 'not': return `(!${a[0]})`;
    case 'if': return `(if ${a[0]} { ${a[1]} } else { ${a[2]} })`;
    default: return `(${a[0]} ${RUST_BINOP[n.op]} ${a[1]})`;
  }
}

export const harnessPath = (spec) => `${HARNESS_MODULE}::${spec.harness.name}`;

/** Digest of the function and harness. Settings are left out so a changed build keeps its source. */
export const subjectDigest = (spec) => sha256Hex(Buffer.from(canonicalize({ function: spec.function, harness: spec.harness }), 'utf8'));

// The source depends only on the function and harness, never on build settings,
// so a changed build keeps byte-identical source and is detected as stale.
function renderLib(spec, typed, subjectSha256) {
  const sig = typed.params.map((p) => `${p.name}: ${p.type}`).join(', ');
  const args = typed.params.map((p) => p.name).join(', ');
  const lines = [
    `// Generated by FVA from ${SPEC_KIND} ${spec.id} (${SEMANTIC_PROFILE}). Do not edit.`,
    '// Build settings are recorded in Cargo.toml and the harness record.',
    '#![allow(unused_parens)]',
    '',
    `pub fn ${spec.function.name}(${sig}) -> ${typed.returns} {`,
    `    ${renderRust(typed.body)}`,
    '}',
    '',
    '#[cfg(kani)]',
    `mod ${HARNESS_MODULE} {`,
    '    use super::*;',
    '',
    '    #[kani::proof]',
    `    #[kani::unwind(${spec.harness.unwind})]`,
    `    fn ${spec.harness.name}() {`,
    ...typed.params.map((p) => `        let ${p.name}: ${p.type} = kani::any();`),
    ...typed.assume.map((a) => `        kani::assume(${renderRust(a)});`),
    `        kani::cover!(true, "${boundMessage(COVER_MESSAGE, subjectSha256)}");`,
    `        let result: ${typed.returns} = ${spec.function.name}(${args});`,
    `        assert!(${renderRust(typed.property)}, "${boundMessage(PROPERTY_MESSAGE, subjectSha256)}");`,
    '    }',
    '}',
    '',
  ];
  return lines.join('\n');
}

function renderManifest(spec, specSha256) {
  const s = spec.settings;
  const lines = [
    `# Generated by FVA. spec sha256 ${specSha256}`,
    `# kani ${s.kaniVersion}; toolchain ${s.rustToolchain}; target ${s.target}; overflow ${s.overflow}`,
    '[package]',
    `name = "fva_kani_${spec.id.replaceAll('-', '_')}"`,
    'version = "0.0.0"',
    `edition = "${s.edition}"`,
    'publish = false',
    '',
    '[workspace]',
    '',
    '[dependencies]',
    '',
    '[features]',
    ...s.features.map((f) => `${f} = []`),
    '',
    '[profile.dev]',
    `overflow-checks = ${s.overflow === 'panic'}`,
    `panic = "${s.panicStrategy}"`,
    `opt-level = ${/^\d$/.test(s.optLevel) ? s.optLevel : `"${s.optLevel}"`}`,
    '',
  ];
  return lines.join('\n');
}

/** True when an expression reads the variable `name`. */
export const mentions = (n, name) => n.var === name || (n.args ?? []).some((a) => mentions(a, name));

/**
 * Panic checks the compiler must emit for this harness, counted per function and message.
 * A division whose divisor is a literal that cannot trigger the panic is not required,
 * because its absence hides nothing. Every other unwrapped operation is.
 */
export function expectedPanicChecks(spec, typed) {
  const found = new Map();
  const add = (scope, kind) => {
    const key = `${scope} ${kind}`;
    const e = found.get(key) ?? { scope, kind, description: PANIC_MESSAGES[kind], count: 0 };
    e.count += 1;
    found.set(key, e);
  };
  const walk = (n, scope) => {
    if (!n.args) return;
    if (ARITH.has(n.op) && n.mode === 'plain' && spec.settings.overflow === 'panic') add(scope, `${n.op}-overflow`);
    if (DIVISION.has(n.op)) {
      const divisor = n.args[1].lit;
      if (divisor === undefined || BigInt(divisor) === 0n) add(scope, `${n.op}-zero`);
      if (typeInfo(n.type).signed && (divisor === undefined || BigInt(divisor) === -1n)) add(scope, `${n.op}-overflow`);
    }
    for (const a of n.args) walk(a, scope);
  };
  walk(typed.body, spec.function.name);
  for (const e of [...typed.assume, typed.property]) walk(e, harnessPath(spec));
  return [...found.values()];
}

/**
 * The only command lines whose output is assessed, compared exactly. Any other flag
 * could disable a default check, so an argv outside this list is refused.
 */
export function acceptedArgv(spec) {
  const { features } = spec.settings;
  const cargo = ['cargo', 'kani', '--harness', harnessPath(spec), '-Z', 'concrete-playback', '--concrete-playback=print'];
  if (features.length) return [[...cargo, '--features', features.join(',')]];
  return [cargo, ['kani-driver', 'lib.rs', '-Z', 'concrete-playback', '--concrete-playback', 'print']];
}

export const specDigest = (spec) => sha256Hex(Buffer.from(canonicalize(spec), 'utf8'));

/**
 * Build the deterministic harness artifacts. Throws TypeError for an invalid spec
 * so callers cannot accidentally render unvalidated input.
 */
export function generateHarness(input) {
  const v = validateSpec(input);
  if (!v.ok) throw new TypeError(`invalid harness spec: ${v.error.message}`);
  const specSha256 = specDigest(v.spec);
  const subjectSha256 = subjectDigest(v.spec);
  const lib = renderLib(v.spec, v.typed, subjectSha256);
  const manifest = renderManifest(v.spec, specSha256);
  const files = [
    { path: 'Cargo.toml', text: manifest, sha256: sha256Hex(Buffer.from(manifest, 'utf8')), bytes: Buffer.byteLength(manifest) },
    { path: 'src/lib.rs', text: lib, sha256: sha256Hex(Buffer.from(lib, 'utf8')), bytes: Buffer.byteLength(lib) },
  ];
  return { spec: v.spec, typed: v.typed, specSha256, subjectSha256, files };
}
