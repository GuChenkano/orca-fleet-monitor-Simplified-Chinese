// Agent Speed METRICS 3.3, 6.1–6.5 & 9.5, zoefix/agent-speed@19dc20fa, Copyright (c) 2026 zoefix (MIT).
import type { Agent, Reading } from '../types.ts'

export type Sample = Reading & { duration: number; microUsd: number | null }

export function timed(r: Reading, microUsd: number | null): Sample {
  const ms = r.startMs === null ? -1 : r.endMs - r.startMs
  return { ...r, duration: ms >= 0 && ms <= 900_000 ? Math.max(500, ms) : 0, microUsd }
}

export function newestFirst(a: Reading, b: Reading) {
  return b.endMs - a.endMs || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
}

function collect(map: Map<string, Sample[]>, key: string, r: Sample, limit: number) {
  const values = map.get(key)
  if (!values) map.set(key, [r])
  else if (values.length < limit) values.push(r)
}

// Input is the retained 30 minutes, sorted newest first. Estimates are regenerated from the current
// snapshot, so completing or revising a message corrects all its visible seconds in the same frame.
export function liveReadings(now: number, recent: Sample[], agents: Map<string, Agent>) {
  const first = Math.floor(now / 1000) - 299
  const series = Array<number>(300).fill(0)
  const estimated = Array<number>(300).fill(0)
  const byAgent = new Map<string, Sample[]>()
  const references = new Map<string, Sample[]>()
  const byModel = new Map<string, Sample[]>()
  const bySource = new Map<string, Sample[]>()
  const latest = new Map<string, number>()
  const pending: Sample[] = []
  const sourceRates = new Map<string, number>()
  const agentRates = new Map<string, number>()
  let output = 0, total = 0, estimate = 0, cost = 0, priced = 0

  function add(source: string, id: string, start: number, end: number, provisional: boolean,
               outPerMs: number, totalPerMs: number, costPerMs: number | null) {
    end = Math.min(end, now)
    const overlap = end - Math.max(start, now - 3000)
    if (overlap > 0) {
      const tokens = overlap * outPerMs
      output += tokens
      total += overlap * totalPerMs
      if (provisional) estimate += tokens
      if (costPerMs !== null) {
        cost += overlap * costPerMs
        priced += tokens
      }
      sourceRates.set(source, (sourceRates.get(source) ?? 0) + tokens / 3)
      agentRates.set(id, (agentRates.get(id) ?? 0) + tokens / 3)
    }
    for (let s = Math.max(first, Math.floor(start / 1000)); s * 1000 < end; s++) {
      const value = (Math.min(end, (s + 1) * 1000) - Math.max(start, s * 1000)) * outPerMs
      series[s - first] += value
      if (provisional) estimated[s - first] += value
    }
  }

  for (const r of recent) {
    if (!latest.has(r.agentId)) latest.set(r.agentId, r.endMs)
    if (!r.duration) continue
    if (!r.final) {
      if (r.endMs > first * 1000) pending.push(r)
      continue
    }
    // An interval straddling now contributes its overlap and can inform estimates. Scores
    // explicitly require the end to be in the past, including on a replayed clock.
    if (r.endMs <= now) collect(byAgent, r.agentId, r, 20)
    if (r.endMs >= now - 600_000) collect(references, r.agentId, r, 3)
    if (r.model) collect(byModel, r.model, r, 10)
    collect(bySource, r.source, r, 10)
    if (r.endMs > first * 1000) {
      add(r.source, r.agentId, r.endMs - r.duration, r.endMs, false, r.output / r.duration,
        (r.input + r.output) / r.duration, r.microUsd === null ? null : r.microUsd / r.duration)
    }
  }

  function extrapolate(id: string, source: string, model: string, start: number, end: number) {
    if (start >= end) return
    const refs = references.get(id) ?? byModel.get(model) ?? bySource.get(source)
    if (!refs) return
    let ms = 0, out = 0, input = 0, pricedMs = 0, microUsd = 0
    for (const r of refs) {
      ms += r.duration
      out += r.output
      input += r.input
      if (r.microUsd !== null) {
        microUsd += r.microUsd
        pricedMs += r.duration
      }
    }
    add(source, id, start, end, true, out / ms, (input + out) / ms, pricedMs ? microUsd / pricedMs : null)
  }

  for (const r of pending) {
    extrapolate(r.agentId, r.source, agents.get(r.agentId)?.model ?? r.model, r.endMs - r.duration, r.endMs)
  }
  for (const a of agents.values()) {
    if (a.phase !== 'generating' || a.inFlightStartMs === null || now - a.lastLineMs > 300_000) continue
    const start = Math.max(a.inFlightStartMs, latest.get(a.id) ?? a.inFlightStartMs)
    extrapolate(a.id, a.source, a.model, start, now)
  }

  return {
    rate: output / 3, estimatedShare: output ? estimate / output : 0,
    totalRate: total / 3, liveCost: cost / 3, liveCostKnownShare: output ? priced / output : 1,
    series, estimated, byAgent, agentRates, sourceRates,
  }
}
