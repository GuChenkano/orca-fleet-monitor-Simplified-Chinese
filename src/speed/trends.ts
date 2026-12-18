import { HISTORY_WINDOW_MS } from '../history.ts'
import { SPEED_TTL } from './pair.ts'
import type { OverviewHistory } from './types.ts'

const SLOT_MS = 60_000
type Point = { t: number; value: number }

/** 每分钟保留末点以及它之前的最大实测值，避免短请求在下一次空闲采样时消失。 */
function append(points: Point[], t: number, value: number): void {
  const peak = points.at(-2)
  if (peak && Math.floor(peak.t / SLOT_MS) === Math.floor(t / SLOT_MS)) {
    const last = points.pop()!
    if (last.value > peak.value) points[points.length - 1] = last
  }
  points.push({ t, value })
  while (points.length && points[0]!.t < t - HISTORY_WINDOW_MS) points.shift()
}

/** 两种指标的峰值不一定同时出现，每台设备的两条曲线各自保留真实时间。 */
export class SpeedTrends {
  private machines = new Map<string, { since: number; rate: Point[]; requests: Point[] }>()

  /** 只接收新采样；失联后重新开始，避免曲线跨过没有读数的时段。 */
  add(id: string, t: number, rate: number, requests: number): void {
    let series = this.machines.get(id)
    const last = series?.rate.at(-1)
    if (last && t <= last.t) return
    if (!series || (last && t - last.t > SPEED_TTL)) {
      series = { since: t, rate: [], requests: [] }
      this.machines.set(id, series)
    }
    append(series.rate, t, rate)
    append(series.requests, t, requests)
  }

  /** 缺测或离线立即清除，下一次有效采样不会延续旧曲线。 */
  clear(id: string): void {
    this.machines.delete(id)
  }

  /** 返回有界的列式数据，快照不采样，也不把最新值填充到当前时间。 */
  read(id: string, now: number, offset = 0): OverviewHistory {
    const series = this.machines.get(id)
    const recent = (p: Point) => p.t >= now + offset - HISTORY_WINDOW_MS
    const rate = series?.rate.filter(recent) ?? []
    const requests = series?.requests.filter(recent) ?? []
    const t = rate.map(p => p.t - offset)
    const history: OverviewHistory = { since: series?.since ?? null, t, rate: rate.map(p => p.value), requests: requests.map(p => p.value) }
    if (offset) history.offset = offset
    if (requests.length !== t.length || requests.some((p, i) => p.t !== rate[i]!.t)) history.requestsT = requests.map(p => p.t - offset)
    return history
  }
}
