import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { GuardError } from './guard.mjs';
import { makeEvidence } from './evidence.mjs';

// The witness runs a reproduction and records what happened. It is a CLI command,
// not an MCP tool, on purpose: the agent runs it through its own shell, so the
// host's permission system still approves every command. The witness never uses a
// shell; it records the exact argv, so a faked command (for example `echo`) is
// visible in the record and fails review and replay.

export const DECISIONS = Object.freeze(['accept', 'reject', 'value', 'gain']);
export const GAINS = Object.freeze([
  'host-code-execution', 'other-users-secrets', 'account-takeover', 'privilege-escalation',
  'cross-tenant-data', 'denial-of-service', 'named-info-leak', 'none',
]);
export const NETWORKS = Object.freeze(['inherit', 'loopback-only']);

const OUTPUT_LIMIT = 1024 * 1024;
const HEAD = 4000;
const PRODUCER = { tool: 'fva witness', toolVersion: 2 };
const sha256 = data => createHash('sha256').update(data).digest('hex');

// Runs inside a fresh network namespace: brings loopback up with one ioctl, then
// replaces itself with the command. Nothing outside 127.0.0.0/8 is reachable.
const LOOPBACK_UP = [
  'import fcntl, os, socket, struct, sys',
  's = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)',
  "f = struct.unpack('16sH', fcntl.ioctl(s, 0x8913, struct.pack('16sH', b'lo', 0)))[1]",
  "fcntl.ioctl(s, 0x8914, struct.pack('16sH', b'lo', f | 1))",
  's.close()',
  'os.execvp(sys.argv[1], sys.argv[1:])',
].join('\n');

function validate({ argv, cwd, expect, decision, gain, target, network, timeoutMs }) {
  if (!Array.isArray(argv) || !argv.length || argv.some(a => typeof a !== 'string') || !argv[0])
    throw new GuardError('witness needs a command after --');
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) throw new GuardError('cwd must be an absolute path');
  if (typeof expect !== 'string' || !expect) throw new GuardError('--expect needs a pattern the output must match');
  try { new RegExp(expect, 'mu'); } catch (error) { throw new GuardError(`--expect is not a valid pattern: ${error.message}`); }
  if (!DECISIONS.includes(decision)) throw new GuardError(`--decision must be one of: ${DECISIONS.join(', ')}`);
  if (decision === 'gain' && (!GAINS.includes(gain) || gain === 'none'))
    throw new GuardError(`a gain reproduction needs --gain, one of: ${GAINS.filter(g => g !== 'none').join(', ')}`);
  if (decision !== 'gain' && gain !== undefined) throw new GuardError('--gain applies only to --decision gain');
  if (typeof target !== 'string' || !path.isAbsolute(target)) throw new GuardError('--target must be the absolute path of the file under test');
  if (!NETWORKS.includes(network)) throw new GuardError(`--net must be one of: ${NETWORKS.join(', ')}`);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 3600000) throw new GuardError('--timeout-ms must be 1000 to 3600000');
}

function run(argv, { cwd, network, timeoutMs }) {
  const [command, args] = network === 'loopback-only'
    ? ['unshare', ['-rn', 'python3', '-I', '-c', LOOPBACK_UP, ...argv]]
    : [argv[0], argv.slice(1)];
  return new Promise(resolve => {
    const started = Date.now();
    const out = [], err = [];
    let outBytes = 0, errBytes = 0, timedOut = false;
    const child = spawn(command, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    const collect = (chunks, add) => chunk => { if (add(chunk.length) <= OUTPUT_LIMIT) chunks.push(chunk); };
    child.stdout.on('data', collect(out, n => (outBytes += n)));
    child.stderr.on('data', collect(err, n => (errBytes += n)));
    const timer = setTimeout(() => { timedOut = true; try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } }, timeoutMs);
    const finish = (code, signal, launchError = null) => {
      clearTimeout(timer);
      resolve({ exitCode: code, signal, timedOut, launchError, durationMs: Date.now() - started,
        stdout: Buffer.concat(out), stderr: Buffer.concat(err), truncated: outBytes > OUTPUT_LIMIT || errBytes > OUTPUT_LIMIT });
    };
    child.on('error', error => finish(null, null, error.message));
    child.on('close', finish);
  });
}

async function targetDigest(target) {
  const info = await stat(target).catch(() => null);
  if (!info?.isFile()) throw new GuardError(`--target ${target} must be a file (for example the package.json or source file under test)`);
  return sha256(await readFile(target));
}

/** Run a reproduction and return its evidence record (not yet in the ledger). */
export async function witness(options) {
  const { argv, cwd, expect, decision, gain, target, network = 'inherit', timeoutMs = 120000, claimRef = null } = options;
  validate({ argv, cwd, expect, decision, gain, target, network, timeoutMs });
  const targetSha256 = await targetDigest(target);
  const result = await run(argv, { cwd, network, timeoutMs });
  const stdout = result.stdout.toString('utf8'), stderr = result.stderr.toString('utf8');
  const completed = !result.timedOut && result.launchError === null;
  const matched = completed && new RegExp(expect, 'mu').test(`${stdout}\n${stderr}`);
  const payload = {
    argv, cwd, expect, decision, ...(decision === 'gain' ? { gain } : {}), network, timeoutMs,
    exitCode: result.exitCode, signal: result.signal, timedOut: result.timedOut, launchError: result.launchError,
    durationMs: result.durationMs, outputTruncated: result.truncated,
    stdoutSha256: sha256(result.stdout), stderrSha256: sha256(result.stderr),
    stdoutHead: stdout.slice(0, HEAD), stderrHead: stderr.slice(0, HEAD),
    matched, target: { path: target, sha256: targetSha256 },
  };
  return makeEvidence({ predicateType: 'fva.reproduction', producer: PRODUCER, confidence: completed ? 'observed' : 'derived',
    environment: { id: randomUUID(), platform: process.platform, arch: process.arch, node: process.version,
      isolation: network === 'loopback-only' ? 'loopback-only' : 'none', targetSha256 },
    claimRef, payload,
    coverage: { complete: completed, scope: `one run of ${path.basename(argv[0])} against ${path.basename(target)}` },
    limitations: [
      'Shows one run of this exact command. The pattern match is only as specific as --expect.',
      ...(network === 'inherit' ? ['Ran without network isolation.'] : []),
    ] });
}

/**
 * Run a recorded reproduction again with the same argv, directory, network and pattern.
 *
 * `outputMatched` is diagnostic only: the pattern matched this run's output.
 * `matched` (kept for older callers) and `eligible` both mean the replay can
 * support the recorded claim. That requires the recorded run to have matched and
 * completed, the target file to be byte-identical to the one recorded, and this
 * run to complete the same way (no timeout, no launch error, the same signal
 * state). A matching output against a changed target is `stale`: it says
 * nothing about the recorded target, and a new witness run must be recorded
 * as its own observation.
 */
export async function replay(record) {
  if (record?.predicateType !== 'fva.reproduction') throw new GuardError('only a reproduction can be replayed');
  const p = record.payload;
  const base = { evidenceId: record.evidenceId };
  const recordedSha = p?.target?.sha256;
  if (typeof recordedSha !== 'string' || !/^[0-9a-f]{64}$/u.test(recordedSha))
    return { ...base, matched: false, eligible: false, outputMatched: false, stale: true, targetChanged: true,
      disposition: 'stale', reason: 'the record does not name a target digest' };
  const now = await targetDigest(p.target.path).catch(error => ({ error: error.message }));
  if (typeof now !== 'string')
    return { ...base, matched: false, eligible: false, outputMatched: false, stale: true, targetChanged: true,
      disposition: 'stale', reason: `the target cannot be read: ${now.error}` };
  const targetChanged = now !== recordedSha;
  const result = await run(p.argv, { cwd: p.cwd, network: p.network, timeoutMs: p.timeoutMs });
  const completed = !result.timedOut && result.launchError === null;
  const outputMatched = completed &&
    new RegExp(p.expect, 'mu').test(`${result.stdout.toString('utf8')}\n${result.stderr.toString('utf8')}`);
  const recordedSupport = p.matched === true && p.timedOut === false && p.launchError === null;
  const sameTermination = completed && result.signal === (p.signal ?? null);
  const eligible = outputMatched && !targetChanged && recordedSupport && sameTermination;
  const disposition = targetChanged ? 'stale' : eligible ? 'eligible' : 'no-match';
  const reason = targetChanged
    ? (outputMatched ? 'stale: the output matched, but the target file has changed since the record'
      : 'stale: the target file has changed since the record and the output no longer matches')
    : eligible ? 'matched'
      : !recordedSupport ? 'the recorded run did not match, so a replay cannot support it'
        : outputMatched ? 'the output matched, but the run ended differently from the record'
          : 'the output no longer matches';
  return { ...base, matched: eligible, eligible, outputMatched, stale: targetChanged, disposition,
    exitCode: result.exitCode, signal: result.signal, timedOut: result.timedOut, targetChanged,
    targetSha256: { recorded: recordedSha, current: now }, reason };
}
