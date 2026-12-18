// Wires the pieces together inside a worker. Everything that touches the outside world comes in
// through `MonitorDeps`, so tests run the real wiring with a fake CLI and a fake clock.
import type { OrcaWorkerApi } from 'orca/worker'
import { MemoryAlerts, oneLine, type AlertNotice } from './alerts.ts'
import { BEACON_INTERVAL_MS, encodeBeacon } from './beacon.ts'
import { PanelBridge } from './bridge.ts'
import { localAnswer, remoteAnswer, unavailableAnswer } from './process-answer.ts'
import { encodeProcessLine, PROCESS_INTERVAL_MS } from './process-line.ts'
import { largestProcess, type ProcessTable } from './processes.ts'
import type { StarSource } from './star.ts'
import type { TopProcess } from './model.ts'
import { cliLauncherName, type CliResolution, type CommandRunner } from './cli.ts'
import type { CliInfo, LocalSample } from './model.ts'
import { openOwnPanel, pluginKeyFromPath, SHOW_COMMAND_ID } from './open-panel.ts'
import { isPluginKey } from './bounds.ts'
import { FleetPoller, LOCAL_ID } from './poller.ts'
import { readSettings, type FleetSettings } from './settings.ts'
import { WorkerLanguage } from './language.ts'
import { SpeedRuntime, type SpeedDeps } from './speed/runtime.ts'
import { RemoteCollectors } from './speed/remote.ts'
import { STATUS_BAR_ID, statusBarView, speedStatus, type StatusBarView } from './status-bar.ts'
// src/protocol.ts types `fleet.*` requests and posts; tsconfig includes it, nothing imports it.

export const PLUGIN_ID = 'fleet-monitor'
/** "Fleet Monitor: Send a test alert": a labelled test notification, through the alerts' own path. */
export const TEST_ALERT_COMMAND_ID = 'fleet.testAlert'
const TICK_MS = 1_000
const STATUS_BAR_DEBOUNCE_MS = 1_000
/** `statusBar.update` failing with `unavailable` for this long, without a success in between,
 *  means this Orca has no status bar. Orca's own desktop and `orca serve` both construct the
 *  status bar service at start-up (src/main/startup/main-process-plugins.ts), so this is a guard
 *  for hosts without one rather than an expected path. */
const HEADLESS_AFTER_MS = 2 * 60_000
/** While judged headless, the status bar is still tried this often. */
const HEADLESS_RETRY_MS = 60_000
const LOG_REPEAT_MS = 10 * 60_000
/** Longest wait for the sampler's own reads (a Mac's memory) before a sample is taken anyway. */
const PREPARE_WAIT_MS = 3_000
/** After memory pressure was last critical, process reads wait this long (one slow `top` beat). */
export const CRITICAL_HOLD_MS = 120_000

export type WorkerOrca = Pick<OrcaWorkerApi, 'settings' | 'panels' | 'host' | 'log' | 'commands'>

export type MonitorDeps = {
  now: () => number
  setInterval: (fn: () => void, ms: number) => unknown
  clearInterval: (handle: unknown) => void
  setTimeout: (fn: () => void, ms: number) => unknown
  clearTimeout: (handle: unknown) => void
  /** `prepare`, when there is one, reads what a sample needs that takes a child process (a Mac's
   *  memory) and is awaited before each `sample()`. */
  sampler: { sample(): LocalSample; latest(): LocalSample | null; prepare?(): Promise<void> }
  resolveCli: (override: string | null) => CliResolution
  createRunner: (cliPath: () => string | null) => { run: CommandRunner; stop(): void }
  localName: () => string
  runId: () => string
  /** The worker's own file, from which "Show Fleet Monitor" works out this copy's plugin key. */
  workerFile?: string | null
  /** Worker commands the manifest declares; only those are registered. */
  declaredCommands?: readonly string[]
  /** This copy's version (its manifest's), shown at the foot of the panel. */
  version?: string | null
  /** This computer's platform; process.platform when not given. */
  platform?: string
  /** This computer's processes (src/processes.ts on a Mac, src/linux-processes.ts,
   *  src/win-processes.ts); absent where there are none to list. */
  processes?: ProcessSource | null
  /** Ends whatever the readers keep running that nothing else stops (Windows' PowerShell process). */
  dispose?: () => void
  /** Stars this plugin's repository with the person's `gh` when they press the panel's link
   *  (src/star.ts); absent where that is not offered. */
  star?: StarSource | null
  /** Wall clock, epoch ms (process tables carry wall times); Date.now when not given. */
  wall?: () => number
  /** Agent Speed 采集依赖，仅插件入口注入。 */
  speed?: SpeedDeps
  /** The operating system's locales, most preferred first, for when no panel has said Orca's
   *  (src/language.ts osLocales). */
  osLocales?: () => readonly string[]
}

/** A yes-or-no question that must not throw into a snapshot. */
function safely(ask: () => boolean): boolean {
  try {
    return ask()
  } catch {
    return false
  }
}

/** What the monitor needs of src/processes.ts's ProcessSampler. */
export type ProcessSource = {
  readonly supported: boolean
  setPublishing(on: boolean): void
  localTable(): Promise<ProcessTable | null>
  publishTable(): Promise<ProcessTable | null>
  stop(): void
  /** True while the list cannot be read on this computer at all (Windows, when PowerShell cannot
   *  run the reader); nothing is published then, and the panel says why. */
  unavailable?(): boolean
}

export type FleetMonitor = {
  poller: FleetPoller
  bridge: PanelBridge
  settings: () => FleetSettings
  /** The status bar fields last sent, or null. */
  statusBar: () => StatusBarView | null
  /** True once the status bar has been unavailable for a while: slow polling then stops. */
  headless: () => boolean
  /** True while slow-mode polling is off: background monitoring turned off, or no status bar. */
  idleWhenSlow: () => boolean
  /** Runs the sampler and beacon once, as the 5 s timer does; with a sampler that prepares, the
   *  promise settles once the beacon is written. */
  sampleNow: () => void | Promise<void>
  alerts: MemoryAlerts
  stop: () => Promise<void>
}

export async function startFleetMonitor(orca: WorkerOrca, deps: MonitorDeps): Promise<FleetMonitor> {
  const lastLogged = new Map<string, number>()
  const logOnce = (key: string, message: string): void => {
    const now = deps.now()
    if ((lastLogged.get(key) ?? Number.NEGATIVE_INFINITY) + LOG_REPEAT_MS > now) return
    lastLogged.set(key, now)
    orca.log(`fleet-monitor: ${message}`)
  }

  const initial = await orca.settings.get().catch(() => ({}))
  let settings = readSettings(initial)
  let stopped = false
  const speed = deps.speed ? new SpeedRuntime(deps.speed, deps.wall ?? deps.now) : null
  void speed?.configure(initial)
  // The status bar, alerts and health reasons are said in the panel's language: the setting, else
  // Orca's own language as a panel last reported it, else the operating system's.
  const language = new WorkerLanguage(deps.osLocales ?? (() => []))
  language.apply(settings.language)
  let cli = deps.resolveCli(settings.cliPath)
  if (cli.error) logOnce('cli', cli.error)
  const platform = deps.platform ?? process.platform
  const launcher = cliLauncherName(platform)
  let poller: FleetPoller | null = null
  const ownKey = deps.workerFile ? pluginKeyFromPath(deps.workerFile, PLUGIN_ID) : null
  const pluginKey = isPluginKey(ownKey, PLUGIN_ID) ? ownKey : null
  const cliInfo = (): CliInfo => ({
    path: cli.path,
    source: cli.source,
    error: cli.error,
    runError: poller?.environmentError() ?? null,
    launcher,
    ...(safely(() => deps.star?.available() === true) ? { canStar: true } : {}),
    ...(deps.version ? { version: deps.version } : {}),
    ...(pluginKey ? { pluginKey } : {})
  })
  const runner = deps.createRunner(() => cli.path)
  const collectors = speed && deps.speed?.grantFile
    ? new RemoteCollectors(deps.speed.grantFile, runner.run, speed, deps.now, () => activePoller.refreshPairings()) : null

  // Status bar: debounced, skipped when unchanged, and given up on where there is none.
  let statusTimer: unknown = null
  let sendingStatus = false
  let fleetStatus: { remotesPaused: boolean; view: StatusBarView } | null = null
  let lastStatus: StatusBarView | null = null
  let unavailableSince: number | null = null
  let nextStatusRetryAt = 0
  const headless = (): boolean => unavailableSince !== null && deps.now() - unavailableSince >= HEADLESS_AFTER_MS
  // Slow-mode reads only feed the status bar. With background monitoring off (a server that is
  // there to publish its beacon, say) or no status bar, they would go unused.
  const idleWhenSlow = (): boolean => !settings.backgroundMonitoring || headless()
  const fleetPaused = (): boolean => !settings.backgroundMonitoring && !poller?.fleetVisible()
  const pushStatus = async (): Promise<void> => {
    statusTimer = null
    if (stopped || !poller || (headless() && deps.now() < nextStatusRetryAt)) return
    // 扫描完成与机器状态的定时器可能同拍；宿主尚未应答时合并到下次更新，避免重复或乱序。
    if (sendingStatus) return scheduleStatus()
    const remotesPaused = fleetPaused()
    // 速率变动不重排设备、不重建整组提示；收起面板暂停远端时仍须更新统计范围。
    if (fleetStatus?.remotesPaused !== remotesPaused) {
      fleetStatus = { remotesPaused, view: statusBarView(poller.entries().map((e) => e.state), { remotesPaused }) }
    }
    const view = fleetStatus.view
    if (lastStatus && lastStatus.text === view.text && lastStatus.tone === view.tone && lastStatus.tooltip === view.tooltip) return
    sendingStatus = true
    try {
      await orca.host.call('statusBar.update', { id: STATUS_BAR_ID, ...view })
      lastStatus = view
      unavailableSince = null
    } catch (error) {
      const code = (error as { code?: unknown }).code
      if (code === 'unavailable') {
        unavailableSince ??= deps.now()
        nextStatusRetryAt = deps.now() + HEADLESS_RETRY_MS
      } else {
        logOnce('status', `status bar update failed: ${String(code ?? error)}`)
      }
    } finally {
      sendingStatus = false
    }
  }
  let lastSpeed: ReturnType<typeof speedStatus> | undefined
  let sendingSpeed = false
  let speedQueued = false
  let hideRetry: unknown = null
  let hideDelay = TICK_MS
  const pushSpeed = async (): Promise<void> => {
    if (!speed || stopped || !poller) return
    if (sendingSpeed) { speedQueued = true; return }
    if (hideRetry !== null) {
      deps.clearTimeout(hideRetry)
      hideRetry = null
    }
    if (speed.settings.enabled && headless() && deps.now() < nextStatusRetryAt) return
    const total = speed.settings.enabled ? speed.total(poller.entries(), deps.now()) : null
    const item = speedStatus(total, speed.settings.enabled)
    if (lastSpeed?.text === item.text && lastSpeed.visible === item.visible && lastSpeed.tooltip === item.tooltip) return
    sendingSpeed = true
    try {
      await orca.host.call('statusBar.update', item)
      lastSpeed = item
      hideDelay = TICK_MS
    } catch {
      lastSpeed = undefined
      // 关闭后采样时钟不再推送；单独退避重试，重新启用或停用插件时取消。
      if (!stopped && !item.visible && !speedQueued) {
        hideRetry = deps.setTimeout(() => { hideRetry = null; void pushSpeed() }, hideDelay)
        hideDelay = Math.min(HEADLESS_RETRY_MS, 2 * hideDelay)
      }
      logOnce('speedStatus', '独立速率状态栏暂不可用')
    } finally {
      sendingSpeed = false
      if (speedQueued) {
        speedQueued = false
        void pushSpeed()
      }
    }
  }
  const scheduleStatus = (): void => {
    fleetStatus = null
    if (statusTimer === null) statusTimer = deps.setTimeout(() => void pushStatus(), STATUS_BAR_DEBOUNCE_MS)
  }

  // Memory alerts, on every new memory reading of a machine.
  const alerts = new MemoryAlerts({
    now: deps.now,
    enabled: () => settings.memoryAlerts,
    health: () => settings.health,
    memoryRules: () => settings.memoryRules,
    log: (line) => orca.log(`fleet-monitor: ${oneLine(line)}`)
  })
  /** Shows one alert, and writes one line for it to the plugin log with what Orca answered, so
   *  delivery can be checked (`delivered: true` means Orca handed it to the system; Focus or
   *  macOS's notification settings can still hide it). The line never starts like a beacon: the
   *  machine's name in it is on one line, after "fleet-monitor:". */
  const showAlert = async (notice: AlertNotice): Promise<void> => {
    const what = oneLine(`${notice.kind} alert "${notice.title}"`).slice(0, 200)
    try {
      // Only `title` and `body`: Orca refuses a field it does not know.
      const result = (await orca.host.call('notifications.show', { title: notice.title, body: notice.body })) as { delivered?: unknown } | null
      const delivered = result && typeof result === 'object' ? result.delivered : undefined
      orca.log(`fleet-monitor: ${what} sent; Orca answered delivered: ${delivered === true ? 'true' : delivered === false ? 'false' : 'unknown'}`)
    } catch (error) {
      const code = (error as { code?: unknown }).code
      orca.log(`fleet-monitor: ${what} not sent; Orca answered ${oneLine(String(code ?? (error instanceof Error ? error.message : error))).slice(0, 120)}`)
    }
  }

  // One id per worker run: the beacon carries it, and so do the panel posts.
  const runId = deps.runId()
  const wall = deps.wall ?? Date.now
  const processes = deps.processes?.supported ? deps.processes : null
  /** A table's wall time on the worker's clock. */
  const onWorkerClock = (wallAt: number): number => deps.now() - Math.max(0, wall() - wallAt)
  /** When this computer's newest process list was read (worker clock), and its largest process,
   *  last known: replaced only by a newer reading that has memory figures, so it survives a pause
   *  of the sampling (src/merge.ts shows it with its age, and drops it after 15 minutes). The
   *  table itself is not kept for anything. */
  let localListAt: number | null = null
  let localLargest: { largest: TopProcess; at: number } | null = null
  const noteTable = (table: ProcessTable | null): void => {
    if (!table) return
    const takenAt = onWorkerClock(table.takenAt)
    localListAt = takenAt
    const largest = largestProcess(table.rows)
    if (!largest || table.memAgeMs === null) return
    const at = takenAt - table.memAgeMs
    if (!localLargest || at >= localLargest.at) localLargest = { largest, at }
  }
  /** This computer publishes its top processes along with its readings (the beacon setting),
   *  where it can read them. */
  const publishingProcesses = (): boolean => processes !== null && settings.beacon && !processes.unavailable?.()
  /** The background process beat waits while macOS memory pressure is critical, and for
   *  CRITICAL_HOLD_MS after it was last seen critical: a Mac flipping between warning and critical
   *  would otherwise restart `top` (about 2 s of CPU each time) every few seconds, just when it
   *  can least afford it. A reading that says nothing about pressure (none came, or no level in
   *  it) keeps a hold going rather than ending it. A person asking for this computer's list is
   *  still answered (src/processes.ts localTable), critical or not: someone is looking. */
  let criticalUntil = Number.NEGATIVE_INFINITY
  const memoryCritical = (): boolean => {
    const now = deps.now()
    const pressure = deps.sampler.latest()?.macMemory?.pressure ?? null
    if (pressure === 'critical' || (pressure === null && now < criticalUntil)) criticalUntil = now + CRITICAL_HOLD_MS
    return now < criticalUntil
  }
  /** The process beat (one `ps` every PROCESS_INTERVAL_MS, with the slow `top` stream) runs while
   *  the list is published, and while a panel is open here (for this computer's largest process,
   *  which the overview names); not while memory is critical (memoryCritical). An open process
   *  list keeps the fast stream going regardless, until 20 s after its last request. */
  const processBeat = (): boolean => processes !== null && (publishingProcesses() || poller?.mode() === 'fast') && !memoryCritical()
  const syncPublishing = (): void => {
    processes?.setPublishing(processBeat())
  }
  let processSeq = 0
  let processStopped = false
  /** One process beat: this Mac's processes read, and its top list logged for paired desktops
   *  while publishing. */
  const publishProcesses = async (): Promise<void> => {
    syncPublishing()
    if (processStopped || !processes || !processBeat()) return
    const table = await processes.publishTable()
    if (processStopped || !table) return
    noteTable(table)
    if (publishingProcesses()) {
      processSeq += 1
      const line = encodeProcessLine(table, { run: runId, seq: processSeq, intervalMs: PROCESS_INTERVAL_MS })
      if (line) orca.log(line)
    }
    poller?.onLocalProcesses()
  }
  let bridge: PanelBridge | null = null
  const activePoller: FleetPoller = new FleetPoller(
    {
      run: runner.run,
      now: deps.now,
      localSample: () => deps.sampler.latest(),
      localName: deps.localName,
      localPlatform: platform,
      pluginId: PLUGIN_ID,
      localProcesses: () => (localListAt === null && !localLargest ? null : { takenAt: localListAt, lastLargest: localLargest }),
      idleWhenSlow,
      speedDirect: key => !!collectors?.enabled(key),
      speedLogs: () => !!speed?.paired,
      onChange: () => {
        if (!stopped && poller) collectors?.tick(poller.pairings())
        bridge?.notify()
        scheduleStatus()
      },
      onMemoryReading: (reading) => {
        if (reading.id !== LOCAL_ID && fleetPaused()) return
        const notice = alerts.observe(reading)
        if (notice) void showAlert(notice)
      },
      onMemoryLost: (event) => {
        if (event.id !== LOCAL_ID && fleetPaused()) return
        const notice = alerts.stopped(event)
        if (notice) void showAlert(notice)
      },
      onSpeedLog: (id, lines, remoteNow) => speed?.receive(id, lines, remoteNow),
      log: (message) => logOnce(message.split(':')[0] ?? message, message)
    },
    settings
  )
  poller = activePoller
  bridge = new PanelBridge({
    source: activePoller,
    post: (payload) => orca.panels.post('fleet.update', payload),
    now: deps.now,
    cli: cliInfo,
    thresholds: () => ({ ...settings.health, ramUsedBusy: settings.memoryRules.ramUsedBusyPercent }),
    fahrenheit: () => settings.fahrenheit,
    starLink: () => settings.starLink,
    run: runId,
    setTimeout: deps.setTimeout,
    clearTimeout: deps.clearTimeout
  })
  const activeBridge = bridge

  /** A language change says the status bar again at once; health reasons follow on the next
   *  reading of each machine. */
  const languageChanged = (): void => {
    // The CLI's problem, if any, is said in the new language too.
    cli = deps.resolveCli(settings.cliPath)
    lastStatus = null
    // Every machine judged again, so its health reasons are in the new language at once.
    activePoller.updateSettings(settings)
    scheduleStatus()
  }
  /** Orca's language, as a panel reports it with its requests. */
  const noteLocale = (input: unknown): void => {
    const locale = input && typeof input === 'object' ? (input as { locale?: unknown }).locale : undefined
    if (language.noteOrca(locale, settings.language)) languageChanged()
  }
  const disposables: { dispose(): void }[] = []
  disposables.push(
    orca.panels.handle('fleet.snapshot', (input) => {
      noteLocale(input)
      activePoller.heartbeat()
      return activeBridge.snapshot()
    }),
    orca.panels.handle('fleet.heartbeat', (input) => {
      noteLocale(input)
      activePoller.heartbeat()
      return { ok: true as const, mode: activePoller.mode(), seq: activeBridge.currentSeq }
    }),
    // This computer's whole process list (read only while asked), or a paired Mac's newest top
    // list with its age. Counts as a heartbeat: a panel is open.
    orca.panels.handle('fleet.processes', async (input) => {
      const id = input && typeof input === 'object' && typeof input.id === 'string' ? input.id : null
      if (!id) throw Object.assign(new Error('fleet.processes needs { id }'), { code: 'invalid_params' })
      activePoller.heartbeat()
      if (id !== LOCAL_ID) return remoteAnswer(id, activePoller.stateOf(id), activePoller.processLineOf(id), deps.now())
      if (!processes) return unavailableAnswer(id, 'not-mac', 'full')
      if (processes.unavailable?.()) return unavailableAnswer(id, 'no-reader', 'full')
      const table = await processes.localTable()
      noteTable(table)
      activePoller.onLocalProcesses()
      return localAnswer(id, table, deps.now(), wall())
    }),
    // Only ever from a press of the panel's link; never on a timer, never for another repository.
    orca.panels.handle('fleet.star', async () => {
      let starred = false
      try {
        starred = (await deps.star?.star()) === true
      } catch {
        starred = false
      }
      return { starred }
    }),
    orca.panels.handle('fleet.retry', (input) => {
      const id = input && typeof input === 'object' && typeof input.id === 'string' ? input.id : null
      if (!id) throw Object.assign(new Error('fleet.retry needs { id }'), { code: 'invalid_params' })
      activePoller.heartbeat()
      return { ok: activePoller.retry(id) }
    })
  )

  const reloadSettings = async (): Promise<void> => {
    const raw = await orca.settings.get().catch(() => ({}))
    if (stopped) return
    void speed?.configure(raw)
    collectors?.tick(activePoller.pairings())
    void pushSpeed()
    const next = readSettings(raw)
    if (next.cliPath !== settings.cliPath) {
      cli = deps.resolveCli(next.cliPath)
      if (cli.error) logOnce('cli', cli.error)
    }
    settings = next
    if (language.apply(next.language)) languageChanged()
    activePoller.updateSettings(next)
    syncPublishing()
  }
  disposables.push(orca.settings.onDidChange(() => void reloadSettings()))
  if (speed) {
    disposables.push(
      orca.panels.handle('speed.remote', (input, { panel, signal }) => {
        if (signal.aborted || panel.surface !== 'panel' || panel.contributionId !== 'fleet') return { ok: false }
        const ok = collectors?.change(activePoller.pairings(), input) ?? false
        void pushSpeed()
        return { ok }
      }),
      orca.panels.handle('speed.open', async () => {
        await openOwnPanel(runner.run, PLUGIN_ID, deps.workerFile ?? null, 'agent-speed')
        return { opened: true }
      }),
      orca.panels.handle('speed.snapshot', (input) => {
        noteLocale(input)
        if (speed.paired) activePoller.heartbeat(true)
        return speed.snapshot(input?.host, activePoller.entries(), deps.now())
      }),
      orca.panels.handle('speed.overview', () => {
        if (speed.paired) activePoller.heartbeat(true)
        const view = speed.overview(activePoller.entries())
        if (collectors) {
          const pairs = new Map(activePoller.pairings().map(p => [p.id, p]))
          for (const metric of view.machines) {
            const target = pairs.get(metric.id)
            if (target) metric.access = collectors.access(target)
          }
        }
        return view
      }),
      orca.panels.handle('speed.history', (input) => speed.history(input?.host, input?.source, activePoller.entries())),
      orca.panels.handle('speed.enable', async () => {
        await orca.settings.set('speedEnabled', true)
        await reloadSettings()
        return { enabled: speed.settings.enabled }
      })
    )
  }
  // "Show Fleet Monitor", run by the status bar item. Orca stops a worker that registers a command
  // its manifest does not declare, so it is registered only when declared.
  if (deps.declaredCommands?.includes('speed.show')) {
    disposables.push(orca.commands.register('speed.show', () => openOwnPanel(runner.run, PLUGIN_ID, deps.workerFile ?? null, 'agent-speed')))
  }
  if (deps.declaredCommands?.includes(SHOW_COMMAND_ID)) {
    disposables.push(
      orca.commands.register(SHOW_COMMAND_ID, async () => {
        await openOwnPanel(runner.run, PLUGIN_ID, deps.workerFile ?? null)
      })
    )
  }
  // "Fleet Monitor: Send a test alert": so a person can check that this computer shows them.
  if (deps.declaredCommands?.includes(TEST_ALERT_COMMAND_ID)) {
    disposables.push(
      orca.commands.register(TEST_ALERT_COMMAND_ID, async () => {
        await showAlert(alerts.testNotice())
      })
    )
  }


  // The beacon has its own timer so a slow or hung CLI call never delays it.
  let seq = 0
  let speedSeq = 0
  let preparing = false
  const takeSample = (): void => {
    if (stopped) return
    const sample = deps.sampler.sample()
    syncPublishing()
    if (settings.beacon) {
      seq += 1
      const line = encodeBeacon(sample, {
        run: runId,
        seq,
        intervalMs: BEACON_INTERVAL_MS,
        processes: processes?.unavailable?.() ? 'unavailable' : publishingProcesses(),
        version: deps.version ?? null
      })
      if (line) orca.log(line)
    }
    activePoller.onLocalSample()
    const speedLine = speed?.publish(runId, ++speedSeq)
    if (speedLine) orca.log(speedLine)
  }
  const sampleNow = (): void | Promise<void> => {
    const prepare = deps.sampler.prepare
    if (!prepare) {
      takeSample()
      return
    }
    // One sample per read. A read still running (each command has a 2 s timeout) takes this
    // tick's sample when it ends; one that somehow never ends is not waited for past
    // PREPARE_WAIT_MS, so the beacon never stops.
    if (preparing) return
    preparing = true
    return new Promise<void>((resolve) => {
      let done = false
      const finish = (): void => {
        if (done) return
        done = true
        preparing = false
        deps.clearTimeout(timer)
        takeSample()
        resolve()
      }
      const timer = deps.setTimeout(finish, PREPARE_WAIT_MS)
      prepare.call(deps.sampler).then(finish, finish)
    })
  }
  const sampleTimer = deps.setInterval(() => void sampleNow(), BEACON_INTERVAL_MS)
  const processTimer = deps.setInterval(() => void publishProcesses(), PROCESS_INTERVAL_MS)
  syncPublishing()
  const tickTimer = deps.setInterval(() => {
    activePoller.tick()
    collectors?.tick(activePoller.pairings())
    // 读取慢时仍按秒检查过期；完成后用同一帧合计，独立于侧栏、下钻选择和告警刷新。
    if (speed?.settings.enabled) void speed.tick().then(pushSpeed)
  }, TICK_MS)
  activePoller.tick()
  void pushSpeed()
  scheduleStatus()

  return {
    poller: activePoller,
    bridge: activeBridge,
    settings: () => settings,
    statusBar: () => lastStatus,
    headless,
    idleWhenSlow,
    sampleNow,
    alerts,
    stop: async () => {
      stopped = true
      deps.clearInterval(sampleTimer)
      deps.clearInterval(processTimer)
      deps.clearInterval(tickTimer)
      processStopped = true
      processes?.stop()
      deps.dispose?.()
      if (statusTimer !== null) deps.clearTimeout(statusTimer)
      if (hideRetry !== null) deps.clearTimeout(hideRetry)
      activeBridge.dispose()
      activePoller.stop()
      for (const d of disposables) d.dispose()
      await Promise.all([speed?.stop(), collectors?.stop()])
      runner.stop()
    }
  }
}
