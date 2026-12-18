import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { t } from '../../panel/i18n.mjs'
import type { MachineEntry } from '../poller.ts'
import { aggregate, network, type Contribution } from './aggregate.ts'
import { alias, dayKey, localDay, sourceId, sumDays } from './data.ts'
import { SpeedHistory } from './history.ts'
import { encodeSpeed, rememberMeasurements, safeName, SPEED_TTL, SpeedPeer, type DirectPart, type Measurement } from './pair.ts'
import { SpeedTrends } from './trends.ts'
import type { Batch, Daily, Frame, ScanOptions, SpeedView, SpeedOverview, OverviewMetric } from './types.ts'

type Scanner = { scan(options: ScanOptions): Promise<Batch> }
type Engine = { ingest(batch: Batch): void; frame(now: number): Frame; history(): Daily[] }
export type SpeedDeps = {
  home: string
  grantFile?: string
  directory: () => string
  createScanner: () => Scanner
  createEngine: () => Engine
  wslHomes?: (signal: AbortSignal) => Promise<string[]>
}

export function historyDirectory(home: string): string {
  if (process.platform === 'win32') {
    return existsSync('D:/') ? 'D:/Orca/data/fleet-monitor' : join(process.env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'Orca', 'fleet-monitor')
  }
  const data = process.platform === 'darwin' ? join(home, 'Library', 'Application Support') : process.env.XDG_DATA_HOME || join(home, '.local', 'share')
  return join(data, 'orca', 'fleet-monitor')
}

export function speedSettings(raw: Record<string, unknown>) {
  const names = typeof raw.speedSources === 'string' ? raw.speedSources.trim() : ''
  const sources = names.split(/[,，\s]+/).filter(Boolean)
  const account = typeof raw.speedAccount === 'string' ? raw.speedAccount.trim() : ''
  const redline = raw.speedRedline
  return {
    enabled: raw.speedEnabled === true,
    share: raw.speedShare === true,
    paired: raw.speedPaired === true,
    scan: {
      sources, invalid: !!names && (!sources.length || !sources.every(id => sourceId.test(id))),
      account: alias.test(account) ? safeName(account) : '',
      wsl: raw.speedWsl === true,
      persist: raw.speedHistory !== false
    },
    display: {
      minutes: raw.speedMinutes === 1 || raw.speedMinutes === 2 ? raw.speedMinutes : 5,
      redline: typeof redline === 'number' && Number.isInteger(redline) ? Math.max(50, Math.min(2000, redline)) : 2000,
      showCost: raw.speedShowCost !== false, showScore: raw.speedShowScore !== false,
      showQuota: raw.speedShowQuota !== false, showNet: raw.speedShowNet !== false
    }
  }
}

type Session = {
  controller: AbortController
  scanner: Scanner
  engine: Engine
  history: SpeedHistory
  sample: { at: number; frame: Frame | null } | null
  hasData: boolean
  trends: SpeedTrends
  restoring: boolean
  scanning: boolean
  loading: boolean
  warnings: string[]
  wsl: Map<string, Scanner>
  wslBatch: Batch
  wslDue: number
  flushDue: number
  measurements: Map<string, Measurement>
  peers: Map<string, SpeedPeer>
  cursor: number
  historyRows: Daily[]
  today: Daily[]
  date: string
}

export class SpeedRuntime {
  private deps: SpeedDeps
  private now: () => number
  private session: Session | null = null
  private saving = Promise.resolve()
  private direct = new Map<string, string>()
  settings = speedSettings({})

  constructor(deps: SpeedDeps, now: () => number) {
    this.deps = deps
    this.now = now
  }

  get paired(): boolean {
    return this.session !== null && this.settings.paired
  }

  async configure(raw: Record<string, unknown>): Promise<void> {
    const next = speedSettings(raw)
    const rescan = JSON.stringify(next.scan) !== JSON.stringify(this.settings.scan)
    this.settings = next
    if (!next.paired && this.session) {
      for (const id of this.session.peers.keys()) if (!this.direct.has(id)) this.disconnect(id)
    }
    if (!next.enabled) return this.stop()
    if (this.session && !rescan) return
    this.stop()
    const now = this.now()
    const s: Session = {
      controller: new AbortController(), scanner: this.deps.createScanner(), engine: this.deps.createEngine(),
      history: new SpeedHistory(next.scan.persist ? this.deps.directory() : null),
      sample: null, hasData: false, trends: new SpeedTrends(), restoring: true, scanning: false, loading: true, warnings: [], wsl: new Map(),
      wslBatch: { agents: [], quotas: [], responses: [], warnings: [] }, wslDue: now, flushDue: now,
      measurements: new Map(), peers: new Map(), cursor: 0, historyRows: [], today: [], date: ''
    }
    this.session = s
    await this.saving
    if (s.controller.signal.aborted) return
    await s.history.restore()
    if (s.controller.signal.aborted) return
    s.restoring = false
    if (next.scan.invalid) {
      s.warnings = ['speed.warning.invalidSources']
      s.loading = false
      return
    }
    this.refreshDays(s, localDay(this.now()))
    await this.tick()
  }

  stop(): Promise<void> {
    const s = this.session
    if (s) {
      this.session = null
      s.controller.abort()
      if (!s.restoring) this.saving = s.history.flush()
    }
    return this.saving
  }

  private refreshDays(s: Session, date: string): void {
    const { sources } = this.settings.scan
    s.historyRows = s.history.days('local').filter(d => !sources.length || sources.includes(d.source))
    s.today = s.historyRows.filter(d => d.date === date)
    s.date = date
  }

  // Called by the existing worker clock. Only one scan is outstanding, even
  // during cold replay. Snapshot requests never open a file or wait for a scan.
  async tick(): Promise<void> {
    const s = this.session
    if (!s || s.restoring || s.scanning || this.settings.scan.invalid) return
    const { sources, account, wsl } = this.settings.scan
    const signal = s.controller.signal
    const now = this.now()
    const options = { sources, account, now, signal }
    s.scanning = true
    try {
      const batch = await s.scanner.scan({ ...options, home: this.deps.home })
      if (signal.aborted) return
      if (wsl && this.deps.wslHomes && now >= s.wslDue) {
        s.wslDue = now + 5000
        s.wslBatch = { agents: [], quotas: [], responses: [], warnings: [] }
        try {
          const homes = await this.deps.wslHomes(signal)
          for (const home of s.wsl.keys()) if (!homes.includes(home)) s.wsl.delete(home)
          for (const home of homes) {
            if (signal.aborted) return
            let scanner = s.wsl.get(home)
            if (!scanner) s.wsl.set(home, scanner = this.deps.createScanner())
            const extra = await scanner.scan({ ...options, home })
            s.wslBatch.readable ||= extra.readable ?? (extra.responses.length > 0 || extra.agents.length > 0)
            for (const reading of extra.responses) batch.responses.push(reading)
            s.wslBatch.agents.push(...extra.agents)
            s.wslBatch.quotas.push(...extra.quotas)
            s.wslBatch.warnings.push(...extra.warnings)
          }
        } catch {
          s.wslBatch.warnings.push('speed.warning.wsl')
        }
        if (signal.aborted) return
      }
      batch.agents.push(...s.wslBatch.agents)
      batch.quotas.push(...s.wslBatch.quotas)
      s.engine.ingest(batch)
      // 正式扫描器的可用标志来自已解析会话。无此标志的注入式扫描器只根据已见读数判断。
      s.hasData = !!s.wslBatch.readable || (batch.readable ?? (s.hasData || batch.responses.length > 0 || batch.agents.length > 0))
      // 扫描可能超过三秒速率窗口，数字、趋势和配对发布始终使用完成时的同一帧。
      const at = this.now()
      const frame = s.engine.frame(at)
      const { today } = frame
      s.sample = { at, frame: s.hasData ? frame : null }
      if (s.sample.frame) s.trends.add('local', at, frame.rate, frame.generating)
      else s.trends.clear('local')
      s.warnings = [...batch.warnings, ...s.wslBatch.warnings]
      rememberMeasurements(s.measurements, batch.responses, at)
      const date = localDay(at)
      if (batch.responses.length || s.date !== date) {
        s.history.local(batch.responses, s.engine.history(), this.deps.createEngine)
        this.refreshDays(s, date)
      }
      s.history.observePeak(s.today, today)
      if (now >= s.flushDue) {
        s.flushDue = now + 30_000
        void s.history.flush()
      }
    } catch {
      s.sample = { at: this.now(), frame: null }
      s.trends.clear('local')
      s.warnings = ['speed.warning.scan']
    } finally {
      s.loading = false
      s.scanning = false
    }
  }

  private local(s: Session, now: number, frame = s.engine.frame(now)): Frame {
    const sources = new Map(frame.sources.map(row => [row.source, row]))
    // Keep today's stored contributions visible during replay and after a
    // transcript rotates away. History peaks are fleet-wide on a machine,
    // whereas a live source row must retain its own engine peak.
    const date = localDay(now)
    const stored = s.date === date ? s.today : []
    for (const day of stored) {
      const live = sources.get(day.source)
      sources.set(day.source, {
        ...sumDays([day], date, day.source), rate: live?.rate ?? 0, peak: live?.peak ?? 0, peakAt: live?.peakAt ?? null
      })
    }
    const rows = Array.from(sources.values())
    const today = sumDays(rows, date, 'all')
    for (const d of [frame.today, ...stored]) {
      if (d.peak > today.peak) {
        today.peak = d.peak
        today.peakAt = d.peakAt
      }
    }
    const quotas = frame.quotas.map(q => ({ ...q, account: this.settings.scan.account }))
    return { ...frame, sources: rows, today, quotas }
  }

  /** 仅读本机已完成的采样。未启用时不占状态栏，缺测时保留占位，不能当成空闲。 */
  localFrame(now = this.now()): Frame | null | undefined {
    const s = this.session
    if (!s) return undefined
    const sample = s.sample
    return !s.loading && sample && now - sample.at <= SPEED_TTL ? sample.frame : null
  }

  publish(run: string, seq: number): string | null {
    const s = this.session
    if (!s || !this.settings.share || s.loading || this.settings.scan.invalid) return null
    const sentAt = this.now()
    const sample = s.sample
    const live = this.localFrame(sentAt)
    const { line, cursor } = encodeSpeed({
      run, seq, now: sample?.at ?? sentAt, sentAt, account: this.settings.scan.account,
      frame: live && sample ? this.local(s, sample.at, live) : null,
      measurements: s.measurements, history: s.historyRows, cursor: s.cursor
    })
    s.cursor = cursor
    return line
  }

  /** 与日志接收互斥。同一设备切换来源时先丢弃旧读数、趋势和去重表。 */
  authorize(id: string, key?: string): void {
    if (this.direct.get(id) === key) return
    this.disconnect(id)
    if (key) this.direct.set(id, key)
    else this.direct.delete(id)
  }

  disconnect(id: string): void {
    this.session?.peers.delete(id)
    this.session?.trends.clear(id)
  }

  private visible(id: string): boolean {
    return id === 'local' || (id !== 'all' && (this.paired || this.direct.has(id)))
  }

  // 旧分享日志与临时采集帧只接收当前获准的一条通道。
  receive(id: string, lines: readonly unknown[], remoteNow: number, direct?: { key: string; run: string }): boolean {
    const s = this.session
    if (!s || s.restoring || id === 'all' || id === 'local') return false
    if (direct ? this.direct.get(id) !== direct.key : !this.paired || this.direct.has(id)) return false
    const peer = s.peers.get(id) ?? new SpeedPeer()
    const previous = peer.latest
    const now = this.now()
    const parts: DirectPart[] = []
    const days = peer.receive(lines, now, remoteNow - now, (remoteAt, frame) => {
      if (frame) s.trends.add(id, remoteAt, frame.rate, frame.generating)
      else s.trends.clear(id)
    }, direct?.run, parts)
    if (peer.latest) s.peers.set(id, peer)
    const historyId = direct?.key ?? id
    if (direct) s.history.collected(historyId, days, parts)
    else if (days.length) s.history.remote(historyId, days)
    const frame = peer.latest?.frame
    if (frame && (direct || frame.replaying || frame.pendingSources) && previous !== peer.latest) {
      // 直采轮换后仍展示指纹并集；只恢复当日汇总，不把历史重新注入实时曲线。
      const date = frame.today.date
      const rows = new Map(frame.sources.map(row => [row.source, row]))
      for (const day of s.history.days(historyId)) {
        if (day.date !== date || (!direct && frame.pendingSources && !frame.pendingSources.includes(day.source))) continue
        rows.set(day.source, { ...sumDays([day], date, day.source), rate: rows.get(day.source)?.rate ?? 0 })
      }
      frame.sources = [...rows.values()]
      frame.today = sumDays(frame.sources, date, 'all')
    }
    return previous !== peer.latest
  }

  /** 底栏只读现有帧。单机直接返回缓存；多机共用独立页的去重规则，缺测不重算本机引擎。 */
  total(entries: MachineEntry[], clock: number): Frame | null {
    const local = this.localFrame()
    if (!this.session?.peers.size) return local ?? null
    const total = this.snapshot('all', local ? entries : entries.filter(e => e.state.kind !== 'local'), clock)
    return total.sampled ? total : null
  }

  snapshot(host: string, entries: MachineEntry[], clock: number): SpeedView {
    const s = this.session
    const now = this.now()
    const visible = entries.filter(e => this.visible(e.state.id))
    const selected = host === 'all' || visible.some(e => e.state.id === host) ? host : 'local'
    const localFrame = this.localFrame(now)
    const frames: Contribution[] = []
    const connected: MachineEntry[] = []
    const hosts = visible.map(entry => {
      const { id, name, online } = entry.state
      const peer = s?.peers.get(id)
      const local = id === 'local'
      const ageMs = peer ? Math.max(0, now - peer.at) : 0
      const live = local || (online && !!peer?.latest?.frame && ageMs <= SPEED_TTL)
      const title = safeName(name) || (local ? t('speed.local') : id)
      if (s && live && (selected === 'all' || selected === id)) {
        connected.push(entry)
        if (local) {
          // 保留当日历史与配额，但不能让它们替失效的实时读数作证，或冲抵仍有效的远端读数。
          const localView = this.local(s, now, localFrame ?? undefined)
          const time = s.sample?.at ?? now
          // 末格对应采样所在的整秒。仅对齐详情副本，未采样的秒补零，重发仍使用原帧。
          const shift = Math.floor(now / 1000) - Math.floor(time / 1000)
          if (localFrame && shift !== 0) {
            const align = (values: number[]) => values.map((_, i) => values[i + shift] ?? 0)
            localView.series = align(localFrame.series)
            localView.estimated = align(localFrame.estimated)
          }
          const frame = localFrame ? localView : { ...localView, rate: 0, estimatedShare: 0, generating: 0, tools: 0, agents: [],
            series: Array(300).fill(0), estimated: Array(300).fill(0), sources: localView.sources.map(row => ({ ...row, rate: 0 })) }
          frames.push({ id, name: title, frame, time, offset: 0, measurements: localFrame ? s.measurements : new Map() })
        } else if (peer?.latest) frames.push({ id, name: title, frame: peer.frame(now, this.settings.scan.account),
          time: peer.latest.time, offset: peer.latest.time - peer.at, measurements: peer.measurements })
      }
      const state: OverviewMetric['state'] = !online ? 'offline' : ageMs > SPEED_TTL ? 'stale' : live ? 'ready' : 'unavailable'
      return { id, name: title, online: live, ageMs, ...(this.direct.has(id) ? { direct: true, state } : {}) }
    })
    const settings = this.settings.display
    const warnings = s?.warnings.slice(0, 8) ?? []
    if (s?.history.warning) warnings.push(s.history.warning)
    const frame = aggregate(now, frames)
    // Leave headroom below Orca's 1 MiB request limit even at the fleet cap.
    if (frame.agents.length > 512) warnings.push('speed.warning.agentLimit')
    return {
      ...frame, agents: frame.agents.slice(0, 512), sources: frame.sources.slice(0, 128), quotas: frame.quotas.slice(0, 256),
      now, enabled: !!s, loading: s?.loading ?? false, sampled: frames.some(f => f.id !== 'local' || !!localFrame),
      warnings: warnings.map(key => t(key)), hosts, selected,
      net: settings.showNet ? network(connected, clock) : null, settings
    }
  }

  /** 首页一次读取所有设备的轻量指标，不触发文件扫描。 */
  overview(entries: MachineEntry[], now = this.now()): SpeedOverview {
    const s = this.session
    return { now, machines: entries.map(({ state: machine }) => {
      const id = machine.id
      const local = machine.kind === 'local'
      const peer = this.visible(id) ? s?.peers.get(id) : undefined
      const at = local ? s?.sample?.at : peer?.at
      const frame = local ? s?.sample?.frame : peer?.latest?.frame
      let state: OverviewMetric['state'] = 'ready'
      if (!machine.online) state = 'offline'
      else if (!s) state = 'disabled'
      else if (local && s.loading) state = 'loading'
      else if (at !== undefined && now - at > SPEED_TTL) state = 'stale'
      else if (!frame) state = 'unavailable'
      if (state === 'ready' && frame && s) {
        const offset = peer?.latest ? peer.latest.time - peer.at : 0
        return { id, state, rate: frame.rate, requests: frame.generating,
          estimated: frame.estimatedShare > 0, history: s.trends.read(id, now, offset) }
      }
      s?.trends.clear(id)
      return { id, state, rate: null, requests: null, estimated: false, history: null }
    }) }
  }

  history(host: string, source: string | undefined, entries: MachineEntry[]): { days: Daily[] } {
    const s = this.session
    if (!s) return { days: [] }
    const groups = new Map<string, Daily[]>()
    for (const { state: { id } } of entries) {
      if ((host !== 'all' && id !== host) || !this.visible(id)) continue
      for (const row of id === 'local' ? s.historyRows : s.history.days(this.direct.get(id) ?? id)) {
        if (source && source !== 'all' && row.source !== source) continue
        const key = dayKey(row)
        let list = groups.get(key)
        if (!list) groups.set(key, list = [])
        list.push(row)
      }
    }
    const days = Array.from(groups.values(), group => {
      const { date, source } = group[0]!
      const { average, ...day } = sumDays(group, date, source)
      return day
    })
    days.sort((a, b) => dayKey(a).localeCompare(dayKey(b)))
    return { days: days.slice(-3200) }
  }
}
