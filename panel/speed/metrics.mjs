// Visual scales, source palette and display units adapted from zoefix/agent-speed
// (MIT, Copyright (c) 2026 zoefix), spec/DESIGN §1, METRICS §7/8/10 and QUOTAS §2.
const sources = new Map([
  ['codex', 'Codex', '#34d399'],
  ['claudeCode', 'Claude Code', '#ff8a65'],
  ['claudeDesktop', 'Claude Desktop', '#b39dff'],
  ['deepseek', 'DeepSeek', '#4d6bfe'],
  ['opencode', 'OpenCode', '#f4b13e'],
  ['gemini', 'Gemini CLI', '#34b8f0'],
  ['omp', 'omp', '#84cc16'],
  ['antigravity', 'Antigravity', '#ec4899'],
  ['workbuddy', 'WorkBuddy', '#11a68b'],
  ['workbuddyAi', 'WorkBuddy AI', '#007ab4'],
  ['zcode', 'ZCode', '#466bff'],
  ['kimi', 'Kimi Code CLI', '#e16f8a'],
  ['grokBuild', 'Grok Build', '#8290a6'],
  ['pi', 'Pi', '#a855f7'],
  ['openclaw', 'OpenClaw', '#de2e1f'],
  ['hermes', 'Hermes Agent', '#b8860b'],
  ['droid', 'Factory Droid', '#9e5f46'],
  ['devin', 'Devin', '#557f14'],
  ['qoder', 'Qoder IDE', '#b3329d'],
  ['qoderCli', 'Qoder CLI', '#7e61b6'],
  ['codebuddyCode', 'CodeBuddy Code', '#18ab06'],
  ['openbitfun', 'OpenBitFun', '#f637f6'],
  ['commandCode', 'Command Code', '#b675c6']
].map(([key, name, color]) => [key, { name, color }]))

export const sourceInfo = key => sources.get(key) ?? { name: key, color: '#7c8798' }

export const palette = [
  [0, '#7c8798'], [.1, '#2dd4bf'], [.3, '#38bdf8'], [.48, '#818cf8'],
  [.64, '#e879f9'], [.78, '#fb7185'], [.9, '#fb923c'], [1, '#facc15']
]

export function heatColor(heat) {
  const i = palette.findIndex(([at]) => heat <= at)
  if (!i) return palette[0][1]
  const [start, from] = palette[i - 1]
  const [end, to] = palette[i]
  return `color-mix(in oklab, ${from}, ${to} ${100 * (heat - start) / (end - start)}%)`
}

export const titles = [
  ['idle', '待机', 0], ['walk', '步行', 0], ['bicycle', '自行车', .02], ['ebike', '电动车', .03],
  ['motorcycle', '摩托车', .04], ['car', '汽车', .06], ['sportsCar', '跑车', .08],
  ['bulletTrain', '高铁', .12], ['raceCar', '赛车', .17], ['maglev', '磁悬浮列车', .24],
  ['jetliner', '喷气客机', .34], ['fighterJet', '战斗机', .5], ['hypersonic', '高超音速飞机', .7],
  ['rocket', '火箭', 1]
]

// The first sample paints immediately. A promotion or demotion must last 0.8 s;
// a dip below half a token/s must last 3 s before parking.
export function nextTitle(previous, rate, redline, now) {
  let index = rate < .5 ? 0 : titles.findLastIndex(([, , threshold]) => rate >= threshold * redline)
  if (!previous) return { index }
  if (index > 0 && index < previous.index && rate >= .9 * titles[previous.index][2] * redline) {
    index = previous.index
  }
  if (index === previous.index) return { index }
  if (index !== previous.pending) return { index: previous.index, pending: index, since: now }
  return now - previous.since >= (index === 0 ? 3000 : 800) ? { index } : previous
}

const scaled = new Intl.NumberFormat('en-US', { minimumSignificantDigits: 3, maximumSignificantDigits: 3, useGrouping: false })
const amount = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const small = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 6 })
const whole = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 })
const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
const secondClock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
const weekday = new Intl.DateTimeFormat('zh-CN', { weekday: 'short' })

export const time = (ms, seconds = false) => (seconds ? secondClock : clock).format(ms)

function scale(value) {
  return value >= 999_500_000 ? 3 : value >= 999_500 ? 2 : value >= 999.5 ? 1 : 0
}

export function compact(value) {
  const i = scale(value)
  return i ? scaled.format(value / 1000 ** i) + ['', 'k', 'M', 'B'][i] : String(Math.round(value))
}

export function rateText(rate, unit = true) {
  if (rate == null) return '–'
  const number = rate > 0 && rate < 9.95 ? rate.toFixed(1) : compact(rate)
  return unit ? `${number} tok/s` : number
}

export function traffic(value) {
  if (value == null) return '–'
  const i = scale(value)
  const number = i ? scaled.format(value / 1000 ** i) : Math.round(value)
  return `${number} ${['B', 'KB', 'MB', 'GB'][i]}/s`
}

export function dollars(value, quota = false) {
  if (value >= 1_000_000) return compact(value)
  if (quota && value >= 100) return whole.format(value)
  if (value > 0 && value < .0000005) return '<0.000001'
  if (value > 0 && value < 1) return small.format(Number(value.toPrecision(2)))
  return amount.format(value)
}

export const cost = row => row.usd == null ? '–' : `${row.unpriced ? '≥' : ''}US$${dollars(row.usd)}`

export function quotaLine(q, now, showCost) {
  const { minutes, resetsAt, observedAt } = q
  const label = minutes % 1440 === 0 ? `${minutes / 1440}d` : minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`
  const reset = resetsAt != null && resetsAt <= now
  const percent = reset ? 0 : Math.max(0, Math.min(q.percent, 100))
  const used = showCost && !reset && q.spentUsd != null ? `US$${dollars(q.spentUsd, true)}` : ''
  const cap = used && q.capUsd != null ? ` / ≈${dollars(q.capUsd, true)}` : ''
  let next = ''
  let pace = null
  if (resetsAt != null && !reset) {
    const left = (resetsAt - now) / 60_000
    pace = Math.max(0, 1 - left / minutes) * 100
    next = left < 60 ? `${Math.max(1, Math.floor(left))}m` : left < 1440 ? `${Math.floor(left / 60)}h` : weekday.format(resetsAt)
  }
  const age = Math.floor((now - observedAt) / 3_600_000)
  const stale = age >= 24 ? `${Math.floor(age / 24)} 天前` : age > 0 ? `${age} 小时前` : ''
  return { label, percent, used, cap, next, pace, stale }
}

// Daily rows are per source. Average speed is a ratio of totals, and the
// day's peak can be repeated on several rows, so it must never be added.
export function dailyTotals(rows) {
  const dates = new Map()
  for (const row of rows) {
    let day = dates.get(row.date)
    if (!day) {
      day = { date: row.date, output: 0, input: 0, requests: 0, measuredOutput: 0, measuredMs: 0,
        peak: 0, peakAt: null, usd: null, unpriced: 0, sources: [] }
      dates.set(row.date, day)
    }
    day.sources.push(row)
    day.output += row.output
    day.input += row.input
    day.requests += row.requests
    day.measuredOutput += row.measuredOutput
    day.measuredMs += row.measuredMs
    if (row.usd != null) day.usd = (day.usd ?? 0) + row.usd
    day.unpriced += row.unpriced
    if (row.peak > day.peak) {
      day.peak = row.peak
      day.peakAt = row.peakAt
    }
  }
  return [...dates.values()].sort((a, b) => b.date.localeCompare(a.date))
}
