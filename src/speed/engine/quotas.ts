// Agent Speed QUOTAS 2, 3 & 10, zoefix/agent-speed@19dc20fa, Copyright (c) 2026 zoefix (MIT).
// The collector supplies account aliases. This module has no profile, credential or network access.
import type { Quota } from '../types.ts'
import type { Sample } from './live.ts'
import { estimateCap, interval, minute, spendIndex } from './estimate.ts'
import type { Observation, Spend } from './estimate.ts'
import { isCloudModel } from './pricing.ts'

type Window = { latest: Quota; points: Observation[] }
type Account = {
  spend: Map<number, Spend>
  windows: Map<number, Window>
  snapshot: Quota[] | null
}

function amounts(window: Window, spend: ReturnType<typeof spendIndex>, now: number) {
  const q = { ...window.latest }
  const reset = q.resetsAt
  if (reset === null || reset <= now || q.minutes > 8 * 1440) return q
  const start = reset - q.minutes * minute
  const current = spend(start, now)
  if (start > now || current.unpriced || !current.requests) return q
  q.spentUsd ??= current.cost / 1e6
  if (q.capUsd !== undefined || current.requests < 3) return q

  const groups: Observation[][] = []
  for (const point of window.points.slice().sort((a, b) => a.reset - b.reset)) {
    const group = groups.at(-1)
    if (!group || point.reset - group[0].reset > 2 * minute) groups.push([point])
    else group.push(point)
  }
  const intervals = groups.slice(-64).map((g) => interval(g, q.minutes, spend, now)).filter((x) => x !== null)
  const { cap, confidence } = estimateCap(intervals, q.minutes, now)
  if (cap !== null && confidence !== 'low') q.capUsd = cap / 1e6
  return q
}

export function createQuotaLedger() {
  const accounts = new Map<string, Account>()
  let cutoff = -Infinity
  function account(source: string, alias: string) {
    const id = source + '\0' + alias
    let a = accounts.get(id)
    if (!a) accounts.set(id, a = { spend: new Map(), windows: new Map(), snapshot: null })
    return a
  }

  function change(r: Sample, sign: number) {
    if (r.endMs < cutoff) return
    if (r.source === 'codex' && r.provider && r.provider !== 'openai') return
    if ((r.source === 'claudeCode' || r.source === 'claudeDesktop') && isCloudModel(r.model)) return
    const a = account(r.source, r.account ?? '')
    const t = Math.floor(r.endMs / minute) * minute
    const row = a.spend.get(t) ?? { cost: 0, requests: 0, unpriced: 0 }
    const count = sign * (r.requestCount ?? 1)
    row.requests += count
    if (r.microUsd === null) row.unpriced += count
    else row.cost += sign * r.microUsd
    if (row.requests) a.spend.set(t, row)
    else a.spend.delete(t)
    a.snapshot = null
  }

  function observe(quotas: Quota[], responses: Sample[]) {
    for (const q of quotas) {
      if (!(q.minutes > 0) || !Number.isFinite(q.percent)) continue
      const a = account(q.source, q.account)
      let minutes = q.minutes
      if (q.source === 'codex') {
        if (minutes >= 290 && minutes <= 310) minutes = 300
        if (minutes >= 10_000 && minutes <= 10_160) minutes = 10_080
      }
      const window = a.windows.get(minutes) ?? { latest: { ...q, minutes }, points: [] }
      if (a.windows.has(minutes) && q.observedAt <= window.latest.observedAt) continue
      window.latest = { ...q, minutes }
      a.windows.set(minutes, window)
      a.snapshot = null
      if (q.resetsAt === null || q.observedAt < cutoff) continue
      // In-band quota headers can describe the start, not the end, of the matching request.
      const t = q.observedAt
      let tLo = t
      if (q.source === 'codex' || q.source === 'claudeCode') {
        for (const r of responses) {
          if (r.source !== q.source || (r.account ?? '') !== q.account || !r.duration) continue
          const lag = t - r.endMs
          if (q.source === 'codex' ? lag >= 0 && lag <= 5000 : lag <= 2 * minute) tLo = Math.min(tLo, r.startMs!)
        }
      }
      const points = window.points
      const p = q.percent
      const reset = q.resetsAt
      // Equal runs need only their first and last observations for the lag bounds.
      if (points.at(-2)?.p === p && points.at(-1)?.p === p && points.at(-2)?.reset === reset) {
        tLo = Math.max(tLo, points.pop()!.tLo)
      }
      points.push({ p, t, tLo, reset })
    }
  }

  function snapshot(now: number) {
    const threshold = Math.floor(now / minute) * minute - 8 * 86_400_000
    const rows: Quota[] = []
    for (const [key, a] of accounts) {
      if (threshold !== cutoff) {
        for (const t of a.spend.keys()) if (t < threshold) a.spend.delete(t)
        for (const w of a.windows.values()) w.points = w.points.filter((p) => p.t >= threshold)
        if (!a.spend.size && !a.windows.size) accounts.delete(key)
        a.snapshot = null
      }
      if (!a.windows.size) continue
      if (!a.snapshot) {
        const spend = spendIndex(a.spend)
        a.snapshot = [...a.windows.values()].map((w) => amounts(w, spend, now))
      }
      for (const q of a.snapshot) {
        // Frame has no flag for an extrapolated percentage. Show only the vendor's value, until reset.
        if (q.resetsAt !== null && q.resetsAt <= now) {
          rows.push({ source: q.source, account: q.account, minutes: q.minutes, observedAt: q.observedAt, percent: 0, resetsAt: null })
        } else rows.push({ ...q })
      }
    }
    cutoff = threshold
    return rows.sort((a, b) => a.source.localeCompare(b.source) || a.account.localeCompare(b.account) || a.minutes - b.minutes)
  }

  return { change, observe, snapshot }
}
