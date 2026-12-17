import type { MachineEntry } from '../poller.ts'
import { localDay, sumDays } from './data.ts'
import type { Measurement } from './pair.ts'
import type { Frame, Net, Quota } from './types.ts'

export type Contribution = {
  id: string; name: string; frame: Frame; time: number; offset: number
  measurements: Map<string, Measurement>
}

// Match intervals by irreversible response id. A bucket without a matching
// interval (including an estimate) cannot be deduplicated from its value.
// Daily aggregates follow REMOTE §8.3 and remain per-machine contributions.
export function aggregate(now: number, hosts: Contribution[]): Frame {
  const date = localDay(now)
  const today = sumDays(hosts.map(h => h.frame.today), date, 'all')
  const series = Array<number>(300).fill(0)
  const estimated = Array<number>(300).fill(0)
  const agents: Frame['agents'] = []
  const quotas = new Map<string, Quota>()
  const sources = new Map<string, Frame['sources']>()
  const seen = new Set<string>()
  let rate = 0
  let estimatedRate = 0
  let generating = 0
  let tools = 0
  for (const { id, name, frame, time, offset, measurements } of hosts) {
    const rates = new Map(frame.sources.map(s => [s.source, s.rate]))
    const points = frame.series.slice()
    const end = Math.floor((now + offset) / 1000)
    let live = frame.rate
    const provisional = live * frame.estimatedShare
    if (hosts.length > 1) {
      for (const m of measurements.values()) {
        if (!seen.has(m.id)) {
          seen.add(m.id)
          continue
        }
        const perMs = m.output / (m.end - m.start)
        const overlap = Math.max(0, Math.min(time, m.end) - Math.max(time - 3000, m.start))
        const duplicate = perMs * overlap / 3
        live = Math.max(provisional, live - duplicate)
        rates.set(m.source, Math.max(0, (rates.get(m.source) ?? 0) - duplicate))
        for (let s = Math.max(end - 299, Math.floor(m.start / 1000)); s <= end && s * 1000 < m.end; s++) {
          const index = s - end + 299
          const ms = Math.min(m.end, (s + 1) * 1000) - Math.max(m.start, s * 1000)
          points[index] = Math.max(frame.estimated[index]!, points[index]! - ms * perMs)
        }
      }
    }
    rate += live
    estimatedRate += provisional
    generating += frame.generating
    tools += frame.tools
    for (let i = 0; i < 300; i++) {
      series[i] += points[i]!
      estimated[i] += frame.estimated[i]!
    }
    for (const agent of frame.agents) {
      const prefix = id + '/'
      agents.push({ ...agent, host: id, id: prefix + agent.id, parentId: agent.parentId ? prefix + agent.parentId : null })
    }
    for (const row of frame.sources) {
      let group = sources.get(row.source)
      if (!group) sources.set(row.source, group = [])
      group.push({ ...row, rate: rates.get(row.source)! })
    }
    for (const quota of frame.quotas) {
      const key = [quota.source, quota.account || '@' + id, quota.minutes].join('/')
      if ((quotas.get(key)?.observedAt ?? -1) < quota.observedAt) {
        quotas.set(key, hosts.length > 1 && !quota.account ? { ...quota, account: name } : quota)
      }
    }
  }
  if (rate > today.peak) {
    today.peak = rate
    today.peakAt = now
  }
  return {
    today, rate, estimatedShare: rate > 0 ? estimatedRate / rate : 0, generating, tools, series, estimated, agents,
    sources: Array.from(sources, ([source, group]) => ({
      ...sumDays(group, date, source), rate: group.reduce((n, row) => n + row.rate, 0)
    })),
    quotas: Array.from(quotas.values())
  }
}

// Fleet samples the default interface every five seconds. Align machines by
// the existing worker-clock timestamps, summing actual receive + transmit B/s.
export function network(entries: MachineEntry[], now: number): Net | null {
  let rx: number | null = null
  let tx: number | null = null
  const history = Array<number>(60).fill(0)
  let first = history.length
  for (const { state, history: ring } of entries) {
    const net = state.system?.net
    if (net && (net.ageMs ?? 0) <= 15_000) {
      if (net.rxBytesPerSec !== null) rx = (rx ?? 0) + net.rxBytesPerSec
      if (net.txBytesPerSec !== null) tx = (tx ?? 0) + net.txBytesPerSec
    }
    const buckets = new Map<number, number>()
    for (const p of ring.since(now - 300_000)) {
      if (p.rx === undefined && p.tx === undefined) continue
      const index = 59 - Math.floor(Math.max(0, now - p.t) / 5000)
      buckets.set(index, (p.rx ?? 0) + (p.tx ?? 0))
      first = Math.min(first, index)
    }
    for (const [index, v] of buckets) history[index] += v
  }
  return rx === null && tx === null && first === history.length ? null : { rx, tx, history: history.slice(first) }
}
