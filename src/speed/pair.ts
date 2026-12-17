// A separate line alongside FLEETMON1, below Orca's 8192-character cutoff.
// Only the local engine can produce it. No CLI arguments or paths come from it.
import { BEACON_INTERVAL_MS } from '../beacon.ts'
import { digest, field, fingerprint, label, metric, packDay, sourceId, sumDays, unpackDay } from './data.ts'
import type { AgentRow, Daily, Frame, Phase, Quota, Reading } from './types.ts'

export const SPEED_PREFIX = 'FLEETAS1 '
export const SPEED_MAX_CHARS = 7168
export const SPEED_TTL = 3 * BEACON_INTERVAL_MS
const WINDOW = 300_000
const MAX_RATE = 1e10

// METRICS §§3.3, 6.3. Only measured intervals have enough information
// to remove a matching response from another host's rate and buckets.
export type Measurement = { id: string; source: string; start: number; end: number; output: number }

export function rememberMeasurements(map: Map<string, Measurement>, readings: Reading[], now: number): void {
  for (const r of readings) {
    if (r.endMs < now - WINDOW || !r.final || r.startMs === null || r.endMs < r.startMs || r.endMs - r.startMs > 900_000) continue
    const id = digest(r.key)
    map.set(id, { id, source: r.source, start: Math.min(r.startMs, r.endMs - 500), end: r.endMs, output: r.output })
  }
  for (const [id, value] of map) if (value.end < now - WINDOW) map.delete(id)
}

type Publish = {
  run: string; seq: number; now: number; account: string; frame: Frame
  measurements: Map<string, Measurement>; history: Daily[]; cursor: number
}

// The strings shown are short labels, never raw ids, routes, tool input,
// scanner warnings or account information taken from a transcript.
export function safeName(value: string): string {
  return label.test(value) && !/^(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)/i.test(value) ? value : ''
}

export function encodeSpeed(p: Publish): { line: string; cursor: number } {
  const f = p.frame
  const wire = {
    r: p.run, q: p.seq, t: p.now, rate: f.rate, share: f.estimatedShare, gen: f.generating, tools: f.tools,
    today: packDay({ ...f.today, source: 'all' }), sources: [] as unknown[], agents: [] as unknown[],
    quotas: [] as unknown[], ids: [] as unknown[], days: [] as unknown[],
    // Repeat up to five minutes so a new reader sees corrected estimates.
    series: f.series.map(n => Math.round(n * 100) / 100),
    estimated: f.estimated.map(n => Math.round(n * 100) / 100)
  }
  while (wire.series.length > 30 && JSON.stringify(wire).length > 3100) {
    wire.series.splice(0, 30)
    wire.estimated.splice(0, 30)
  }
  let room = SPEED_MAX_CHARS - SPEED_PREFIX.length - JSON.stringify(wire).length
  const append = (list: unknown[], item: unknown, reserve = 0): boolean => {
    const size = JSON.stringify(item).length + 1
    if (size > room - reserve) return false
    list.push(item)
    room -= size
    return true
  }
  // Preserve space for the newest identifiers and at least one older day even
  // when there are hundreds of agents. Rotate history through the retained log.
  for (const s of f.sources.slice(0, 32)) {
    if (!append(wire.sources, [packDay(s), s.rate], 2600)) break
  }
  const measurements = Array.from(p.measurements.values())
    .filter(m => m.end >= p.now - WINDOW && m.end <= p.now)
    .sort((a, b) => b.end - a.end)
  for (const m of measurements.slice(0, 32)) {
    if (!append(wire.ids, [m.id, m.source, m.start, m.end, m.output], 1700)) break
  }
  const account = p.account && digest(p.account)
  for (const q of f.quotas.slice(0, 12)) {
    if (!append(wire.quotas, [q.source, account, q.minutes, q.percent, q.resetsAt, q.observedAt, q.spentUsd ?? null, q.capUsd ?? null], 1100)) break
  }
  for (const a of f.agents.slice(0, 24)) {
    const row = [digest(a.id), a.source, safeName(a.project), safeName(a.model), safeName(a.effort),
      a.phase, a.rate, a.score, Number(a.provisional), a.parentId ? digest(a.parentId) : null]
    if (!append(wire.agents, row, 380)) break
  }
  let cursor = p.cursor
  for (let i = 0; i < Math.min(24, p.history.length); i++) {
    if (!append(wire.days, packDay(p.history[cursor % p.history.length]!))) break
    cursor++
  }
  return { line: SPEED_PREFIX + JSON.stringify(wire), cursor }
}

type Packet = {
  run: string; seq: number; time: number; frame: Frame; measurements: Measurement[]; days: Daily[]
}

function list(data: unknown, max: number): unknown[] {
  if (!Array.isArray(data) || data.length > max) throw new Error('无效列表')
  return data
}

function unpackAgent(row: unknown): AgentRow {
  const a = list(row, 10)
  return {
    id: field(a[0], fingerprint), source: field(a[1], sourceId), project: field(a[2], label), model: field(a[3], label),
    effort: field(a[4], label), phase: field(a[5], /^(generating|tools|idle)$/) as Phase,
    rate: a[6] === null ? null : metric(a[6], MAX_RATE), score: a[7] === null ? null : metric(a[7], 1e10),
    provisional: metric(a[8], 1) === 1, parentId: a[9] === null ? null : field(a[9], fingerprint)
  }
}

function unpackQuota(row: unknown): Quota {
  const a = list(row, 8)
  return {
    source: field(a[0], sourceId), account: a[1] === '' ? '' : field(a[1], fingerprint), minutes: metric(a[2], 1e7), percent: metric(a[3], 1e4),
    resetsAt: a[4] === null ? null : metric(a[4], 5e12), observedAt: metric(a[5], 5e12),
    ...(a[6] === null ? {} : { spentUsd: metric(a[6], 1e12) }), ...(a[7] === null ? {} : { capUsd: metric(a[7], 1e12) })
  }
}

export function decodeSpeed(line: string): Packet | null {
  if (line.length > SPEED_MAX_CHARS || !line.startsWith(SPEED_PREFIX)) return null
  try {
    const w = JSON.parse(line.slice(SPEED_PREFIX.length)) as Record<string, unknown>
    const time = metric(w.t, 5e12)
    const series = list(w.series, 300).map(n => metric(n, MAX_RATE))
    const estimated = list(w.estimated, 300).map(n => metric(n, MAX_RATE))
    if (series.length !== estimated.length || estimated.some((v, i) => v > series[i]!)) return null
    const today = unpackDay(w.today, true)
    const sources = list(w.sources, 32).map(item => {
      const a = list(item, 2)
      const d = unpackDay(a[0])
      if (d.date !== today.date) throw new Error('当日汇总日期不符')
      return { ...sumDays([d], d.date, d.source), rate: metric(a[1], MAX_RATE) }
    })
    const days = list(w.days, 24).map(day => unpackDay(day))
    if (days.some(d => d.date > today.date)) return null
    const measurements = list(w.ids, 32).map(item => {
      const a = list(item, 5)
      const start = metric(a[2], time)
      const end = metric(a[3], time + 1000)
      if (end - start < 500 || end - start > 900_000 || end < time - WINDOW) throw new Error('无效测量区间')
      return { id: field(a[0], fingerprint), source: field(a[1], sourceId), start, end, output: metric(a[4]) }
    })
    return {
      run: field(w.r, /^[A-Za-z0-9_-]{1,16}$/), seq: metric(w.q), time,
      frame: {
        rate: metric(w.rate, MAX_RATE), estimatedShare: metric(w.share, 1), generating: metric(w.gen, 100_000),
        tools: metric(w.tools, 100_000), series, estimated, agents: list(w.agents, 24).map(unpackAgent),
        sources, today: sumDays([today], today.date, 'all'), quotas: list(w.quotas, 12).map(unpackQuota)
      },
      measurements, days
    }
  } catch {
    return null
  }
}

// Keep per-host state separate from the local engine. Replaying the same tail
// cannot refresh the expiry, increment a total or emit a new local line.
export class SpeedPeer {
  latest: Packet | null = null
  at = 0
  private buckets = new Map<number, [number, number]>()
  readonly measurements = new Map<string, Measurement>()

  receive(lines: readonly unknown[], now: number, offset: number): Daily[] {
    const packets: Packet[] = []
    const remoteNow = now + offset
    for (let i = lines.length - 1; i >= 0; i--) {
      const entry = lines[i] as { line?: unknown; ts?: unknown } | null
      if (typeof entry?.line !== 'string' || !entry.line.startsWith(SPEED_PREFIX)) continue
      const packet = decodeSpeed(entry.line)
      if (!packet || packet.time > remoteNow + 2000 || remoteNow - packet.time > WINDOW + SPEED_TTL) continue
      if (typeof entry.ts === 'number' && Math.abs(packet.time - entry.ts) > SPEED_TTL) continue
      if (this.latest?.run === packet.run && packet.seq <= this.latest.seq) break
      if (packets.length && packets[0]!.run !== packet.run) break
      packets.push(packet)
    }
    const latest = packets[0]
    if (!latest || remoteNow - latest.time > SPEED_TTL || latest.time - offset < this.at - 2000) return []
    this.latest = latest
    this.at = Math.min(now, latest.time - offset)
    const days: Daily[] = []
    for (const packet of packets.reverse()) {
      const { series, estimated, sources, today } = packet.frame
      const last = Math.floor(packet.time / 1000)
      for (let i = 0; i < series.length; i++) this.buckets.set(last + 1 - series.length + i, [series[i]!, estimated[i]!])
      for (const m of packet.measurements) this.measurements.set(m.id, m)
      days.push(...packet.days)
      for (const source of sources) {
        if (source.requests) days.push({ ...source, peak: today.peak, peakAt: today.peakAt })
      }
    }
    for (const second of this.buckets.keys()) if (second < Math.floor(latest.time / 1000) - 299) this.buckets.delete(second)
    for (const [id, m] of this.measurements) if (m.end < latest.time - WINDOW) this.measurements.delete(id)
    return days
  }

  frame(now: number, alias: string): Frame {
    const { time, frame } = this.latest!
    const seconds = Math.floor((now + time - this.at) / 1000)
    const series = Array<number>(300).fill(0)
    const estimated = Array<number>(300).fill(0)
    for (let i = 0; i < 300; i++) {
      const pair = this.buckets.get(seconds - 299 + i)
      if (pair) [series[i], estimated[i]] = pair
    }
    const known = alias && digest(alias)
    const quotas = frame.quotas.map(q => ({
      ...q, account: q.account === known ? alias : q.account && '·' + q.account.slice(0, 12),
      observedAt: q.observedAt - time + this.at, resetsAt: q.resetsAt === null ? null : q.resetsAt - time + this.at
    }))
    return { ...frame, series, estimated, quotas }
  }
}
