export function medianMs(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const middle = Math.floor(sorted.length / 2);
  return Math.round(sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2);
}

export function summarizeBalancedSamples(samples) {
  const reachable = Object.entries(samples).filter(([, rounds]) => rounds.some(({ ok }) => ok));
  let longestFailureStreak = 0;
  let successful = 0;
  let attempted = 0;
  const responseTimes = [];
  // Services never reachable are already reflected in the coverage count.
  for (const [, rounds] of reachable) {
    let failures = 0;
    for (const result of rounds) {
      attempted++;
      if (result.ok) {
        successful++;
        failures = 0;
        const ms = result.elapsedMs ?? result.ms;
        if (Number.isFinite(ms)) responseTimes.push(ms);
      } else {
        longestFailureStreak = Math.max(longestFailureStreak, ++failures);
      }
    }
  }
  return {
    reachableServices: reachable.length,
    totalServices: Object.keys(samples).length,
    successful,
    attempted,
    longestFailureStreak,
    responseMs: medianMs(responseTimes),
    load: { status: 'insufficient', service: null, ms: null, baselineMs: null },
  };
}

function loadRisk(load) {
  if (load.status === 'failed') return Infinity;
  if (load.status !== 'measured' || !Number.isFinite(load.baselineMs)) return null;
  // Bucket the increase so small measurement fluctuations don't dominate throughput.
  return Math.floor(Math.max(0, load.ms - load.baselineMs) / 100);
}

export function compareBalanced(a, b) {
  const left = a.stability;
  const right = b.stability;
  const loadA = loadRisk(left.load);
  const loadB = loadRisk(right.load);
  // Keep missing data in a fixed tier, otherwise the comparator becomes non-transitive.
  const tier = (risk) => risk === Infinity ? 2 : risk === null ? 1 : 0;
  return right.reachableServices - left.reachableServices
    || left.longestFailureStreak - right.longestFailureStreak
    || right.successful * left.attempted - left.successful * right.attempted
    || tier(loadA) - tier(loadB)
    || (loadA ?? 0) - (loadB ?? 0)
    || b.mbps - a.mbps
    || (left.responseMs ?? Infinity) - (right.responseMs ?? Infinity)
    || a.ms - b.ms;
}
