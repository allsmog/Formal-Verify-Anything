// Command-line adapter for the review service. Parses arguments strictly,
// calls exactly one service operation and renders the result. Exit contract:
// inspect/explain/demo/export/doctor 0 on success; compare 0 current, 2 stale
// or unknown; check/replay 0 established, 1 refuted, 2 inconclusive or hold,
// 3 disputed; gate 0 pass, 1 fail, 2 hold, 3 disputed; 64 invalid input,
// 70 internal failure.

import { contractDiff, renderContractDiff } from './contract-diff.mjs';
import { tracePage } from './trace-page.mjs';
import * as service from './service.mjs';
import * as render from './render.mjs';
import { defaultTrustDir } from './approvals.mjs';
import { EXIT, ReviewError, inputError } from './errors.mjs';

const SPEC = {
  'contract-diff': { positional: 1, flags: ['--against'], required: ['--against'], help: 'contract-diff <baseline.json> --against <candidate.json> (0 unchanged and passing, 2 hold)' },
  trace: { positional: 1, flags: ['--against', '--trust-dir'], help: 'trace <bundle> [--against <target>] (HTML to stdout)' },
  demo: { positional: 1, flags: [], help: 'demo queue' },
  inspect: { positional: 1, flags: [], help: 'inspect <bundle>' },
  compare: { positional: 1, flags: ['--against', '--trust-dir'], required: ['--against'], help: 'compare <base> --against <target> [--trust-dir <dir>]' },
  check: { positional: 1, flags: ['--contract', '--out', '--scope', '--trust-dir'], required: ['--contract'], help: 'check <target> --contract <base> [--scope <scope>] [--out <new-dir>] [--trust-dir <dir>]' },
  explain: { positional: 1, flags: ['--against', '--trust-dir'], help: 'explain <bundle> [--against <target>] [--trust-dir <dir>]' },
  replay: { positional: 1, flags: ['--profile', '--out'], booleans: ['--execute'], required: ['--profile'], help: 'replay <bundle> --profile finite-local [--execute] [--out <new-dir>]' },
  export: { positional: 1, flags: ['--out'], required: ['--out'], help: 'export <bundle> --out <new-dir>' },
  gate: { positional: 0, flags: ['--base', '--head', '--scope', '--trust-dir'], required: ['--base', '--head'], help: 'gate --base <trusted-bundle> --head <candidate> [--scope <scope>] [--trust-dir <dir>]' },
  doctor: { positional: 0, flags: ['--task'], required: ['--task'], help: 'doctor --task inspect|compare|check|demo|replay|export|gate|lean' },
  approve: { positional: 1, flags: ['--reviewer', '--confirm', '--expires', '--entry', '--trust-dir'], booleans: ['--self-review'],
    required: ['--reviewer', '--confirm'], help: 'approve <bundle> --reviewer <id> --confirm <contract-sha256> [--self-review] [--expires <ISO date>] [--entry <entry>] [--trust-dir <dir>]' },
  revoke: { positional: 0, flags: ['--revocation-id', '--trust-dir'], required: ['--revocation-id'], help: 'revoke --revocation-id <id> [--trust-dir <dir>]' },
};

export const REVIEW_HELP = `Review commands (offline; inspection and compare never execute target material):
${Object.values(SPEC).map(item => `  node formal/src/cli.mjs ${item.help} [--json]`).join('\n')}
Exit: inspect/explain/demo/export/doctor 0 on success; compare 0 current, 2 stale or unknown;
check/replay 0 established, 1 refuted, 2 inconclusive, 3 disputed; gate 0 pass, 1 fail,
2 hold, 3 disputed; 64 invalid input; 70 internal failure.
A check exits 0 for an established result even when its decision is HOLD. Use gate in CI.
`;

/** True when argv addresses a review command rather than a legacy one. */
export function isReviewInvocation(argv) {
  const [command] = argv;
  if (['contract-diff', 'trace', 'demo', 'inspect', 'compare', 'check', 'explain', 'replay', 'export', 'approve', 'revoke'].includes(command)) return true;
  if (command === 'doctor') return argv.includes('--task');
  if (command === 'gate') return argv.includes('--base') || argv.includes('--head');
  return false;
}

export function parseReviewArgs(argv) {
  const [command, ...rest] = argv;
  const spec = SPEC[command];
  if (!spec) throw inputError('INVALID_ARGUMENT', `Unknown review command ${String(command).slice(0, 40)}`, { path: 'command' });
  const parsed = { command, positional: [], json: false };
  for (let i = 0; i < rest.length; i++) {
    const word = rest[i];
    if (word === '--json') { parsed.json = true; continue; }
    if (!word.startsWith('--')) { parsed.positional.push(word); continue; }
    if (spec.booleans?.includes(word)) {
      if (parsed[word]) throw inputError('INVALID_ARGUMENT', `Repeated option ${word}`, { path: word });
      parsed[word] = true; continue;
    }
    if (!spec.flags.includes(word)) throw inputError('INVALID_ARGUMENT', `Unknown ${command} option ${word.slice(0, 40)}`, { path: word.slice(0, 40) });
    if (Object.hasOwn(parsed, word)) throw inputError('INVALID_ARGUMENT', `Repeated option ${word}`, { path: word });
    const value = rest[++i];
    if (value === undefined || value.startsWith('--') || !value.length) throw inputError('INVALID_ARGUMENT', `Missing value for ${word}`, { path: word });
    parsed[word] = value;
  }
  if (parsed.positional.length !== spec.positional) {
    throw inputError('INVALID_ARGUMENT', `Usage: ${spec.help}`, { path: 'arguments' });
  }
  for (const flag of spec.required ?? []) if (parsed[flag] === undefined) throw inputError('INVALID_ARGUMENT', `Usage: ${spec.help}`, { path: flag });
  if (command === 'demo' && parsed.positional[0] !== 'queue') throw inputError('INVALID_ARGUMENT', 'The available demo is: queue', { path: 'demo' });
  return parsed;
}

async function dispatch(args, { cwd, env }) {
  const trustDir = args['--trust-dir'] ?? defaultTrustDir(env);
  const [first] = args.positional;
  switch (args.command) {
    case 'contract-diff': return [await contractDiff({ base: first, against: args['--against'], cwd }), renderContractDiff];
    case 'demo': return [service.demoQueue(), render.renderDemo];
    case 'inspect': return [await service.inspect({ bundle: first, cwd }), render.renderInspect];
    case 'compare': return [await service.compare({ base: first, against: args['--against'], cwd, trustDir }), render.renderCompare];
    case 'check': return [await service.check({ target: first, contract: args['--contract'], out: args['--out'] ?? null, cwd, trustDir,
      requiredScope: args['--scope'] ?? null }), render.renderCheck];
    case 'trace': return [await service.explain({ bundle: first, against: args['--against'] ?? null, cwd, trustDir }), tracePage];
    case 'explain': return [await service.explain({ bundle: first, against: args['--against'] ?? null, cwd, trustDir }), render.renderExplain];
    case 'replay': return [await service.replay({ bundle: first, profile: args['--profile'], execute: args['--execute'] === true,
      out: args['--out'] ?? null, cwd }), render.renderReplay];
    case 'export': return [await service.exportBundle({ bundle: first, out: args['--out'], cwd }), render.renderSimple];
    case 'gate': return [await service.gate({ base: args['--base'], head: args['--head'], cwd, trustDir, requiredScope: args['--scope'] ?? null }), render.renderGate];
    case 'doctor': return [await service.doctor({ task: args['--task'], env }), render.renderDoctor];
    case 'approve': return [await service.approve({ bundle: first, reviewer: args['--reviewer'], confirm: args['--confirm'],
      selfReview: args['--self-review'] === true, expiresAt: args['--expires'] ?? null, entry: args['--entry'] ?? null, trustDir, cwd }), render.renderSimple];
    case 'revoke': return [await service.revoke({ revocationId: args['--revocation-id'], trustDir }), render.renderSimple];
    default: throw inputError('INVALID_ARGUMENT', 'Unknown command', { path: 'command' });
  }
}

/**
 * Run one review command. Returns the exit code; never throws.
 * @param {string[]} argv
 * @param {{stdout?: (s: string) => void, stderr?: (s: string) => void, cwd?: string, env?: object}} [io]
 */
export async function runReviewCli(argv, io = {}) {
  const stdout = io.stdout ?? (text => process.stdout.write(text));
  const stderr = io.stderr ?? (text => process.stderr.write(text));
  const cwd = io.cwd ?? process.cwd();
  const env = io.env ?? process.env;
  const json = argv.includes('--json');
  if (argv.includes('--help') || argv.includes('-h')) { stdout(REVIEW_HELP); return EXIT.OK; }
  try {
    const args = parseReviewArgs(argv);
    const [result, renderer] = await dispatch(args, { cwd, env });
    stdout(json ? `${JSON.stringify(result)}\n` : `${renderer(result)}\n`);
    return result.exitCode;
  } catch (error) {
    const typed = error instanceof ReviewError ? error
      : new ReviewError(error?.code === 'EACCES' || error?.code === 'EPERM' ? 'ACCESS_DENIED' : 'INTERNAL',
        error?.code === 'EACCES' || error?.code === 'EPERM' ? 'Permission denied while reading input' : 'Internal failure',
        { exit: error?.code === 'EACCES' || error?.code === 'EPERM' ? EXIT.INVALID_INPUT : EXIT.INTERNAL });
    if (json) stdout(`${JSON.stringify({ version: service.OUTPUT_VERSION, command: argv[0] ?? null, error: typed.toJSON(), exitCode: typed.exit })}\n`);
    else stderr(`${render.renderError(typed)}\n`);
    if (typed.code === 'INTERNAL' && env.FVA_DEBUG) stderr(`${error?.stack ?? error}\n`);
    return typed.exit;
  }
}
