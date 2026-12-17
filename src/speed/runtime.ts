import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { MachineEntry } from '../poller.ts'
import { aggregate, network, type Contribution } from './aggregate.ts'
import { alias, dayKey, localDay, sourceId, sumDays } from './data.ts'
import { SpeedHistory } from './history.ts'
import { encodeSpeed, rememberMeasurements, safeName, SPEED_TTL, SpeedPeer, type Measurement } from './pair.ts'
import type { Batch, Daily, Frame, ScanOptions, SpeedView } from './types.ts'

type Scanner = { scan(options: ScanOptions): Promise<Batch> }
type Engine = { ingest(batch: Batch): void; frame(now: number): Frame; history(): Daily[] }
export type SpeedDeps = {
  home: string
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
    if (!next.paired) this.session?.peers.clear()
    if (!next.enabled) return this.stop()
    if (this.session && !rescan) return
    this.stop()
    const now = this.now()
    const s: Session = {
      controller: new AbortController(), scanner: this.deps.createScanner(), engine: this.deps.createEngine(),
      history: new SpeedHistory(next.scan.persist ? this.deps.directory() : null),
      restoring: true, scanning: false, loading: true, warnings: [], wsl: new Map(),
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
      s.warnings = ['来源标识无效，请检查 Agent 速度设置。']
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
            for (const reading of extra.responses) batch.responses.push(reading)
            s.wslBatch.agents.push(...extra.agents)
            s.wslBatch.quotas.push(...extra.quotas)
            s.wslBatch.warnings.push(...extra.warnings)
          }
        } catch {
          s.wslBatch.warnings.push('无法读取正在运行的 WSL 发行版。')
        }
        if (signal.aborted) return
      }
      batch.agents.push(...s.wslBatch.agents)
      batch.quotas.push(...s.wslBatch.quotas)
      s.engine.ingest(batch)
      const { today } = s.engine.frame(now)
      s.warnings = [...batch.warnings, ...s.wslBatch.warnings]
      rememberMeasurements(s.measurements, batch.responses, now)
      const date = localDay(now)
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
      s.warnings = ['无法读取部分 Agent 统计，请检查本机日志的访问权限。']
    } finally {
      s.loading = false
      s.scanning = false
    }
  }

  private local(s: Session, now: number): Frame {
    const frame = s.engine.frame(now)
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

  publish(run: string, seq: number): string | null {
    const s = this.session
    if (!s || !this.settings.share || s.loading || this.settings.scan.invalid) return null
    const now = this.now()
    const { line, cursor } = encodeSpeed({
      run, seq, now, account: this.settings.scan.account, frame: this.local(s, now),
      measurements: s.measurements, history: s.historyRows, cursor: s.cursor
    })
    s.cursor = cursor
    return line
  }

  // Called only for a validated environment and its Fleet Monitor plugin key.
  receive(id: string, lines: readonly unknown[], remoteNow: number): void {
    const s = this.session
    if (!s || !this.settings.paired || s.restoring || id === 'all' || id === 'local') return
    const peer = s.peers.get(id) ?? new SpeedPeer()
    const now = this.now()
    const days = peer.receive(lines, now, remoteNow - now)
    if (peer.latest) s.peers.set(id, peer)
    if (days.length) s.history.remote(id, days)
  }

  snapshot(host: string, entries: MachineEntry[], clock: number): SpeedView {
    const s = this.session
    const now = this.now()
    const visible = entries.filter(e => e.state.kind === 'local' || (this.paired && e.state.id !== 'all'))
    const selected = host === 'all' || visible.some(e => e.state.id === host) ? host : 'local'
    const frames: Contribution[] = []
    const connected: MachineEntry[] = []
    const hosts = visible.map(entry => {
      const { id, name, online } = entry.state
      const peer = s?.peers.get(id)
      const local = id === 'local'
      const ageMs = peer ? Math.max(0, now - peer.at) : 0
      const live = local || (online && !!peer && ageMs <= SPEED_TTL)
      const title = safeName(name) || (local ? '本机' : id)
      if (s && live && (selected === 'all' || selected === id)) {
        connected.push(entry)
        if (local) frames.push({ id, name: title, frame: this.local(s, now), time: now, offset: 0, measurements: s.measurements })
        else if (peer?.latest) frames.push({ id, name: title, frame: peer.frame(now, this.settings.scan.account),
          time: peer.latest.time, offset: peer.latest.time - peer.at, measurements: peer.measurements })
      }
      return { id, name: title, online: live, ageMs }
    })
    const settings = this.settings.display
    const warnings = s?.warnings.slice(0, 8) ?? []
    if (s?.history.warning) warnings.push(s.history.warning)
    const frame = aggregate(now, frames)
    // Leave headroom below Orca's 1 MiB request limit even at the fleet cap.
    if (frame.agents.length > 512) warnings.push('仅显示前 512 个 Agent。')
    return {
      ...frame, agents: frame.agents.slice(0, 512), sources: frame.sources.slice(0, 128), quotas: frame.quotas.slice(0, 256),
      now, enabled: !!s, loading: s?.loading ?? false, warnings, hosts, selected,
      net: settings.showNet ? network(connected, clock) : null, settings
    }
  }

  history(host: string, source: string | undefined, entries: MachineEntry[]): { days: Daily[] } {
    const s = this.session
    if (!s) return { days: [] }
    const groups = new Map<string, Daily[]>()
    for (const { state: { id } } of entries) {
      if ((host !== 'all' && id !== host) || (id !== 'local' && !this.paired)) continue
      for (const row of id === 'local' ? s.historyRows : s.history.days(id)) {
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
