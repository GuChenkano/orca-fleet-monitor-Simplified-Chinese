import { h, s } from '../dom.mjs'
import { compact, cost, dailyTotals, quotaLine, rateText, sourceInfo, time } from './metrics.mjs'

const dateTime = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
const muted = text => h('span', { class: 'quiet' }, text)

export function hostOptions({ hosts, selected }) {
  const local = hosts.find(item => item.id === 'local')
  const remote = hosts.filter(item => item.id !== 'local' && item.id !== 'all')
  const labels = new Map([['all', '全部主机'], ['local', local?.name || '本机']])
  const stale = []
  let lag = ''
  for (const item of remote) {
    const seconds = Math.floor(item.ageMs / 1000)
    const age = seconds >= 60 ? `${Math.floor(seconds / 60)} 分钟` : `${seconds} 秒`
    const state = !item.online ? '离线' : seconds >= 10 ? `滞后 ${age}` : ''
    labels.set(item.id, item.name + (state && selected !== item.id ? ` · ${state}` : ''))
    if (selected === item.id) lag = state
    if (state && (selected === 'all' || selected === item.id)) stale.push(`${item.name} ${state}`)
  }
  if (selected === 'all' && stale.length) lag = `${stale.length} 台滞后或离线`
  return { labels, stale, lag }
}

function quota(q, now, showCost, distinguish) {
  const { label, percent, used, cap, next, pace, stale } = quotaLine(q, now, showCost)
  const level = percent >= 95 ? 'critical' : percent >= 80 ? 'high' : ''
  const title = [
    q.account, `${label} 已用 ${Math.round(percent)}%`, used + cap,
    showCost && next && !cap && '计价数据或样本不足，暂不估算额度上限',
    next && `${dateTime.format(q.resetsAt)} 重置`, `更新于 ${dateTime.format(q.observedAt)}`,
    pace != null && `本窗口已过 ${Math.round(pace)}%`
  ].filter(Boolean).join(' · ')
  return h('span', { class: ['quota', level], title },
    distinguish && h('span', { class: 'alias truncate' }, q.account),
    h('span', {}, label),
    h('span', { class: 'track', style: pace == null ? null : { '--pace': `${pace}%` } },
      h('i', { style: { width: `${percent}%` } })),
    h('b', {}, `${Math.round(percent)}%`),
    used && h('span', { class: 'used' }, used, muted(cap)),
    next && h('span', {}, next),
    stale && h('span', { class: 'age' }, stale))
}

export function sourceRows({ sources, quotas, now, settings }) {
  const windows = new Map()
  if (settings.showQuota) {
    for (const q of quotas) {
      if (!windows.has(q.source)) windows.set(q.source, [])
      windows.get(q.source).push(q)
    }
  }
  const rows = new Map(sources.map(row => [row.source, row]))
  for (const key of windows.keys()) if (!rows.has(key)) rows.set(key, null)
  const result = []
  for (const [key, row] of rows) {
    const limits = windows.get(key) ?? []
    if (!row?.output && !row?.rate && !limits.some(q => now - q.observedAt <= 86_400_000)) continue
    const { name, color } = sourceInfo(key)
    const rate = row?.rate >= .05 ? rateText(row.rate) : '–'
    const summary = row ? compact(row.output) + (settings.showCost ? ` · ${cost(row)}` : '') : '–'
    const distinguish = new Set(limits.map(q => q.account)).size > 1
    result.push(h('button', {
      class: 'source', data: { key, source: key }, style: { '--source': color }, 'aria-haspopup': 'dialog',
      title: `查看 ${name} 用量历史`
    },
    h('span', { class: 'source-top' }, h('i', { class: 'dot' }),
      h('span', { class: 'truncate' }, name), muted(summary), h('strong', {}, rate)),
    limits.sort((a, b) => a.account.localeCompare(b.account) || a.minutes - b.minutes)
      .map(q => quota(q, now, settings.showCost, distinguish))))
  }
  return result.length ? result : [h('p', { class: 'empty' }, '今天还没有来源数据')]
}

const phaseNames = { generating: '生成中', tools: '使用工具', idle: '空闲' }
const levels = new Map(Object.entries({
  off: 0, minimal: 1, low: 1, medium: 2, high: 3, xhigh: 4, max: 5, ultra: 5, ultracode: 5
}))

function effortBadge(token) {
  const level = levels.get(token)
  const tone = token === 'max' ? 'max' : token === 'ultra' || token === 'ultracode' ? 'ultra' : ''
  return h('span', { class: ['effort', tone], title: `推理强度 ${token}` },
    level != null && h('span', { class: 'meter', 'aria-hidden': 'true' },
      Array.from({ length: 5 }, (_, i) => h('i', {
        class: i < level ? 'lit' : '', style: { height: `${4 + 1.5 * i}px` }
      }))),
    h('span', { class: 'truncate' }, token))
}

export function agentRows({ agents, settings, hosts }, expanded) {
  const parents = new Set(agents.map(row => row.id))
  const hostNames = new Map(hosts.map(item => [item.id, item.name]))
  return agents.slice(0, expanded ? agents.length : 6).map(row => {
    const { name, color } = sourceInfo(row.source)
    const project = row.project || '未命名项目'
    const host = row.host && row.host !== 'local' ? hostNames.get(row.host) || row.host : ''
    const detail = [name, row.model, host].filter(Boolean).join(' · ')
    const phase = phaseNames[row.phase]
    const score = row.score == null ? '–' : row.score >= 10_000 ? compact(row.score) : Math.round(row.score).toLocaleString('en-US')
    const live = row.rate >= .05
    const title = [project, detail, phase, row.effort && `推理强度 ${row.effort}`,
      settings.showScore && row.score != null && `性能 ${Math.round(row.score)}${row.provisional ? '（初步，样本较少）' : ''}`,
      live && rateText(row.rate)].filter(Boolean).join(' · ')
    return h('div', {
      class: ['agent', parents.has(row.parentId) && 'child'], title, 'aria-label': title, role: 'listitem',
      data: { key: JSON.stringify([row.host, row.source, row.id]) }, style: { '--source': color }
    },
    h('div', { class: 'project' }, h('b', { class: 'truncate' }, project), h('small', { class: 'truncate' }, detail)),
    h('span', { class: ['phase', row.phase], title: phase },
      row.phase === 'tools' ? s('svg', { class: 'icon', viewBox: '0 0 16 16', 'aria-hidden': 'true' },
        s('path', { d: 'M14 4a4 4 0 0 1-5 5l-5 5a1.5 1.5 0 0 1-2-2l5-5a4 4 0 0 1 5-5L9 5l2 2z' })) : h('i')),
    row.effort && effortBadge(row.effort.toLowerCase()),
    settings.showScore && h('span', {
      class: ['score', (row.phase === 'idle' || row.score == null) && 'dim', row.provisional && 'provisional']
    }, score),
    h('strong', { class: ['agent-rate', !live && 'dim'] }, live ? rateText(row.rate, false) :
      row.phase === 'tools' ? s('svg', { class: 'icon', viewBox: '0 0 16 16', 'aria-label': '等待工具' },
        s('path', { d: 'M4 2h8M4 14h8M5 2v3l6 6v3M11 2v3l-6 6v3' })) : '–'))
  })
}

export function costRows(sources, unpriced) {
  const entries = [...sources].sort((a, b) => (b.usd ?? 0) - (a.usd ?? 0))
  const rows = entries.map(row => {
    const { name, color } = sourceInfo(row.source)
    return h('div', { class: 'cost-row' },
      h('i', { class: 'dot', style: { '--source': color } }), h('span', { class: 'truncate' }, name),
      h('span', {}, cost(row)))
  })
  if (unpriced) rows.push(muted(`有 ${unpriced} 次请求缺少定价。`))
  rows.push(muted('按 API 价格估算，实际账单可能不同。'))
  return rows
}

export function historyRows(rows, source, showCost) {
  if (!rows.length) return [h('p', { class: 'empty' }, '暂无用量历史')]
  return dailyTotals(rows).map(day => {
    const average = day.measuredMs > 0 ? day.measuredOutput * 1000 / day.measuredMs : null
    return h('details', { class: 'day' },
      h('summary', {}, h('b', {}, day.date), h('span', {}, `输出 ${compact(day.output)}`),
        showCost && h('strong', {}, cost(day))),
      h('div', { class: 'day-body' },
        h('div', {}, '输入（含缓存）', h('b', {}, day.input.toLocaleString('en-US'))),
        h('div', {}, '输出', h('b', {}, day.output.toLocaleString('en-US'))),
        h('div', {}, '请求', h('b', {}, day.requests.toLocaleString('en-US'))),
        h('div', {}, '平均速度', h('b', {}, rateText(average))),
        !source && day.peak > 0 && h('div', {}, '峰值', h('b', {},
          rateText(day.peak), day.peakAt != null && ` · ${time(day.peakAt)}`)),
        !source && day.sources.map(item => h('div', { class: 'by-source' },
          h('span', { class: 'truncate' }, sourceInfo(item.source).name),
          h('b', {}, compact(item.output), showCost && ` · ${cost(item)}`))),
        showCost && day.unpriced > 0 && muted(`${day.unpriced} 次请求缺少定价`)))
  })
}
