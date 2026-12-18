// Agent Speed METRICS §8. Persist daily source totals and irreversible
// fingerprints, never transcripts, per-response usage, aliases or project names.
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { datePattern, dayKey, digest, field, fingerprint, localDay, packDay, sumDays, unpackDay } from './data.ts'
import type { DirectPart } from './pair.ts'
import type { Batch, Daily, Reading } from './types.ts'

type Analyzer = { ingest(batch: Batch): void; history(): Daily[] }
const LOCAL = 'local'

export class SpeedHistory {
  private directory: string | null
  private rows = new Map<string, Map<string, Daily>>()
  private keys = new Map<string, Set<string>>()
  // 直采按设备、日期和来源保存已收指纹及其合计，不落盘逐条计量。
  private direct = new Map<string, { keys: Set<string>; total: Daily }>()
  private owner = new Map<string, string>()
  private baseline = new Map<string, { row: Daily; pending: Set<string> }>()
  private added = new Set<string>()
  private extra: Analyzer | null = null
  private dirty = new Set<string>()
  private saving = Promise.resolve()
  warning = ''

  constructor(directory: string | null) {
    this.directory = directory && join(directory, 'speed-v1')
  }

  async restore(): Promise<void> {
    if (!this.directory) return
    try {
      await mkdir(this.directory, { recursive: true, mode: 0o700 })
      const files = await readdir(this.directory)
      for (const file of files) {
        if (!file.endsWith('.json') || !datePattern.test(file.slice(0, -5))) continue
        try {
          const rows = JSON.parse(await readFile(join(this.directory, file), 'utf8')) as unknown[]
          for (const entry of rows) {
            if (!Array.isArray(entry)) throw new Error('无效历史')
            const host = entry[0] === LOCAL ? LOCAL : field(entry[0], fingerprint)
            const row = unpackDay(entry[1])
            if (row.date + '.json' !== file) throw new Error('日期不符')
            const key = dayKey(row)
            if (host === LOCAL) {
              const ids = new Set<string>((entry[2] as unknown[]).map(id => field(id, fingerprint)))
              this.keys.set(key, ids)
              this.baseline.set(key, { row, pending: new Set(ids) })
              for (const id of ids) this.owner.set(id, key)
            } else if (entry[2]) {
              const total = unpackDay(entry[2][0])
              if (dayKey(total) !== key) throw new Error('无效直采日期或来源')
              const keys = new Set<string>((entry[2][1] as unknown[]).map(id => field(id, fingerprint)))
              this.direct.set(host + '/' + key, { keys, total })
            }
            this.put(host, row)
          }
        } catch {
          this.warning = 'speed.warning.historyCorrupt'
        }
      }
      this.dirty.clear()
    } catch {
      this.warning = 'speed.warning.historyOpen'
      this.directory = null
    }
  }

  private put(host: string, row: Daily): void {
    let days = this.rows.get(host)
    if (!days) this.rows.set(host, days = new Map())
    const key = dayKey(row)
    const previous = days.get(key)
    if (previous && JSON.stringify(packDay(previous)) === JSON.stringify(packDay(row))) return
    if (!previous && host !== LOCAL && days.size >= 32_768) return
    days.set(key, row)
    this.dirty.add(row.date)
  }

  remote(id: string, days: Daily[]): void {
    const host = digest(id)
    for (const row of days) this.put(host, row)
  }

  /** 已收逐项指纹取并集；汇总仅作未收完所有页时的保底值，不能把旧合计再加到并集。 */
  collected(id: string, days: Daily[], parts: DirectPart[]): void {
    const host = digest(id)
    const touched = new Set<string>()
    for (const [date, source, fingerprint, input, output, requests, duration, cost] of parts) {
      const key = date + '/' + source
      const name = host + '/' + key
      let seen = this.direct.get(name)
      if (!seen) {
        seen = { keys: new Set(), total: sumDays([], date, source) }
        this.direct.set(name, seen)
      }
      if (seen.keys.has(fingerprint)) continue
      seen.keys.add(fingerprint)
      const row = seen.total
      row.requests += requests
      row.input += input
      row.output += output
      if (duration) { row.measuredOutput += output; row.measuredMs += duration }
      if (cost === null) row.unpriced += requests
      else row.usd = ((row.usd ?? 0) * 1e6 + cost) / 1e6
      this.dirty.add(date)
      touched.add(key)
    }
    for (const day of days) {
      const key = dayKey(day)
      const old = this.rows.get(host)?.get(key)
      if (!old || day.requests > old.requests || (day.requests === old.requests && day.output >= old.output)) {
        this.put(host, old && old.peak > day.peak ? { ...day, peak: old.peak, peakAt: old.peakAt } : day)
      }
      touched.add(key)
    }
    for (const key of touched) {
      const total = this.direct.get(host + '/' + key)?.total
      const old = this.rows.get(host)?.get(key)
      if (total && (!old || total.requests > old.requests)) {
        this.put(host, { ...total, peak: old?.peak ?? 0, peakAt: old?.peakAt ?? null })
      }
    }
  }

  // A cold scan may replay one day over many batches. Replace its stored
  // contribution only once all old keys returned. If some logs were deleted,
  // add only previously unseen keys to the saved day, with normal engine upserts.
  local(responses: Reading[], days: Daily[], createEngine: () => Analyzer): void {
    if (!this.directory) {
      this.rows.set(LOCAL, new Map(days.map(day => [dayKey(day), day])))
      return
    }
    const additional: Reading[] = []
    const changed = new Set<string>()
    for (const r of responses) {
      const id = digest(r.key)
      const date = localDay(r.endMs)
      const key = date + '/' + r.source
      const before = this.owner.get(id)
      changed.add(date)
      if (before) this.baseline.get(before)?.pending.delete(id)
      if (before !== key) {
        if (before) {
          const oldDate = before.split('/')[0]!
          changed.add(oldDate)
          const old = this.keys.get(before)!
          old.delete(id)
          if (!old.size) this.rows.get(LOCAL)?.delete(before)
          this.dirty.add(oldDate)
        }
        this.owner.set(id, key)
        let ids = this.keys.get(key)
        if (!ids) this.keys.set(key, ids = new Set())
        ids.add(id)
        this.dirty.add(date)
      }
      if (this.baseline.get(key)?.pending.size && (!before || this.added.has(id))) {
        this.added.add(id)
        additional.push(r)
      }
    }
    if (additional.length) {
      this.extra ??= createEngine()
      this.extra.ingest({ responses: additional, agents: [], quotas: [], warnings: [] })
    }
    const extras = new Map(this.extra?.history().map(row => [dayKey(row), row]))
    for (const row of days) {
      const key = dayKey(row)
      // METRICS §8 repeats the overall daily peak on every source. A new
      // response can change the peak for the other sources on that date.
      if (!changed.has(row.date)) continue
      const saved = this.baseline.get(key)
      if (saved?.pending.size) {
        const extra = extras.get(key)
        if (extra) this.put(LOCAL, sumDays([saved.row, extra], row.date, row.source))
      } else {
        const old = saved?.row
        this.put(LOCAL, old && old.peak > row.peak ? { ...row, peak: old.peak, peakAt: old.peakAt } : row)
      }
    }
  }

  // A new in-flight estimate can set a peak between completed responses.
  observePeak(rows: Daily[], today: Daily): void {
    for (const row of rows) {
      if (today.peak <= row.peak) continue
      row.peak = today.peak
      row.peakAt = today.peakAt
      this.dirty.add(row.date)
    }
  }

  days(id: string): Daily[] {
    const days = this.rows.get(id === LOCAL ? id : digest(id))
    return days ? Array.from(days.values()) : []
  }

  // The worker writes changed dates every 30 seconds and drains them on
  // deactivation. Atomic replacement keeps the last good day across a crash.
  flush(): Promise<void> {
    const directory = this.directory
    if (!directory || !this.dirty.size) return this.saving
    const changed = this.dirty
    this.dirty = new Set()
    this.saving = this.saving.then(async () => {
      const files = new Map<string, unknown[]>()
      for (const date of changed) files.set(date, [])
      for (const [host, days] of this.rows) {
        for (const [key, row] of days) {
          const file = files.get(row.date)
          if (!file) continue
          const seen = this.direct.get(host + '/' + key)
          if (host === LOCAL) file.push([host, packDay(row), Array.from(this.keys.get(key) ?? [])])
          else if (seen) file.push([host, packDay(row), [packDay(seen.total), Array.from(seen.keys)]])
          else file.push([host, packDay(row)])
        }
      }
      for (const [date, rows] of files) {
        const path = join(directory, date + '.json')
        await writeFile(path + '.tmp', JSON.stringify(rows), { mode: 0o600 })
        await rename(path + '.tmp', path)
      }
    }).catch(() => {
      for (const date of changed) this.dirty.add(date)
      this.warning = 'speed.warning.historyWrite'
    })
    return this.saving
  }
}
