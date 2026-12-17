// What 1.2 adds to a machine's detail: the Overview | Activity control, the Activity tab (one card
// of tiles for network, disk, GPU and battery, then the Processes card) and, on Overview, one line
// in the Memory card naming the process that uses the most memory while memory is short.
//
// Everything here draws from one plain view-model, made by toActivityModel() and nothing else:
// that function is the only code that reads the binding's shapes (a MachineModel from toFleet(),
// and a `fleet.processes` answer through toProcessList()), so it is the only thing that changes
// when those shapes change. Untrusted text (process,
// user and machine names, command lines) only ever becomes text nodes or attribute values.
//
// --- The view-model -----------------------------------------------------------------------------
//
// ActivityModel = {
//   tabs: boolean                  // Overview | Activity is shown (the machine has activity to show)
//   notice: string | null          // one fm-notice under Overview's sections (Fleet Monitor there is too old)
//   tiles: {                       // each null when the machine does not report it: no tile is drawn
//     network: { down: number | null, up: number | null,             // bytes per second, now
//                downTrend: Trend | null, upTrend: Trend | null,     // fleet-binding.mjs trendOf
//                downPeak: number | null, upPeak: number | null,     // the window's highest readings
//                now: number } | null                                // the worker's clock
//     disk: { usedBytes: number | null, totalBytes: number | null, readBps: number | null, writeBps: number | null,
//             volumes: { name, usedBytes, totalBytes, pct, main }[] } | null   // every local volume, main first
//     gpu: { pct: number, peak: number | null, avg: number | null, trend: Trend | null, now: number } | null
//     battery: { pct: number, state: 'charging' | 'discharging' | 'charged' | 'not-charging',
//                minutes: number | null, watts: number | null } | null
//   }
//   processes: ProcessesModel | null   // null: this machine has no process list, so no card
//   suggest: { name: string, memory: number, ageSec: number | null } | null
//                                  // the memory line, already past its 5 % floor; ageSec: how old the figure is
// }
// ProcessesModel = {
//   state: 'loading' | 'ready' | 'failed' | 'blocked'
//   top: boolean                   // a remote machine's own top list, not every process
//   truncated: boolean             // this computer had more processes than one answer carries
//   total: number | null           // every process on the machine, when known
//   listed: number                 // rows in this list
//   energy: boolean                // energy impact is reported (a Mac): its column and sort option
//   cpuScale: 'core' | 'computer'  // what a row's CPU is a share of: one core (Activity Monitor,
//                                  // top) or, on Windows, the whole computer (Task Manager)
//   takenAt: number | null         // when the list was taken, worker clock ("Updated 8s ago")
//   sort: 'cpu' | 'memory' | 'energy' | 'name'
//   query: string                  // the search text as typed
//   rows: ProcRow[]                // every row, in no order: sorting, search and the cut are the view's
// }
// ProcRow = {
//   key: string                    // `${pid}:${start}`, stable for one process
//   pid: number, name: string, user: string | null
//   cpu: number | null             // percent of ONE core, as Activity Monitor shows it, so it can exceed
//                                  // 100; on Windows, percent of the whole computer, as Task Manager
//   memory: number | null          // bytes (memory footprint on a Mac)
//   energy: number | null          // energy impact (a Mac)
//   runningSec: number | null
//   command: string | null, hint: string | null   // the command line and, without its program path, the wide row's hint
// }
import { chartSlot } from './chart-view.mjs'
import { frameOf } from './charts.mjs'
import { h, s } from './dom.mjs'
import { HISTORY_SLOTS, MAX_VOLUMES, SLOT_MS, toProcessList } from './fleet-binding.mjs'
import { duration, size } from './format.mjs'

/** Rows drawn before "Show all N", and again after "Show fewer". */
export const FIRST_ROWS = 25
/** The memory line names a process only when it holds at least this share of the machine's RAM. */
export const SUGGEST_FLOOR = 0.05
/** From this age on, the memory line speaks of its figure in the past, with its age. */
export const SUGGEST_PAST_SEC = 60

const finite = (value) => typeof value === 'number' && Number.isFinite(value)
const orNull = (value) => (finite(value) ? value : null)
/** The span a tile's sparkline shows, as the charts do. */
const WINDOW_MS = HISTORY_SLOTS * SLOT_MS

// --- the adapter: the only code that reads the binding's shapes -------------------------------------

/** A machine's tiles from its MachineModel (toFleet: `net`, `disk`, `gpu`, `battery`). */
function tilesOf(machine, now) {
  const { net, disk, gpu, battery } = machine
  return {
    network: net
      ? {
          down: orNull(net.rxBytesPerSec),
          up: orNull(net.txBytesPerSec),
          downTrend: net.rx?.trend ?? null,
          upTrend: net.tx?.trend ?? null,
          downPeak: orNull(net.rx?.stats?.peak),
          upPeak: orNull(net.tx?.stats?.peak),
          now
        }
      : null,
    disk: diskOf(disk),
    gpu: gpu && finite(gpu.pct) ? { pct: gpu.pct, peak: orNull(gpu.stats?.peak), avg: orNull(gpu.stats?.avg), trend: gpu.trend ?? null, now } : null,
    battery:
      battery && battery.present && finite(battery.pct)
        ? {
            pct: battery.pct,
            state: battery.state ?? (battery.source === 'battery' ? 'discharging' : 'not-charging'),
            minutes: orNull(battery.minutesRemaining),
            // Not reported: the caption leaves it out.
            watts: null
          }
        : null
  }
}

/** What the disk tile calls the machine's own disk when its list of disks left it out. */
const STARTUP_DISK = '启动磁盘'

/** The disk tile's model: traffic over every disk, every volume the machine names, and the space
 *  a single tile shows: the main volume's, else the only volume's, else the machine's own disk
 *  figures. A list without the main volume (it did not answer in time) gets the machine's own
 *  figures as a row of their own, so another volume is never labelled with them. null with
 *  nothing to show. */
function diskOf(disk) {
  if (!disk) return null
  const volumes = (disk.volumes ?? []).map((v) => ({ name: v.name, usedBytes: v.usedBytes, totalBytes: v.totalBytes, pct: v.usedPct, main: v.main }))
  const ownTotal = finite(disk.totalBytes) && disk.totalBytes > 0 ? disk.totalBytes : null
  const ownUsed = finite(disk.usedBytes) && disk.usedBytes >= 0 && ownTotal !== null && disk.usedBytes <= ownTotal ? disk.usedBytes : null
  if (volumes.length > 0 && !volumes.some((v) => v.main) && ownTotal !== null && ownUsed !== null) {
    volumes.unshift({ name: STARTUP_DISK, usedBytes: ownUsed, totalBytes: ownTotal, pct: (ownUsed / ownTotal) * 100, main: true })
    // Eight rows at most, as a machine sends: the last named one gives way to it.
    volumes.splice(MAX_VOLUMES)
  }
  const shown = volumes.find((v) => v.main) ?? (volumes.length === 1 ? volumes[0] : null)
  const traffic = { readBps: orNull(disk.readBytesPerSec), writeBps: orNull(disk.writeBytesPerSec) }
  const total = shown ? shown.totalBytes : ownTotal
  const used = shown ? shown.usedBytes : ownUsed
  if (total === null || used === null) return volumes.length > 0 ? { usedBytes: null, totalBytes: null, ...traffic, volumes } : null
  return { usedBytes: used, totalBytes: total, ...traffic, volumes }
}

/** View rows from toProcessList's rows. `share`, when set, is the machine's logical processors: a
 *  row's CPU (percent of one core, as every machine sends it) becomes a share of the whole computer. */
function rowsOf(rows, now, share = null) {
  const out = []
  const seen = new Set()
  for (const r of rows) {
    if (!Number.isSafeInteger(r.pid) || r.pid < 0) continue
    const start = finite(r.start) ? Math.round(r.start) : null
    const key = `${r.pid}:${start ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({
      key,
      pid: r.pid,
      name: r.name || `进程 ${r.pid}`,
      user: r.user || null,
      cpu: share === null || !finite(r.cpuPct) ? orNull(r.cpuPct) : Math.min(100, r.cpuPct / share),
      // A process a minute or two old may have no figure yet: absent, not zero.
      memory: orNull(r.memBytes),
      energy: orNull(r.energy),
      // Start times are epoch seconds.
      runningSec: start === null ? null : Math.max(0, Math.round(now / 1000 - start)),
      // The worker sends no command line, so the open row has none and the wide row no hint.
      command: null,
      hint: null
    })
  }
  return out
}

function processesOf(machine, list, ui, now) {
  const summary = machine.processes
  if (!summary || !['full', 'top', 'waiting'].includes(summary.state)) return null
  // Windows people read a process's CPU off Task Manager, as a share of the whole computer (CPU time
  // over elapsed time and logical processors). Everywhere else it is a share of one core.
  const share = machine.platform === 'win32' && finite(machine.cores) && machine.cores >= 1 ? machine.cores : null
  const cpuScale = share === null ? 'core' : 'computer'
  const base = { top: summary.topList, truncated: false, total: null, listed: 0, energy: false, takenAt: null, sort: ui.sort, query: ui.query, cpuScale, rows: [] }
  if (list === undefined || list === null) return { ...base, state: 'loading' }
  // Every row, unfiltered: sort, search and the cut are the view's (its order can hold still).
  const model = toProcessList(list, {}, now)
  if (model.state === 'loading' || model.state === 'waiting' || (model.state === 'unavailable' && model.reason === 'not-read-yet')) {
    return { ...base, state: 'loading' }
  }
  // This computer cannot read its own list (Windows, where PowerShell may not run the reader).
  if (model.state === 'unavailable' && model.reason === 'no-reader') return { ...base, state: 'blocked' }
  if (model.state !== 'ok') return { ...base, state: 'failed' }
  const rows = rowsOf(model.rows, now, share)
  const energy = rows.some((r) => r.energy !== null)
  return {
    ...base,
    state: 'ready',
    top: model.topList || model.scope === 'top',
    truncated: model.truncated,
    total: orNull(model.total),
    listed: rows.length,
    energy,
    takenAt: orNull(model.takenAt),
    // Energy is only offered where it is reported.
    sort: ui.sort === 'energy' && !energy ? 'cpu' : ui.sort,
    rows
  }
}

/** The memory line: the process using the most memory, while memory is strained or critical and
 *  it holds at least SUGGEST_FLOOR of the machine's RAM. Under pressure a machine can pause its own
 *  process sampling, so the figure may be the last one known: its age goes with it. */
function suggestOf(machine) {
  if (!machine.online || (machine.mem.tone !== 'strained' && machine.mem.tone !== 'critical')) return null
  const top = machine.processes?.largest
  if (!top || !top.name || !finite(top.memBytes)) return null
  const share = finite(top.memPct) ? top.memPct / 100 : finite(machine.mem.totalBytes) && machine.mem.totalBytes > 0 ? top.memBytes / machine.mem.totalBytes : null
  if (share === null || share < SUGGEST_FLOOR) return null
  const ageSec = orNull(machine.processes.memAgeSec) ?? orNull(machine.processes.ageSec)
  return { name: top.name, memory: top.memBytes, ageSec }
}

/**
 * The view-model for one machine. `machine` is its MachineModel (toFleet), `list` the newest
 * answer binding.watchProcesses gave for it (undefined before one arrives), `ui` the person's sort
 * and search, and `now` the worker's clock.
 */
export function toActivityModel({ machine, list, ui = { sort: 'cpu', query: '' }, now }) {
  const live = machine.online && machine.tier === 'full'
  const tiles = live ? tilesOf(machine, now) : { network: null, disk: null, gpu: null, battery: null }
  const processes = live ? processesOf(machine, list, ui, now) : null
  const tabs = live && (processes !== null || Object.values(tiles).some(Boolean))
  // Fleet Monitor there is too old to read these: before 1.2 on a Mac, before 1.3 anywhere else.
  const older = live && !tabs && machine.processes?.state === 'unavailable' && machine.processes.reason === 'outdated'
  const needs = machine.platform === 'darwin' ? '1.2' : '1.3'
  // Its Fleet Monitor is new enough, and says it cannot read them there. Disk space is read
  // without PowerShell, so there may still be a tab, with that one tile in it: the notice is
  // shown either way, or the rest would be missing without a word.
  const blocked = live && machine.processes?.state === 'unavailable' && machine.processes.reason === 'no-reader'
  return {
    tabs,
    notice: older
      ? `将 ${machine.name} 上的 Fleet Monitor 更新至 ${needs} 或更高版本，即可在此查看网络、磁盘和进程。`
      : blocked
        ? `${machine.name} 上的 Windows PowerShell 或性能计数器不可用。Fleet Monitor 无法读取进程，部分其他指标也可能缺失。`
        : null,
    tiles,
    processes,
    suggest: suggestOf(machine)
  }
}

// --- numbers, as the design writes them --------------------------------------------------------------

/** A process's CPU, percent of one core or of the computer: "38%", "5.4%", "<0.1%", "0%", "312%". */
export function procCpu(value) {
  if (!finite(value)) return '–'
  if (value <= 0) return '0%'
  if (value < 0.1) return '<0.1%'
  if (value < 9.95) return `${value.toFixed(1)}%`
  return `${Math.round(value)}%`
}

/** Energy impact: one decimal, whole numbers from 100. */
export function energyText(value) {
  if (!finite(value)) return '–'
  if (value <= 0) return '0.0'
  return value < 99.95 ? value.toFixed(1) : String(Math.round(value))
}

/** A rate in decimal units, at most three figures: { n: '4.2', unit: 'MB/s', text: '4.2 MB/s' }. */
export function rate(bytesPerSec) {
  const make = (n, unit) => ({ n, unit, text: `${n} ${unit}` })
  if (!finite(bytesPerSec) || bytesPerSec < 0) return { n: '–', unit: '', text: '–' }
  if (Math.round(bytesPerSec / 1e3) < 1000) return make(String(Math.round(bytesPerSec / 1e3)), 'KB/s')
  const units = ['MB/s', 'GB/s', 'TB/s']
  let value = bytesPerSec / 1e6
  let u = 0
  while (value >= 999.5 && u < units.length - 1) {
    value /= 1000
    u += 1
  }
  return make(value < 9.95 ? value.toFixed(1) : String(Math.round(value)), units[u])
}

/** A disk's space as the OS reports a disk (decimal): "412 / 994 GB", or "1.42 / 2 TB" from 1,000 GB. */
export function diskSpace(used, total) {
  if (total >= 1e12 - 5e8) {
    const tb = (bytes) => (bytes / 1e12).toFixed(2).replace(/\.?0+$/, '')
    return `${tb(used)} / ${tb(total)} TB`
  }
  return `${Math.round(used / 1e9)} / ${Math.round(total / 1e9)} GB`
}

const pctText = (value) => String(Math.round(value))

// --- icons -----------------------------------------------------------------------------------------

function icon(body, { box = 16, px = 16, cls = null } = {}) {
  return s(
    'svg',
    {
      viewBox: `0 0 ${box} ${box}`,
      width: px,
      height: px,
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': 1.5,
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
      focusable: 'false',
      class: cls
    },
    body
  )
}
const iconSearch = () => icon([s('circle', { cx: 7, cy: 7, r: 4.25 }), s('path', { d: 'M10.25 10.25L13.5 13.5' })])
const iconClear = () => icon(s('path', { d: 'M4.75 4.75l6.5 6.5M11.25 4.75l-6.5 6.5' }))
const iconSort = () => icon(s('path', { d: 'M2.5 4.5h11M2.5 8h7.5M2.5 11.5h4' }), { cls: 'fm-sort-icon' })
const iconCaret = () => icon(s('path', { d: 'M4.5 6.5L8 10l3.5-3.5' }), { cls: 'fm-sort-caret' })
const arrowDown = (px) => icon(s('path', { d: 'M5 1.5v7M2 5.5l3 3 3-3' }), { box: 10, px, cls: 'fm-dir' })
const arrowUp = (px) => icon(s('path', { d: 'M5 8.5v-7M2 4.5l3-3 3 3' }), { box: 10, px, cls: 'fm-dir' })

// --- the control: Overview | Activity ---------------------------------------------------------------

export const TAB_IDS = { overview: 'fm-tab-overview', activity: 'fm-tab-activity' }
export const TAB_PANEL_ID = 'fm-panel'

/** Two tabs in one segmented control; one tab stop (roving tabindex). Labelled by the machine's name. */
export function segControl(name, tab) {
  const button = (id, label) =>
    h(
      'button',
      {
        type: 'button',
        role: 'tab',
        class: 'fm-seg-btn',
        id: TAB_IDS[id],
        'aria-selected': tab === id ? 'true' : 'false',
        'aria-controls': TAB_PANEL_ID,
        tabindex: tab === id ? null : '-1',
        'data-action': 'tab',
        'data-tab': id
      },
      label
    )
  return h('div', { class: 'fm-seg', role: 'tablist', 'aria-label': name, 'data-key': 'seg' }, button('overview', '概览'), button('activity', '活动'))
}

// --- the memory line (Overview) ----------------------------------------------------------------------

/** "3 min ago", "1h 5m ago". */
function ageText(seconds) {
  const minutes = Math.floor(seconds / 60)
  return minutes < 60 ? `${minutes}分钟前` : `${duration(seconds)} 前`
}

/** "python3.12 is using 28.4 GB, more than any other process.", or, for a figure a minute old or
 *  more, "python3.12 was using 28.4 GB 3 min ago, more than any other process." */
export function suggestLine(suggest) {
  if (!suggest) return null
  const past = suggest.ageSec !== null && suggest.ageSec >= SUGGEST_PAST_SEC
  return h(
    'div',
    { class: 'fm-suggest', 'data-key': 'suggest' },
    h('p', {}, past ? `${ageText(suggest.ageSec)}，` : '', h('strong', {}, suggest.name), ' 内存占用最高（', h('strong', {}, size(suggest.memory)), '）')
  )
}

// --- tiles (Activity) ----------------------------------------------------------------------------------

/** A tile's sparkline (chart-view.mjs): `frame` filled, `second` a muted line over it. */
function sparkSlot(key, frame, second, label) {
  return chartSlot({ kind: 'spark', frame, second, rule: null, label }, { class: 'fm-spark-box', 'data-key': `spark:${key}` })
}

/** Every mean and the newest reading in a trend. */
const trendValues = (trend) => [...(trend?.points ?? []).map((p) => p.v), ...(trend?.live ? [trend.live.v] : [])].filter(finite)

/** A trend in other units as percentages of `top`. */
function scaleTrend(trend, top) {
  if (!trend) return null
  const k = top > 0 ? 100 / top : 0
  return {
    ...trend,
    points: trend.points.map((p) => ({ ...p, v: p.v * k, lo: p.lo * k, hi: p.hi * k })),
    live: trend.live ? { ...trend.live, v: trend.live.v * k } : null
  }
}

function meter(pct, caption) {
  return [
    h('span', { class: 'fm-ws-bar', 'aria-hidden': 'true' }, h('span', { style: { width: `${Math.min(100, Math.max(0, pct))}%` } })),
    caption ? h('span', { class: 'fm-tile-cap' }, caption) : null
  ]
}

function tile({ key, label, tone = 'ok', figure, sub, slot, aria }) {
  return h(
    'div',
    { class: 'fm-metric fm-tile', data: { tone }, role: 'group', 'aria-label': aria, 'data-key': `tile:${key}` },
    h('span', { class: 'fm-metric-label' }, label),
    h('span', { class: 'fm-metric-row' }, figure, h('span', { class: 'fm-sub' }, sub)),
    h('div', { class: 'fm-tile-slot' }, slot)
  )
}

/** A big percentage; its figure counts to a new reading (motion.mjs). */
const bigPct = (value) => h('span', { class: 'fm-big' }, h('span', { class: 'fm-num', 'data-num': pctText(value) }, pctText(value)), h('span', { class: 'fm-unit' }, '%'))

function networkTile(net) {
  const down = rate(net.down)
  const up = rate(net.up)
  // Both series on one scale: the larger one's peak in the window, plus 15 %.
  const values = [...trendValues(net.downTrend), ...trendValues(net.upTrend)]
  const top = values.length > 0 ? Math.max(...values) * 1.15 : 0
  return tile({
    key: 'network',
    label: '网络',
    figure: h('span', { class: 'fm-big' }, arrowDown(11), down.n, down.unit ? h('span', { class: 'fm-unit fm-unit--sp' }, down.unit) : null),
    sub: [arrowUp(9), up.text],
    slot: sparkSlot(
      'network',
      frameOf(scaleTrend(net.downTrend, top), net.now, WINDOW_MS),
      frameOf(scaleTrend(net.upTrend, top), net.now, WINDOW_MS),
      // The peak of the readings themselves, not of a minute's mean.
      net.downPeak !== null
        ? `最近 30 分钟网络下载峰值：${rate(net.downPeak).text}`
        : net.upPeak !== null
          ? `最近 30 分钟网络上传峰值：${rate(net.upPeak).text}`
          : '最近 30 分钟暂无网络数据'
    ),
    aria: `网络：下载 ${down.text}，上传 ${up.text}`
  })
}

/** A volume this full is busy, this full strained: a disk near full is what anyone acts on. */
const diskTone = (pct) => (pct >= 95 ? 'strained' : pct >= 90 ? 'busy' : 'ok')

/** One disk: the Disk tile, named after its volume where the machine names it. Several: one wide
 *  Disks tile with a row per volume. Traffic is over every disk together either way. */
function diskTile(disk) {
  const parts = [disk.readBps !== null ? `读 ${rate(disk.readBps).text}` : null, disk.writeBps !== null ? `写 ${rate(disk.writeBps).text}` : null].filter(Boolean)
  const spoken = [disk.readBps !== null ? `读取 ${rate(disk.readBps).text}` : null, disk.writeBps !== null ? `写入 ${rate(disk.writeBps).text}` : null].filter(Boolean)
  if (disk.volumes.length > 1) return disksTile(disk, parts, spoken)
  if (disk.totalBytes === null || disk.usedBytes === null) return null
  const pct = (disk.usedBytes / disk.totalBytes) * 100
  const space = diskSpace(disk.usedBytes, disk.totalBytes)
  const name = disk.volumes[0]?.name ?? null
  return tile({
    key: 'disk',
    label: name ? ['磁盘', h('span', { class: 'fm-vol-name', title: name }, `· ${name}`)] : '磁盘',
    tone: diskTone(pct),
    figure: bigPct(pct),
    sub: space,
    slot: meter(pct, parts.join(' · ')),
    aria: `磁盘${name ? ` ${name}` : ''}：已用 ${pctText(pct)}%，${space}${spoken.length > 0 ? `；${spoken.join('，')}` : ''}`
  })
}

/** Several volumes: each by name with how full it is, and the traffic over all of them. Each
 *  disk is an item of its own to a screen reader, said in a sentence ("Backup: 95% used, …"). */
function disksTile(disk, parts, spoken) {
  const rows = disk.volumes.map((v, i) => {
    const space = diskSpace(v.usedBytes, v.totalBytes)
    return h(
      'li',
      { class: 'fm-vol', data: { tone: diskTone(v.pct) }, 'data-key': `vol:${i}` },
      h('span', { class: 'fm-sr' }, `${v.name}：已用 ${pctText(v.pct)}%，${space}`),
      h(
        'span',
        { class: 'fm-vol-row', 'aria-hidden': 'true' },
        h('span', { class: 'fm-vol-label', title: v.name }, v.name),
        h('span', { class: 'fm-vol-pct' }, `${pctText(v.pct)}%`),
        h('span', { class: 'fm-vol-space' }, space)
      ),
      h('span', { class: 'fm-ws-bar', 'aria-hidden': 'true' }, h('span', { style: { width: `${Math.min(100, Math.max(0, v.pct))}%` } }))
    )
  })
  return h(
    'div',
    { class: 'fm-metric fm-tile fm-tile--wide fm-disks', data: { tone: 'ok' }, role: 'group', 'aria-label': `磁盘${spoken.length > 0 ? `：${spoken.join('，')}` : ''}`, 'data-key': 'tile:disk' },
    h('span', { class: 'fm-disks-head', 'aria-hidden': 'true' }, h('span', { class: 'fm-metric-label' }, '磁盘'), parts.length > 0 ? h('span', { class: 'fm-tile-cap' }, parts.join(' · ')) : null),
    h('ul', { class: 'fm-vols' }, rows)
  )
}

function gpuTile(gpu) {
  const avg = gpu.avg
  const peak = gpu.peak ?? gpu.pct
  return tile({
    key: 'gpu',
    label: 'GPU',
    figure: bigPct(gpu.pct),
    sub: `峰值 ${pctText(peak)}%`,
    slot: sparkSlot(
      'gpu',
      frameOf(gpu.trend, gpu.now, WINDOW_MS),
      null,
      avg === null ? '最近 30 分钟暂无 GPU 数据' : `GPU 最近 30 分钟：平均 ${pctText(avg)}%，峰值 ${pctText(peak)}%`
    ),
    aria: `GPU：${pctText(gpu.pct)}%，峰值 ${pctText(peak)}%`
  })
}

const BATTERY_WORD = { charging: '充电中', discharging: '电池供电', charged: '已充满', 'not-charging': '未充电' }

function batteryTile(b) {
  const time = b.minutes !== null && b.minutes > 0 ? duration(b.minutes * 60) : null
  const watts = b.watts !== null ? `${Math.round(b.watts)} W` : null
  const caption =
    b.state === 'charging'
      ? [time ? `距充满 ${time}` : null, watts]
      : b.state === 'discharging'
        ? [time ? `剩余 ${time}` : null, watts]
        : ['电源适配器']
  const text = caption.filter(Boolean).join(' · ')
  const tone = b.state === 'discharging' ? (b.pct <= 10 ? 'critical' : b.pct <= 20 ? 'busy' : 'ok') : 'ok'
  return tile({
    key: 'battery',
    label: '电池',
    tone,
    figure: bigPct(b.pct),
    sub: BATTERY_WORD[b.state],
    slot: meter(b.pct, text),
    aria: `电池：${pctText(b.pct)}%，${BATTERY_WORD[b.state]}${text ? `，${text}` : ''}`
  })
}

/** One card of tiles; a tile the machine does not report is not drawn, and with none, no card. */
export function tilesSection(tiles) {
  const out = []
  const names = []
  const disk = tiles.disk ? diskTile(tiles.disk) : null
  // Several volumes make one wide tile: it goes after the small ones, which then pair up.
  const wide = disk !== null && tiles.disk.volumes.length > 1
  if (tiles.network) out.push(networkTile(tiles.network)), names.push('网络')
  if (disk && !wide) out.push(disk), names.push('磁盘')
  if (tiles.gpu) out.push(gpuTile(tiles.gpu)), names.push('GPU')
  if (tiles.battery) out.push(batteryTile(tiles.battery)), names.push('电池')
  if (disk && wide) out.push(disk), names.push('磁盘')
  if (out.length === 0) return null
  const label = names.join('、')
  return h('section', { class: 'fm-section fm-tiles', 'aria-label': label, 'data-key': 'tiles' }, out)
}

// --- the list: order, search, the cut ---------------------------------------------------------------

/** Highest first, nulls last. */
function desc(a, b) {
  if (a === b) return 0
  if (a === null) return 1
  if (b === null) return -1
  return b - a
}
const COMPARE = {
  cpu: (a, b) => desc(a.cpu, b.cpu),
  memory: (a, b) => desc(a.memory, b.memory),
  energy: (a, b) => desc(a.energy, b.energy),
  name: (a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' })
}

/** Rows in the order of `sort` (numbers highest first, names A to Z). With `held` (a previous
 *  order, as keys), rows keep that order instead; rows new since then follow, sorted. */
export function arrangeRows(rows, sort, held = null) {
  const compare = COMPARE[sort] ?? COMPARE.cpu
  const sorted = [...rows].sort((a, b) => compare(a, b) || a.pid - b.pid)
  if (!held) return sorted
  const byKey = new Map(rows.map((r) => [r.key, r]))
  const before = new Set(held)
  return held.filter((key) => byKey.has(key)).map((key) => byKey.get(key)).concat(sorted.filter((r) => !before.has(r.key)))
}

/** Search: the name, case ignored, and the process ID, as typed. */
export function matchRows(rows, query) {
  const q = query.trim().toLowerCase()
  if (!q) return rows
  return rows.filter((r) => r.name.toLowerCase().includes(q) || String(r.pid).includes(q))
}

// --- the Processes card -------------------------------------------------------------------------------

const SORT_LABEL = { cpu: 'CPU', memory: '内存', energy: '能耗', name: '名称' }
/** What the live region says after the sort changes. */
export const SORT_SPOKEN = {
  cpu: '已按 CPU 使用率从高到低排序',
  memory: '已按内存占用从高到低排序',
  energy: '已按能耗影响从高到低排序',
  name: '已按名称从 A 到 Z 排序'
}
/** The CPU column's label: a process's CPU is percent of one core, so 100% is one core busy. */
export const CPU_HEAD = '单核 %'
/** On Windows: a share of the whole computer, as Task Manager labels it. */
export const CPU_HEAD_COMPUTER = 'CPU'
/** How a row's CPU is said, after its figure. */
const cpuOf = (p) => (p.cpuScale === 'computer' ? '整机' : '单核')

/** "8 processes match chrome". */
export function matchesSpoken(count, query) {
  const q = query.trim()
  if (count === 0) return `没有匹配“${q}”的进程`
  return `${count} 个进程匹配“${q}”`
}

function countText(p, matches) {
  if (p.state !== 'ready') return ''
  const searching = p.query.trim() !== ''
  // A top list, or this computer's list cut at the answer's size: the count says how many are
  // listed, so it agrees with "Show all N".
  if (p.top || p.truncated) {
    if (searching) return `${matches} / ${p.listed}`
    return p.total !== null && p.total > p.listed ? `前 ${p.listed} / ${p.total}` : `前 ${p.listed}`
  }
  const total = p.total ?? p.listed
  return searching ? `${matches} / ${total}` : String(total)
}

function toolbar(p) {
  const sorts = ['cpu', 'memory', ...(p.energy ? ['energy'] : []), 'name']
  return h(
    'div',
    { class: 'fm-proc-bar' },
    h(
      'div',
      { class: 'fm-search' },
      iconSearch(),
      h('input', {
        type: 'search',
        class: 'fm-search-input',
        placeholder: '搜索',
        'aria-label': '搜索进程',
        autocomplete: 'off',
        spellcheck: 'false',
        'data-input': 'search'
      }),
      p.query
        ? h('button', { type: 'button', class: 'fm-icon-btn fm-ghost fm-search-clear', 'data-action': 'clear-search', 'aria-label': '清空搜索', title: '清空搜索' }, iconClear())
        : null
    ),
    h(
      'span',
      { class: 'fm-sort' },
      iconSort(),
      h(
        'select',
        { class: 'fm-sort-select', 'aria-label': '排序依据', title: '排序依据', 'data-input': 'sort' },
        sorts.map((key) => h('option', { value: key, selected: key === p.sort }, SORT_LABEL[key]))
      ),
      iconCaret()
    )
  )
}

function head(p) {
  const key = (name) => (p.sort === name ? 'is-key' : null)
  return h(
    'div',
    { class: 'fm-proc-head', 'aria-hidden': 'true', 'data-key': 'proc-head' },
    h('span', { class: key('name') }, '名称'),
    h('span', { class: 'fm-proc-hint' }),
    h(
      'span',
      {
        class: ['fm-proc-cpu', key('cpu') ?? (p.sort === 'name' ? 'is-key' : null)],
        title: p.cpuScale === 'computer' ? '与任务管理器一致，按整机计算。100% 表示所有核心满载。' : '以单核为 100%。若一个进程占满四个核心，则显示 400%。'
      },
      p.cpuScale === 'computer' ? CPU_HEAD_COMPUTER : CPU_HEAD
    ),
    p.energy ? h('span', { class: ['fm-proc-energy', key('energy')] }, '能耗') : null,
    h('span', { class: ['fm-proc-mem', key('memory')] }, '内存')
  )
}

/** A row's accessible name: complete at every width, whatever columns show. */
function rowLabel(r, p) {
  const parts = [r.name, `CPU ${procCpu(r.cpu)}（${cpuOf(p)}）`]
  if (p.energy && p.sort === 'energy') parts.push(`能耗影响 ${energyText(r.energy)}`)
  parts.push(`内存 ${size(r.memory)}`)
  return parts.join('，')
}

const moreId = (r) => `fm-proc-more-${r.key.replace(/[^0-9]/g, '-')}`

function rowFacts(r, p) {
  const facts = [
    { k: 'CPU', v: `${procCpu(r.cpu)}（${cpuOf(p)}）`, cls: 'fm-fact--cpu' },
    { k: '内存', v: size(r.memory), cls: 'fm-fact--mem' },
    p.energy ? { k: '能耗影响', v: energyText(r.energy), cls: 'fm-fact--energy' } : null,
    { k: 'PID', v: String(r.pid) },
    r.user ? { k: '用户', v: r.user } : null,
    r.runningSec !== null ? { k: '已运行', v: duration(r.runningSec) } : null
  ].filter(Boolean)
  return h(
    'dl',
    { class: 'fm-facts' },
    facts.map((f) => h('div', { class: f.cls ? `fm-fact ${f.cls}` : 'fm-fact' }, h('dt', {}, f.k), h('dd', {}, f.v)))
  )
}

function procRow(r, p, open, tabStop) {
  const num = (cls, key, text) => h('span', { class: ['fm-proc-num', cls, p.sort === key || (key === 'cpu' && p.sort === 'name') ? 'is-key' : null] }, text)
  return h(
    'li',
    { class: open ? 'fm-proc is-open' : 'fm-proc', 'data-key': `proc:${r.key}`, 'data-flip': '' },
    h(
      'button',
      {
        type: 'button',
        class: 'fm-proc-row',
        'data-action': 'proc',
        'data-id': r.key,
        'aria-expanded': open ? 'true' : 'false',
        'aria-controls': open ? moreId(r) : null,
        'aria-label': rowLabel(r, p),
        title: r.name,
        tabindex: tabStop ? '0' : '-1'
      },
      h('span', { class: 'fm-proc-name' }, r.name),
      h('span', { class: 'fm-proc-hint', 'aria-hidden': 'true' }, r.hint ?? ''),
      num('fm-proc-cpu', 'cpu', procCpu(r.cpu)),
      p.energy ? num('fm-proc-energy', 'energy', energyText(r.energy)) : null,
      num('fm-proc-mem', 'memory', size(r.memory))
    ),
    open
      ? h(
          'div',
          { class: 'fm-proc-more', role: 'region', id: moreId(r), 'aria-label': `${r.name}，进程 ${r.pid}` },
          r.command ? h('p', { class: 'fm-proc-cmd', title: r.command }, r.command) : null,
          rowFacts(r, p)
        )
      : null
  )
}

function skeleton(p) {
  const widths = ['46%', '72%', '38%', '58%', '64%', '42%', '52%', '34%']
  return h(
    'div',
    { class: 'fm-proc-skel fm-skel', role: 'status', 'aria-label': '正在加载进程', 'data-key': 'proc-skel' },
    widths.map((width) =>
      h(
        'div',
        { class: 'fm-proc-skel-row' },
        h('span', { class: 'fm-skel-bar', style: { width } }),
        h('span', { class: 'fm-proc-hint' }),
        h('span', { class: 'fm-skel-bar fm-proc-cpu' }),
        p.energy ? h('span', { class: 'fm-skel-bar fm-proc-energy' }) : null,
        h('span', { class: 'fm-skel-bar fm-proc-mem' })
      )
    )
  )
}

/**
 * The Processes card. `shown` are the rows to draw (ordered, searched and cut by the view),
 * `matches` how many rows the search matched in all, `open` the open row's key, `tabStop` the key of
 * the row that holds the list's one tab stop, `machineName` the machine's name (remote text),
 * `announce` what the live region says, and `now` the worker's clock.
 */
export function processesSection(p, { shown, matches, open, tabStop, machineName, announce, since }) {
  const query = p.query.trim()
  const nodes = [h('div', { class: 'fm-proc-top', 'data-key': 'proc-top' }, h('h2', {}, '进程'), h('span', { class: 'fm-sub' }, countText(p, matches)), toolbar(p))]
  if (p.state === 'loading') {
    nodes.push(h('div', { class: 'fm-proc-list', 'data-key': 'proc-loading' }, head(p), skeleton(p)))
  } else if (p.state === 'blocked') {
    nodes.push(h('p', { class: 'fm-note', 'data-key': 'proc-blocked' }, '本机 Windows PowerShell 或性能计数器不可用，无法读取进程列表。每小时重试一次。'))
  } else if (p.state === 'failed') {
    nodes.push(h('p', { class: 'fm-note', 'data-key': 'proc-failed' }, '暂时无法读取进程列表，几秒后将自动重试。'))
  } else if (query && matches === 0) {
    nodes.push(
      h(
        'div',
        { class: 'fm-proc-empty', role: 'status', 'data-key': 'proc-empty' },
        h('h3', {}, `没有匹配“${query}”的进程`),
        h('p', {}, p.top ? `仅列出 ${machineName} 上最活跃的 ${p.listed} 个进程。你查找的进程可能仍在运行。` : '可按进程名称或 PID 搜索。'),
        h('button', { type: 'button', class: 'fm-btn fm-ghost', 'data-action': 'clear-search' }, '清空搜索')
      )
    )
  } else {
    nodes.push(
      h(
        'div',
        { class: 'fm-proc-list', 'data-key': 'proc-list' },
        head(p),
        h(
          'ul',
          { class: 'fm-procs', role: 'list', 'aria-label': '进程', 'data-key': 'procs' },
          shown.map((r) => procRow(r, p, r.key === open, r.key === tabStop))
        )
      )
    )
    // One footer either way, so the button keeps its place (and the keyboard's focus) when pressed.
    if (shown.length < matches) {
      nodes.push(h('div', { class: 'fm-proc-foot', 'data-key': 'proc-foot' }, h('button', { type: 'button', class: 'fm-foot-link', 'data-action': 'show-all' }, `显示全部 ${matches} 个进程`)))
    } else if (matches > FIRST_ROWS) {
      nodes.push(h('div', { class: 'fm-proc-foot', 'data-key': 'proc-foot' }, h('button', { type: 'button', class: 'fm-foot-link', 'data-action': 'show-fewer' }, '收起')))
    }
  }
  if (p.state === 'ready' && !p.top && p.truncated) {
    nodes.push(h('p', { class: 'fm-note fm-proc-note', 'data-key': 'proc-note' }, `本机进程数量超出单次返回上限，仅列出最活跃的 ${p.listed} 个进程。`))
  }
  if (p.state === 'ready' && p.top) {
    const template = `${machineName} 仅发送内存或 CPU 占用靠前的 ${p.listed} 个进程，并非完整列表。`
    nodes.push(
      p.takenAt === null
        ? h('p', { class: 'fm-note fm-proc-note', 'data-key': 'proc-note' }, template)
        : since('p', { class: 'fm-note fm-proc-note', 'data-key': 'proc-note' }, `${template}{ago}更新。`, p.takenAt)
    )
  }
  nodes.push(h('p', { class: 'fm-sr', role: 'status', 'aria-live': 'polite', 'data-key': 'proc-status' }, announce))
  return h(
    'section',
    {
      class: 'fm-section fm-procs-card',
      'aria-label': '进程',
      'aria-busy': p.state === 'loading' ? 'true' : null,
      data: { sort: p.sort, energy: p.energy ? '' : null },
      'data-key': 'procs-card'
    },
    nodes
  )
}
