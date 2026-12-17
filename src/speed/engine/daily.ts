// Agent Speed METRICS 6.6, 8 & 9.6, zoefix/agent-speed@19dc20fa, Copyright (c) 2026 zoefix (MIT).
import type { Daily, Totals } from '../types.ts'
import type { Sample } from './live.ts'

function localDate(ms: number) {
  const d = new Date(ms)
  return String(d.getFullYear()).padStart(4, '0') + '-' + String(d.getMonth() + 1).padStart(2, '0') +
    '-' + String(d.getDate()).padStart(2, '0')
}

type Peak = { peak: number; peakAt: number | null }

function emptyPeak(): Peak {
  return { peak: 0, peakAt: null }
}

// Only the active day needs per-second data. Appending a response affects its seconds and the next
// two trailing windows. A downward correction through the old maximum invalidates that cached peak.
class DayPeak {
  seconds = new Map<number, number>()
  measured = emptyPeak()
  live = emptyPeak()
  invalid = false

  change(r: Sample, midnight: number, sign: number) {
    const start = Math.max(midnight, r.endMs - r.duration)
    const first = Math.floor(start / 1000)
    const end = Math.ceil(r.endMs / 1000)
    for (let s = first; s < end; s++) {
      const ms = Math.min(r.endMs, (s + 1) * 1000) - Math.max(start, s * 1000)
      const value = (this.seconds.get(s) ?? 0) + sign * r.output * ms / r.duration
      if (value > 0) this.seconds.set(s, value)
      else this.seconds.delete(s)
    }
    if (sign < 0) {
      const at = this.measured.peakAt
      if (at !== null && at > first * 1000 && at <= (end + 2) * 1000) this.invalid = true
    } else if (!this.invalid) {
      for (let s = first; s < end + 2; s++) this.check(s)
    }
  }

  check(s: number) {
    const value = ((this.seconds.get(s - 2) ?? 0) + (this.seconds.get(s - 1) ?? 0) + (this.seconds.get(s) ?? 0)) / 3
    const at = (s + 1) * 1000
    if (value > this.measured.peak || (value === this.measured.peak && at < (this.measured.peakAt ?? 0))) {
      this.measured = { peak: value, peakAt: at }
    }
  }

  read(rate: number, now: number) {
    if (this.invalid) {
      this.measured = emptyPeak()
      for (const s of this.seconds.keys()) this.check(s)
      this.invalid = false
    }
    if (rate > this.live.peak) this.live = { peak: rate, peakAt: now }
    return this.live.peak > this.measured.peak ? this.live : this.measured
  }
}

function counter() {
  return { input: 0, output: 0, requests: 0, measuredOutput: 0, measuredMs: 0, microUsd: 0, unpriced: 0 }
}

type Counter = ReturnType<typeof counter>
type Day = { sources: Map<string, Counter>; all: Counter; peak: Peak }

function summary(date: string, source: string, count: Counter, peak: Peak): Daily {
  const { microUsd, ...totals } = count
  return { date, source, ...totals, ...peak, usd: totals.requests > totals.unpriced ? microUsd / 1e6 : null }
}

export function createLedger() {
  const days = new Map<string, Day>()
  const peaks = new Map<string, DayPeak>()
  let active = ''
  let midnight = 0

  function track(r: Sample, sign: number) {
    if (!r.final || !r.duration || !r.output) return
    for (const source of ['all', r.source]) {
      let peak = peaks.get(source)
      if (!peak) peaks.set(source, peak = new DayPeak())
      peak.change(r, midnight, sign)
    }
  }

  function activate(ms: number, records: Iterable<Sample>) {
    const date = localDate(ms)
    if (active === date) return
    active = date
    midnight = new Date(ms).setHours(0, 0, 0, 0)
    peaks.clear()
    // Once on a date transition, pick up any messages delivered before the first tick of that day.
    if (days.has(date)) {
      for (const r of records) if (r.endMs >= midnight && localDate(r.endMs) === date) track(r, 1)
    }
  }

  function change(r: Sample, sign: number) {
    const date = localDate(r.endMs)
    let day = days.get(date)
    if (!day) days.set(date, day = { sources: new Map(), all: counter(), peak: emptyPeak() })
    let source = day.sources.get(r.source)
    if (!source) day.sources.set(r.source, source = counter())
    const requests = sign * (r.requestCount ?? 1)
    for (const c of [day.all, source]) {
      c.requests += requests
      c.input += sign * r.input
      c.output += sign * r.output
      if (r.microUsd === null) c.unpriced += requests
      else c.microUsd += sign * r.microUsd
      if (r.final && r.duration) {
        c.measuredOutput += sign * r.output
        c.measuredMs += sign * r.duration
      }
    }
    if (date === active) track(r, sign)
    // Keep the observed daily peak even while replacing the day's only response.
    if (!source.requests) day.sources.delete(r.source)
  }

  function snapshot(now: number, rate: number, sourceRates: Map<string, number>) {
    const day = days.get(active)
    function totals(source: string, c: Counter, live: number): Totals {
      let peak = peaks.get(source)
      if (!peak) peaks.set(source, peak = new DayPeak())
      return {
        ...summary(active, source, c, peak.read(live, now)),
        average: c.measuredMs ? c.measuredOutput / (c.measuredMs / 1000) : null,
      }
    }
    const today = totals('all', day?.all ?? counter(), rate)
    if (day) day.peak = { peak: today.peak, peakAt: today.peakAt }
    const names = new Set([...(day?.sources.keys() ?? []), ...sourceRates.keys()])
    const sources = [...names].sort().map((name) => {
      const live = sourceRates.get(name) ?? 0
      return { ...totals(name, day?.sources.get(name) ?? counter(), live), rate: live }
    })
    return { today, sources }
  }

  function history(): Daily[] {
    const rows: Daily[] = []
    for (const date of [...days.keys()].sort()) {
      const day = days.get(date)!
      // METRICS 8 repeats the overall peak on every source row. Never sum these peaks across sources.
      const peak = date === active ? peaks.get('all')?.read(0, 0) ?? day.peak : day.peak
      for (const source of [...day.sources.keys()].sort()) {
        rows.push(summary(date, source, day.sources.get(source)!, peak))
      }
    }
    return rows
  }

  return { activate, change, snapshot, history }
}
