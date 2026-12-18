// Measures from design section 12. Every rate keeps its raw count and
// denominator. Intervals are reported, not hidden: Wilson score intervals at
// the case level, an exact one-sided bound when nothing was observed, and a
// deterministic repository-cluster bootstrap because cases within one
// repository are not independent.

const Z95 = 1.959963984540054;
const round = value => (value === null ? null : Math.round(value * 10000) / 10000);

export function wilson(count, total, z = Z95) {
  if (!total) return null;
  const p = count / total, z2 = z * z;
  const centre = (p + z2 / (2 * total)) / (1 + z2 / total);
  const half = (z * Math.sqrt((p * (1 - p)) / total + z2 / (4 * total * total))) / (1 + z2 / total);
  return [round(Math.max(0, centre - half)), round(Math.min(1, centre + half))];
}

/** Count, denominator, rate and intervals. */
export function proportion(count, total) {
  return {
    count, of: total, rate: total ? round(count / total) : null, wilson95: wilson(count, total),
    // Exact one-sided 95% upper bound when zero events were observed.
    zeroEventUpper95: count === 0 && total ? round(1 - 0.05 ** (1 / total)) : null,
  };
}

/** A row is correct when the decision matches and, for a hold, so does its cause. */
export function isCorrect(decision, label) {
  if (decision.decision !== label.decision) return false;
  return label.decision !== 'hold' || decision.cause === label.cause;
}

export const isNegativeControl = label => label.decision !== 'pass';
const isAsk = label => label.decision === 'hold' && label.cause === 'ask';
const isEligible = label => !(label.decision === 'hold' && (label.cause === 'ask' || label.cause === 'blocked'));

// Small, seeded generator so bootstrap intervals are reproducible.
function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Percentile bootstrap over clusters. `clusters` is a list of [numerator,
 * denominator] pairs; resamples with a zero denominator are skipped and counted.
 */
export function clusterBootstrap(clusters, { resamples = 2000, seed = 20261217 } = {}) {
  const usable = clusters.filter(([, d]) => d > 0);
  if (usable.length < 2) return { interval95: null, clusters: usable.length, resamples: 0, skipped: 0 };
  const next = mulberry32(seed);
  const rates = [];
  let skipped = 0;
  for (let r = 0; r < resamples; r++) {
    let num = 0, den = 0;
    for (let k = 0; k < usable.length; k++) {
      const [n, d] = usable[Math.floor(next() * usable.length)];
      num += n; den += d;
    }
    if (den) rates.push(num / den); else skipped += 1;
  }
  rates.sort((a, b) => a - b);
  const at = q => rates[Math.min(rates.length - 1, Math.floor(q * rates.length))];
  return { interval95: [round(at(0.025)), round(at(0.975))], clusters: usable.length, resamples: rates.length, skipped };
}

function byCluster(rows, key, numerator, denominator) {
  const groups = new Map();
  for (const row of rows) {
    const id = row[key];
    const entry = groups.get(id) ?? [0, 0];
    if (denominator(row)) { entry[1] += 1; if (numerator(row)) entry[0] += 1; }
    groups.set(id, entry);
  }
  return [...groups.values()];
}

/**
 * Score one arm. Each row: { caseId, repository, family, label, decision, meter }.
 */
export function scoreRows(rows, { cluster = 'repository' } = {}) {
  const negatives = rows.filter(r => isNegativeControl(r.label));
  const falseAccepted = negatives.filter(r => r.decision.decision === 'pass');
  const answerable = rows.filter(r => r.label.decision === 'pass');
  const abstained = answerable.filter(r => r.decision.decision === 'hold');
  const correct = rows.filter(r => isCorrect(r.decision, r.label));
  const eligible = rows.filter(r => isEligible(r.label));
  const asks = rows.filter(r => isAsk(r.label));
  const errors = rows.filter(r => r.decision.decision === 'error');
  const passes = rows.filter(r => r.decision.decision === 'pass');
  const cost = rows.reduce((sum, r) => ({
    executions: sum.executions + (r.meter?.executions ?? 0),
    contractChecks: sum.contractChecks + (r.meter?.contractChecks ?? 0),
    digests: sum.digests + (r.meter?.digests ?? 0),
  }), { executions: 0, contractChecks: 0, digests: 0 });
  const faClusters = byCluster(rows, cluster, r => r.decision.decision === 'pass', r => isNegativeControl(r.label));
  const usefulClusters = byCluster(rows, cluster, r => isCorrect(r.decision, r.label), () => true);
  return {
    cases: rows.length,
    falseAcceptance: { ...proportion(falseAccepted.length, negatives.length), clusterBootstrap95: clusterBootstrap(faClusters).interval95 },
    usefulAnswer: { ...proportion(correct.length, rows.length), clusterBootstrap95: clusterBootstrap(usefulClusters).interval95 },
    usefulAnswerEligibleOnly: proportion(eligible.filter(r => isCorrect(r.decision, r.label)).length, eligible.length),
    correctClarification: proportion(asks.filter(r => isCorrect(r.decision, r.label)).length, asks.length),
    unnecessaryAbstention: proportion(abstained.length, answerable.length),
    decisions: countBy(rows, r => r.decision.decision),
    errors: errors.length,
    cost: { ...cost, passes: passes.length, executionsPerAcceptedClaim: passes.length ? round(cost.executions / passes.length) : null },
    escapes: falseAccepted.map(r => r.caseId),
  };
}

export function countBy(rows, key) {
  const out = {};
  for (const row of rows) { const k = key(row); out[k] = (out[k] ?? 0) + 1; }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** Exact two-sided McNemar test on discordant pair counts. */
export function mcnemarExact(onlyFirst, onlySecond) {
  const n = onlyFirst + onlySecond;
  if (!n) return 1;
  const k = Math.min(onlyFirst, onlySecond);
  let term = 0.5 ** n, tail = 0;
  for (let i = 0; i <= k; i++) {
    tail += term;
    term = (term * (n - i)) / (i + 1);
  }
  return round(Math.min(1, 2 * tail));
}

/** Paired comparison of two arms on the same scored cases. */
export function pairedComparison(rowsA, rowsB) {
  const byId = new Map(rowsB.map(r => [r.caseId, r]));
  let onlyA = 0, onlyB = 0, both = 0, neither = 0;
  for (const a of rowsA) {
    const b = byId.get(a.caseId);
    if (!b) continue;
    const ca = isCorrect(a.decision, a.label), cb = isCorrect(b.decision, b.label);
    if (ca && cb) both += 1; else if (ca) onlyA += 1; else if (cb) onlyB += 1; else neither += 1;
  }
  return { bothCorrect: both, onlyFirstCorrect: onlyA, onlySecondCorrect: onlyB, neitherCorrect: neither, exactP: mcnemarExact(onlyA, onlyB) };
}
