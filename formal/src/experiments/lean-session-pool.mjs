// Partitioned exploration-session reuse measurement (FVA-045).
//
// Warm exploratory sessions are partitioned by project, job, toolchain and
// import identity. A partition never serves a request from another project or
// with different imports. Cold and warm calls are logged separately. Goal
// state keys are collected as a performance hint only: nothing here prunes a
// search, and nothing here participates in final admission, which always
// runs in fresh processes outside this pool.
import { createHash } from 'node:crypto';
import path from 'node:path';
import { canonicalDigest } from '../support.mjs';

export const SESSION_POOL_SCHEMA = 'fva.lean-session-reuse/1';

export class SessionPoolError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SessionPoolError';
    this.code = code;
  }
}

const sha256 = text => createHash('sha256').update(text).digest('hex');
const nonEmpty = value => typeof value === 'string' && value.length > 0;
const isNumber = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;

/** Imports exactly as rendered by sourcePrefix, excluding the bridge the engine always adds. */
export function sourceImports(source) {
  const imports = [];
  for (const line of String(source).split('\n')) {
    if (line.startsWith('theorem ')) break;
    if (line.startsWith('import ')) imports.push(line.slice(7).trim());
  }
  return imports.filter(name => name !== 'FormalVerify.Bridge');
}

/** Options that change elaboration and therefore state equality. */
export function sourceOptions(source) {
  const options = {};
  const opens = [];
  for (const line of String(source).split('\n')) {
    if (line.startsWith('theorem ')) break;
    const option = /^set_option ([A-Za-z0-9_.]+) (\S+)$/u.exec(line);
    if (option) options[option[1]] = option[2];
    if (line.startsWith('open ')) opens.push(line.slice(5).trim());
  }
  return { options, opens };
}

/** Ordered import identity. Import order is significant in Lean and is preserved. */
export function importIdentity(imports) {
  if (!Array.isArray(imports) || !imports.every(nonEmpty)) throw new SessionPoolError('invalid_imports', 'Imports must be names');
  return sha256(JSON.stringify(imports));
}

/**
 * State equality key for one observed goal. Hypothesis names keep their user
 * part (hygiene suffixes carry attempt paths), types and values. The key is
 * `certain` only when metavariable dependencies were reported; without them
 * two goals with equal text can still differ, so the key is a hint.
 */
export function stateKey(goal, { options = {}, opens = [] } = {}) {
  const hypotheses = (goal?.hypotheses ?? []).map(h => ({ name: String(h.name).split('._@.')[0], type: h.type, value: h.value ?? null }));
  const mvarDeps = Array.isArray(goal?.mvarDeps) ? [...goal.mvarDeps] : null;
  return { key: canonicalDigest({ target: goal?.target ?? null, hypotheses, mvarDeps, options, opens }), certain: mvarDeps !== null };
}

function emptyMetrics() {
  return {
    calls: 0,
    cold: { calls: 0, elapsedMs: 0, importMs: 0 },
    warm: { calls: 0, elapsedMs: 0, importMs: 0 },
    failed: { calls: 0, elapsedMs: 0 },
    suspensions: 0, generations: 0, peakResidentBytes: null, memorySource: 'unavailable', costSource: 'measured',
    states: { observed: 0, distinct: 0, repeatedCertain: 0, repeatedUncertain: 0 },
  };
}

/**
 * Create a pool bound to exactly one project root. `factory` returns a session
 * with `compile(request)` and `close()`, optionally `suspend()`.
 *
 * `retainAcrossFinal` (default false) controls whether the engine sees a
 * `suspend()` method. With it false the engine suspends before each final
 * check exactly as it does in production, which releases memory and makes
 * the next request cold. With it true the warm session survives final checks;
 * final checks are still fresh processes either way.
 */
export function createSessionPool({ projectRoot, factory, toolchain, retainAcrossFinal = false } = {}) {
  if (!nonEmpty(projectRoot) || !path.isAbsolute(projectRoot)) throw new SessionPoolError('invalid_project', 'An absolute project root is required');
  if (typeof factory !== 'function') throw new SessionPoolError('invalid_factory', 'A session factory is required');
  if (!nonEmpty(toolchain)) throw new SessionPoolError('invalid_toolchain', 'A toolchain identity is required');
  const root = path.resolve(projectRoot);
  const projectId = sha256(root);
  const partitions = new Map();
  let closed = false;

  function partitionFor(jobId, imports) {
    if (closed) throw new SessionPoolError('pool_closed', 'Session pool is closed');
    if (!nonEmpty(jobId)) throw new SessionPoolError('invalid_job', 'A job identity is required');
    const importDigest = importIdentity(imports);
    const key = canonicalDigest({ projectId, jobId, toolchain, importDigest });
    let partition = partitions.get(key);
    if (!partition) {
      partition = { key, projectId, jobId, toolchain, importDigest, imports: [...imports], session: null,
        lastGeneration: null, seenStates: new Map(), metrics: emptyMetrics(), closeError: null };
      partitions.set(key, partition);
    }
    return partition;
  }

  function record(partition, result) {
    const metrics = partition.metrics;
    metrics.calls++;
    const elapsed = isNumber(result?.elapsedMs) ? result.elapsedMs : 0;
    const meta = result?.backendMetadata ?? {};
    if (meta.simulated === true) metrics.costSource = 'fixture-simulated';
    if (!result || result.launchError || result.timedOut) {
      metrics.failed.calls++;
      metrics.failed.elapsedMs += elapsed;
      partition.lastGeneration = null;
      return;
    }
    const generation = Number.isSafeInteger(meta.generation) ? meta.generation : null;
    const cold = typeof meta.cacheHit === 'boolean' ? !meta.cacheHit
      : generation === null || generation !== partition.lastGeneration;
    if (generation !== null && generation !== partition.lastGeneration) metrics.generations++;
    partition.lastGeneration = generation;
    const bucket = cold ? metrics.cold : metrics.warm;
    bucket.calls++;
    bucket.elapsedMs += elapsed;
    bucket.importMs += isNumber(meta.importMs) ? meta.importMs : 0;
    const resident = isNumber(meta.peakRssBytes) ? meta.peakRssBytes : isNumber(meta.residentBytes) ? meta.residentBytes : null;
    if (resident !== null) {
      metrics.peakResidentBytes = Math.max(metrics.peakResidentBytes ?? 0, resident);
      metrics.memorySource = meta.simulated === true ? 'fixture-simulated' : 'backend-reported';
    }
  }

  function observeStates(partition, request, result) {
    const context = sourceOptions(request.source);
    for (const state of result?.states ?? []) {
      for (const goal of state.goals ?? []) {
        const { key, certain } = stateKey(goal, context);
        partition.metrics.states.observed++;
        if (partition.seenStates.has(key)) {
          if (certain) partition.metrics.states.repeatedCertain++;
          else partition.metrics.states.repeatedUncertain++;
        } else {
          partition.seenStates.set(key, certain);
          partition.metrics.states.distinct++;
        }
      }
    }
  }

  /**
   * Return an engine exploration session for one job and import list. The
   * wrapper is caller-owned: the engine never closes it; `pool.close()` does.
   */
  function acquire({ jobId, imports }) {
    const partition = partitionFor(jobId, imports);
    const wrapper = {
      partitionKey: partition.key,
      async compile(request) {
        if (closed) throw new SessionPoolError('pool_closed', 'Session pool is closed');
        if (request?.projectRoot !== undefined && path.resolve(request.projectRoot) !== root)
          throw new SessionPoolError('cross_project_state', 'A warm session cannot serve another project');
        if (typeof request?.source !== 'string') throw new SessionPoolError('exploration_protocol', 'Request source is required');
        if (importIdentity(sourceImports(request.source)) !== partition.importDigest)
          throw new SessionPoolError('import_identity_mismatch', 'Request imports differ from the partition import identity');
        partition.session ??= await factory({ projectRoot: root, jobId: partition.jobId, imports: [...partition.imports] });
        let result;
        try { result = await partition.session.compile(request); }
        catch (error) { record(partition, null); throw error; }
        record(partition, result);
        observeStates(partition, request, result);
        return result;
      },
    };
    if (!retainAcrossFinal) {
      wrapper.suspend = async () => {
        partition.metrics.suspensions++;
        partition.lastGeneration = null;
        if (typeof partition.session?.suspend === 'function') await partition.session.suspend();
      };
    }
    return wrapper;
  }

  /** Per-partition metrics with no session objects or absolute paths. */
  function report() {
    return {
      schema: SESSION_POOL_SCHEMA, retainAcrossFinal, toolchain, projectId,
      partitions: [...partitions.values()].map(p => ({
        key: p.key, jobId: p.jobId, importDigest: p.importDigest, imports: [...p.imports],
        ...structuredClone(p.metrics), closeError: p.closeError,
        hintOnly: true,
      })),
    };
  }

  async function close() {
    closed = true;
    for (const partition of partitions.values()) {
      if (!partition.session) continue;
      try { await partition.session.close(); }
      catch (error) { partition.closeError = String(error?.message ?? error); }
      partition.session = null;
    }
    return report();
  }

  return { acquire, report, close, projectId };
}

/** Sum cold and warm costs across partitions. */
export function summarizeReuse(report) {
  const total = { partitions: report.partitions.length, calls: 0, coldCalls: 0, warmCalls: 0, failedCalls: 0,
    coldMs: 0, warmMs: 0, coldImportMs: 0, suspensions: 0, peakResidentBytes: null, statesObserved: 0,
    repeatedCertain: 0, repeatedUncertain: 0 };
  for (const p of report.partitions) {
    total.calls += p.calls;
    total.coldCalls += p.cold.calls;
    total.warmCalls += p.warm.calls;
    total.failedCalls += p.failed.calls;
    total.coldMs += p.cold.elapsedMs;
    total.warmMs += p.warm.elapsedMs;
    total.coldImportMs += p.cold.importMs;
    total.suspensions += p.suspensions;
    if (p.peakResidentBytes !== null) total.peakResidentBytes = Math.max(total.peakResidentBytes ?? 0, p.peakResidentBytes);
    total.statesObserved += p.states.observed;
    total.repeatedCertain += p.states.repeatedCertain;
    total.repeatedUncertain += p.states.repeatedUncertain;
  }
  total.warmShare = total.calls ? total.warmCalls / total.calls : null;
  return total;
}
