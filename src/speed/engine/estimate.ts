// Agent Speed QUOTAS 10.3–10.6, zoefix/agent-speed@19dc20fa, Copyright (c) 2026 zoefix (MIT).
// All spend and interval amounts stay in micro-USD.
export const minute = 60_000
export type Spend = { cost: number; requests: number; unpriced: number }
export type Observation = { p: number; t: number; tLo: number; reset: number }
type Bounds = { lo: number; hi: number }
type Segment = Bounds & { dp: number; t: number }
type Interval = Segment & { reset: number }

// Prefix sums by UTC minute. An unpriced request leaves the upper bound open because this
// plugin has no measured price for those tokens.
export function spendIndex(rows: Map<number, Spend>) {
  const times = [...rows.keys()].sort((a, b) => a - b)
  const sums: Spend[] = [{ cost: 0, requests: 0, unpriced: 0 }]
  for (const t of times) {
    const prev = sums[sums.length - 1]
    const row = rows.get(t)!
    sums.push({ cost: prev.cost + row.cost, requests: prev.requests + row.requests, unpriced: prev.unpriced + row.unpriced })
  }
  function before(t: number) {
    let lo = 0, hi = times.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (times[mid] < t) lo = mid + 1
      else hi = mid
    }
    return sums[lo]
  }
  return (start: number, end: number, whole = false) => {
    const a = (whole ? Math.ceil(start / minute) : Math.floor(start / minute)) * minute
    const b = Math.floor(end / minute) * minute + (whole ? 0 : minute)
    const left = before(a), right = before(Math.max(a, b))
    return { cost: right.cost - left.cost, requests: right.requests - left.requests, unpriced: right.unpriced - left.unpriced }
  }
}

export function resolution(p: number) {
  if (Math.abs(p - Math.round(p)) < 1e-9) return 1
  return Math.abs(p * 10 - Math.round(p * 10)) < 1e-9 ? 0.1 : 0.01
}

export function interval(points: Observation[], minutes: number, spend: ReturnType<typeof spendIndex>, now: number): Interval | null {
  const reset = Math.max(...points.map((o) => o.reset))
  const first = Math.min(...points.map((o) => o.reset))
  const start = reset - minutes * minute
  const early = first - minutes * minute - (minutes === 300 && first % 3_600_000 === 0 ? 3_600_000 : 0)
  const kept = points.filter((o) => o.t >= early - minute && o.t <= reset + minute).sort((a, b) => a.t - b.t)
  const q = Math.min(...kept.map((o) => resolution(o.p)))
  const runs: (Observation & { last: number })[] = []
  for (const o of kept) {
    const prev = runs.at(-1)
    if (prev && prev.p === o.p) {
      prev.last = o.t
      prev.tLo = Math.max(prev.tLo, o.tLo)
    } else runs.push({ ...o, last: o.t })
  }

  // Allow two minutes for reporting lag. Increments cancel spend the vendor missed at window start.
  const cumulative: Segment[] = [], increments: Segment[] = []
  const anchors: typeof runs = []
  for (const r of runs) {
    if (r.p <= 0) continue
    const lower = spend(start, r.tLo - 2 * minute, true).cost
    const upper = spend(early, Math.min(now, r.t + 2 * minute))
    const lo = r.p >= 100 ? 0 : 100 * lower / (r.p + q)
    const hi = upper.unpriced || r.p <= q ? Infinity : 100 * upper.cost / (Math.min(100, r.p) - q)
    if (lo || (hi && isFinite(hi))) cumulative.push({ lo, hi, dp: r.p, t: r.last })
    if (!anchors.length || r.p >= anchors.at(-1)!.p + 10 - 1e-9) {
      for (const a of anchors) {
        const dp = r.p - a.p
        const before = spend(start, Math.min(now, a.t + 2 * minute))
        const prior = spend(early, a.tLo - 2 * minute, true).cost
        const divisor = Math.min(100, r.p) - a.p - 2 * q
        const lo = r.p >= 100 ? 0 : 100 * Math.max(0, lower - before.cost) / (dp + 2 * q)
        const hi = upper.unpriced || divisor <= 0 ? Infinity : 100 * Math.max(0, upper.cost - prior) / divisor
        if (lo || (hi && isFinite(hi))) increments.push({ lo, hi, dp, t: r.last })
      }
      anchors.push(r)
    }
  }
  const inc = increments.sort((a, b) => b.dp - a.dp).slice(0, 32)
  const room = 64 - inc.length
  const cum = cumulative.length <= room ? cumulative : Array.from({ length: room }, (_, i) =>
    cumulative[Math.floor(cumulative.length - 1 - i * cumulative.length / room)])
  const all = [...cum, ...inc]
  const offset = Math.max(...cum.map((s) => s.lo)) > Math.min(...inc.map((s) => s.hi))
  const use = offset && inc.some((s) => s.lo > 0) ? inc : all
  const lo = Math.max(0, ...use.map((s) => s.lo))
  if (lo <= 0) return null
  const hi = Math.min(...use.filter((s) => s.hi >= lo).map((s) => s.hi))
  return { lo, hi, dp: Math.max(...all.map((s) => s.dp)), t: Math.max(...all.map((s) => s.t)), reset }
}

export function weight(dp: number, ageMs: number, minutes: number) {
  const halfLife = (minutes >= 10_000 ? 7 : 2) * 86_400_000
  return Math.min(1, dp / 20) * 0.5 ** (Math.max(0, ageMs) / halfLife)
}

function narrow(x: Bounds) {
  return x.hi / x.lo - 1 <= 0.08
}

// Test each endpoint and the open interval following it. Violating a lower bound carries
// four times the penalty of exceeding an upper bound (unseen spend on other devices).
export function vote(weighted: (Bounds & { w: number; reset: number })[]) {
  const items = weighted.filter((x) => x.w >= 0.05)
  const floor = Math.min(...items.filter((x) => x.lo > 0).map((x) => x.lo))
  if (!isFinite(floor)) return null
  const points = [...new Set(items.flatMap((x) => [x.lo, x.hi]))].filter((v) => v >= floor && isFinite(v)).sort((a, b) => a - b)
  let least = Infinity
  const regions: Bounds[] = []
  for (const [i, lo] of points.entries()) {
    for (const hi of [lo, points[i + 1] ?? Infinity]) {
      const probe = isFinite(hi) ? Math.sqrt(lo * hi) : lo * 2
      let loss = 0
      for (const x of items) loss += probe < x.lo ? x.w : probe > x.hi ? 0.25 * x.w : 0
      loss = Math.round(loss * 1e9) / 1e9
      if (loss > least) continue
      if (loss < least) {
        regions.length = 0
        least = loss
      }
      const last = regions.at(-1)
      if (last && last.hi >= lo) last.hi = hi
      else regions.push({ lo, hi })
    }
  }
  const best = regions.map(({ lo, hi }) => {
    const holders = items.filter((x) => x.lo <= lo && x.hi >= hi)
    const inside = holders.reduce((sum, x) => sum + x.w, 0)
    const windows = new Set(holders.filter(narrow).map((x) => x.reset)).size
    return { lo, hi, inside, windows }
  }).sort((a, b) => Math.round(b.inside * 1e9) - Math.round(a.inside * 1e9))[0]
  const high = narrow(best) && best.inside >= 1.5 && best.windows >= 2 && !items.some((x) => x.lo > best.lo)
  const medium = best.hi / best.lo - 1 <= 0.25 && best.inside >= 0.5
  return { ...best, confidence: high ? 'high' : medium ? 'medium' : 'low', loss: least }
}

export function estimateCap(intervals: Interval[], minutes: number, now: number) {
  const latest = intervals.filter(narrow).sort((a, b) => a.t - b.t).slice(-2)
  let kept = intervals
  if (latest.length === 2) {
    const [a, b] = latest
    if (Math.max(a.lo, b.lo) <= Math.min(a.hi, b.hi)) {
      kept = intervals.filter((x) => x.t >= a.t || x.lo <= Math.max(a.hi, b.hi))
    }
  }
  const result = vote(kept.map((x) => ({ ...x, w: weight(x.dp, now - x.t, minutes) })))
  if (!result) return { cap: null, confidence: 'none' }
  return { cap: isFinite(result.hi) ? Math.sqrt(result.lo * result.hi) : null, confidence: result.confidence }
}
