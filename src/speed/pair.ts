// A separate line alongside FLEETMON1, below Orca's 8192-character cutoff.
// Only the local engine can produce it. No CLI arguments or paths come from it.
import { BEACON_INTERVAL_MS } from '../cadence.ts'
import { datePattern, digest, field, fingerprint, label, metric, packDay, sourceId, sumDays, unpackDay } from './data.ts'
import type { AgentRow, Daily, Frame, Phase, Quota, Reading } from './types.ts'

export const SPEED_PREFIX = 'FLEETAS1 '
export const SPEED_MAX_CHARS = 7168
// 附加页只在已授权直采终端中传输，绝不写入分享日志。
export const DIRECT_MAX_CHARS = 19_456
export type DirectPart = [string, string, string, number, number, number, number, number | null]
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
  run: string; seq: number; now: number; sentAt?: number; account: string; frame: Frame | null
  measurements: Map<string, Measurement>; history: Daily[]; cursor: number
}

// The strings shown are short labels, never raw ids, routes, tool input,
// scanner warnings or account information taken from a transcript.
export function safeName(value: string): string {
  return label.test(value) && !/^(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)/i.test(value) ? value : ''
}

export function encodeSpeed(p: Publish): { line: string; cursor: number } {
  // t 一直对应帧的时间。另带日志发送时间，重发不能让旧样本变新；缺测不携带旧帧。
  const header = { r: p.run, q: p.seq, t: p.now, sent: p.sentAt ?? p.now }
  const f = p.frame
  if (!f) return { line: SPEED_PREFIX + JSON.stringify({ ...header, missing: true }), cursor: p.cursor }
  const wire = {
    ...header, ...(f.replaying ? { replaying: true } : f.pendingSources ? { pending: f.pendingSources } : {}),
    rate: f.rate, share: f.estimatedShare, gen: f.generating, tools: f.tools,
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
  for (let i = 0; !f.replaying && i < Math.min(24, p.history.length); i++) {
    const day = p.history[cursor % p.history.length]!
    // 跳过未完成来源和异常日期，不阻塞其他来源的历史轮转。
    if (!f.pendingSources?.includes(day.source) && day.date <= f.today.date && datePattern.test(day.date) &&
        !append(wire.days, packDay(day))) break
    cursor++
  }
  return { line: SPEED_PREFIX + JSON.stringify(wire), cursor }
}

type Packet = {
  run: string; seq: number; time: number; sent: number; frame: Frame | null; measurements: Measurement[]; days: Daily[]; parts?: DirectPart[]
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

export function decodeSpeed(line: string, expectedRun?: string): Packet | null {
  if (line.length > (expectedRun ? DIRECT_MAX_CHARS : SPEED_MAX_CHARS) || !line.startsWith(SPEED_PREFIX)) return null
  try {
    const w = JSON.parse(line.slice(SPEED_PREFIX.length)) as Record<string, unknown>
    // 旧版 FLEETAS1 只有 t，兼容其采样与发送同一时刻的约定。
    const sent = metric(w.sent === undefined ? w.t : w.sent, 5e12)
    const time = metric(w.t, sent)
    const header = { run: field(w.r, /^[A-Za-z0-9_-]{1,16}$/), seq: metric(w.q), time, sent }
    // 临时采集器使用封闭协议，不接收标签、额度或任何额外字段。原分享协议继续兼容旧版本。
    if (expectedRun !== undefined) {
      const keys = w.missing === true ? 'r q t sent missing'
        : 'r q t sent rate share gen tools today sources agents quotas ids days series estimated'
          + (Array.isArray(w.parts) ? ' parts' : '')
          + (w.replaying === true ? ' replaying' : Array.isArray(w.pending) ? ' pending' : '')
      if (header.run !== expectedRun || !Number.isSafeInteger(header.seq) || header.seq < 1 || sent !== time || !Number.isSafeInteger(time) ||
          Object.keys(w).sort().join(' ') !== keys.split(' ').sort().join(' ')) return null
      if (w.missing !== true && (list(w.agents, 0).length || list(w.quotas, 0).length || !Number.isInteger(w.gen) || !Number.isInteger(w.tools) || !list(w.series, 300).length)) return null
    }
    if (w.missing === true) return { ...header, frame: null, measurements: [], days: [] }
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
    const pendingSources = w.pending === undefined ? undefined : list(w.pending, 32).map(s => field(s, sourceId))
    if (pendingSources && (!pendingSources.length || new Set(pendingSources).size !== pendingSources.length || w.replaying === true)) return null
    const days = list(w.days, 24).map(day => unpackDay(day))
    if (days.some(d => d.date > today.date || pendingSources?.includes(d.source)) || (w.replaying === true && days.length)) return null
    const parts = expectedRun && w.parts !== undefined ? list(w.parts, 192).map((item): DirectPart => {
      const a = list(item, 8)
      const date = field(a[0], datePattern)
      const source = field(a[1], sourceId)
      if (a.length !== 8 || date > today.date || new Date(date).toISOString().slice(0, 10) !== date || w.replaying || pendingSources?.includes(source) ||
          !a.slice(3, 7).every(Number.isSafeInteger) || Number(a[5]) < 1) throw new Error('无效直采日统计')
      return [date, source, field(a[2], fingerprint), metric(a[3]), metric(a[4]), metric(a[5]), metric(a[6], 900_000),
        a[7] === null ? null : metric(a[7])]
    }) : undefined
    const measurements = list(w.ids, 32).map(item => {
      const a = list(item, 5)
      const start = metric(a[2], time)
      const end = metric(a[3], time + 1000)
      if (end - start < 500 || end - start > 900_000 || end < time - WINDOW) throw new Error('无效测量区间')
      return { id: field(a[0], fingerprint), source: field(a[1], sourceId), start, end, output: metric(a[4]) }
    })
    return {
      ...header,
      frame: {
        ...(w.replaying === true ? { replaying: true } : pendingSources ? { pendingSources } : {}),
        rate: metric(w.rate, MAX_RATE), estimatedShare: metric(w.share, 1), generating: metric(w.gen, 100_000),
        tools: metric(w.tools, 100_000), series, estimated, agents: list(w.agents, 24).map(unpackAgent),
        sources, today: sumDays([today], today.date, 'all'), quotas: list(w.quotas, 12).map(unpackQuota)
      },
      measurements, days, ...(parts ? { parts } : {})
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
  private sentAt = 0
  private buckets = new Map<number, [number, number]>()
  readonly measurements = new Map<string, Measurement>()

  receive(lines: readonly unknown[], now: number, offset: number, sample: (remoteAt: number, frame: Frame | null) => void, expectedRun?: string, parts?: DirectPart[]): Daily[] {
    const packets: Packet[] = []
    const remoteNow = now + offset
    for (let i = lines.length - 1; i >= 0; i--) {
      const entry = lines[i] as { line?: unknown; ts?: unknown } | null
      if (typeof entry?.line !== 'string' || !entry.line.startsWith(SPEED_PREFIX)) continue
      const packet = decodeSpeed(entry.line, expectedRun)
      if (!packet || packet.sent > remoteNow + 2000 || remoteNow - packet.sent > WINDOW + SPEED_TTL) continue
      if (typeof entry.ts === 'number' && Math.abs(packet.sent - entry.ts) > SPEED_TTL) continue
      if (this.latest?.run === packet.run && packet.seq <= this.latest.seq) break
      if (packets.length && packets[0]!.run !== packet.run) break
      packets.push(packet)
    }
    const latest = packets[0]
    if (!latest || remoteNow - latest.sent > SPEED_TTL || latest.sent - offset < this.sentAt - 2000) return []
    this.sentAt = Math.min(now, latest.sent - offset)
    const days: Daily[] = []
    for (const packet of packets.reverse()) {
      if (packet.parts) parts?.push(...packet.parts)
      // 同一批日志可能同时含有故障和恢复，按顺序通知趋势；重复帧沿用首次校正过的时间。
      const previous = this.latest
      const sameSample = previous?.run === packet.run && previous.time === packet.time
      if (sameSample && !!previous.frame === !!packet.frame && previous.frame?.replaying === packet.frame?.replaying &&
          previous.frame?.pendingSources?.join() === packet.frame?.pendingSources?.join()) {
        // 重发仍可能带来下一页历史，但不能替换实时读数、刷新寿命或重复填入秒级曲线。
        this.latest = { ...previous, seq: packet.seq, sent: packet.sent }
        days.push(...packet.days)
        continue
      }
      // 时差估算不准时，样本年龄也不能小于发送时已过去的时间。
      this.at = Math.min(sameSample ? this.at : packet.time - offset, now - (packet.sent - packet.time))
      this.latest = packet
      // 以发送端时钟排序和压缩，读取时再统一校正；不能让时差重估把新帧挤到旧帧之前。
      if (previous && (packet.run !== previous.run || packet.time < previous.time)) sample(packet.time, null)
      sample(packet.time, packet.frame)
      if (!packet.frame) continue
      const { series, estimated, sources, today, pendingSources } = packet.frame
      const last = Math.floor(packet.time / 1000)
      for (let i = 0; i < series.length; i++) this.buckets.set(last + 1 - series.length + i, [series[i]!, estimated[i]!])
      for (const m of packet.measurements) this.measurements.set(m.id, m)
      // 分批冷回放期间允许实时曲线、速率和去重，不能从半成品来源行反推并覆盖历史。
      if (packet.frame.replaying) continue
      days.push(...packet.days)
      for (const source of sources) {
        if (source.requests && !pendingSources?.includes(source.source)) {
          days.push({ ...source, peak: today.peak, peakAt: today.peakAt })
        }
      }
    }
    for (const second of this.buckets.keys()) if (second < Math.floor(latest.time / 1000) - 299) this.buckets.delete(second)
    for (const [id, m] of this.measurements) if (m.end < latest.time - WINDOW) this.measurements.delete(id)
    return days
  }

  frame(now: number, alias: string): Frame {
    const { time } = this.latest!
    const frame = this.latest!.frame!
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
