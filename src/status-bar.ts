// The one status bar item: the machine that most needs attention. A machine that stopped answering
// while its memory was elevated (`lost`) comes first: it may have run out of memory.
import { gbText, HEALTH_LABELS, isMeasuredCpu, PRESSURE_LABELS, rank, worstMachine } from './health.ts'
import { lostLevel } from './merge.ts'
import type { MachineState } from './model.ts'

export const STATUS_BAR_ID = 'fleet'

export type StatusBarView = {
  text: string
  icon: 'gauge'
  tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
  tooltip: string
}

export type StatusBarOptions = {
  /** Background monitoring is off and no panel is open: paired machines are not being read, so
   *  their last readings would be stale. Only this computer is summed up. */
  remotesPaused?: boolean
}

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text)
const pct = (value: number | null | undefined): string => (value === null || value === undefined ? '–' : `${Math.round(value)}%`)

function cpuText(m: MachineState): string {
  if (isMeasuredCpu(m.cpu.source)) return `CPU ${pct(m.cpu.percent)}`
  if (m.cpu.source === 'load') return m.cpu.percent === null ? 'CPU –' : `CPU ~${pct(m.cpu.percent)}（估算）`
  return 'CPU –'
}

/** Memory as the panel names it: RAM in use for a Mac's own reading, memory pressure for Orca's
 *  reading of a Mac (never "used"), and Orca's figure as before elsewhere. */
function memoryText(m: MachineState): string {
  if (m.memory?.kind === 'unavailable') return '内存数据不可用'
  const memory = m.memory && m.memory.reliable ? m.memory : null
  if (!memory) return '内存 –'
  if (memory.kind === 'used') {
    const mac = memory.mac ?? null
    let text = `RAM 已用 ${pct(memory.percent)}（${gbText(memory.used)}/${gbText(memory.total)} GB）`
    if (mac?.swapUsed) text += ` · 已用交换空间 ${gbText(mac.swapUsed)} GB`
    if (mac?.pressure === 'warning' || mac?.pressure === 'critical') text += ` · 内存压力${PRESSURE_LABELS[mac.pressure]}`
    return text
  }
  if (memory.kind === 'pressure') return `内存压力 ${pct(memory.percent)}`
  return `内存 ${pct(memory.percent)}`
}

/** "stopped answering" or "readings stopped", for a lost machine. */
function lostWords(m: MachineState): string {
  return m.lost?.how === 'stale' ? '读数中断' : '无响应'
}

/** The lost machine to name, if any: the one whose last level was worst, then the latest. */
function worstLost(machines: readonly MachineState[]): MachineState | null {
  let worst: MachineState | null = null
  for (const m of machines) {
    if (!m.lost) continue
    if (!worst || rank(lostLevel(m.lost)) > rank(lostLevel(worst.lost!)) || (rank(lostLevel(m.lost)) === rank(lostLevel(worst.lost!)) && m.lost.since > worst.lost!.since)) worst = m
  }
  return worst
}

/** The level and, when it is not ok, why. */
function levelText(m: MachineState): string {
  const why = m.health.level !== 'ok' && m.health.level !== 'unknown' ? m.health.reasons.filter(Boolean) : []
  const label = HEALTH_LABELS[m.health.level]
  return why.length > 0 ? `${label}（${why.join('；')}）` : label
}

/** "memory " when memory alone sets the machine's level, so the status bar says what is wrong. */
function causeText(m: MachineState): string {
  const { level, cpu, memory } = m.health
  if (level === 'unknown' || memory !== level) return ''
  return cpu !== null && rank(cpu) >= rank(level) ? '' : '内存'
}

export function statusBarView(all: readonly MachineState[], options: StatusBarOptions = {}): StatusBarView {
  const machines = options.remotesPaused ? all.filter((m) => m.kind === 'local') : all
  const online = machines.filter((m) => m.online)
  const offline = machines.filter((m) => m.kind === 'remote' && m.status === 'offline')
  const worst = worstMachine(machines)
  const level = worst?.health.level ?? 'unknown'
  const lost = worstLost(machines)
  let text: string
  let tone: StatusBarView['tone']
  let named: MachineState | null = null
  if (lost && (!worst || worst.lost || rank(lostLevel(lost.lost!)) >= rank(level))) {
    named = lost
    text = `${clip(lost.name, 24)} ${lostWords(lost)}`
    tone = 'danger'
  } else if (worst && rank(level) > rank('ok')) {
    text = `${clip(worst.name, 24)} ${causeText(worst)}${HEALTH_LABELS[level]}`
    tone = level === 'critical' ? 'danger' : level === 'strained' ? 'warning' : 'accent'
  } else {
    text = `${online.length} 台设备正常`
    tone = 'neutral'
  }
  const otherOffline = offline.filter((m) => m !== named).length
  if (otherOffline > 0) {
    text += named ? ` · 另有 ${otherOffline} 台离线` : ` · ${otherOffline} 台离线`
    if (tone === 'neutral' || tone === 'accent') tone = 'warning'
  }
  const lines = machines.map((m) => {
    const name = clip(m.name, 64)
    if (m.lost) {
      const now = m.online ? ` · 当前 ${cpuText(m)} · ${memoryText(m)}` : ''
      return `${name}：${lostWords(m)} · 上次读数：${m.lost.summary}${now}`
    }
    if (!m.online) return `${name}：${m.status === 'connecting' ? '连接中' : '离线'}`
    return `${name}：${levelText(m)} · ${cpuText(m)} · ${memoryText(m)}`
  })
  const paused = all.length > machines.length
  if (paused) lines.push('后台监控已关闭，仅在打开 Fleet Monitor 面板时读取已配对设备。')
  return { text, icon: 'gauge', tone, tooltip: clip(['Fleet Monitor', ...lines].join('\n'), 1_000) }
}
