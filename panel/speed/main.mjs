import { h, morphChildren } from '../dom.mjs'
import { setupGauge, setupPlot, drawNetwork } from './charts.mjs'
import { compact, cost, rateText, sourceInfo, time } from './metrics.mjs'
import { agentRows, costRows, historyRows, hostOptions, sourceRows } from './rows.mjs'

const byId = id => document.getElementById(id)
const plugin = window.orca?.plugin
const drawGauge = setupGauge(document.querySelector('.hero'))
const drawPlot = setupPlot(byId('plot'))
const picker = byId('host')
const days = byId('days')
const notice = byId('notice')
let host = 'all'
let frame
let minutes
let expanded = false
let timer
let busy = false

function renderAgents() {
  const { agents, settings } = frame
  byId('score-heading').hidden = !settings.showScore || !agents.length
  byId('rate-heading').hidden = !agents.length
  const panel = document.querySelector('.agents')
  panel.classList.toggle('no-score', !settings.showScore)
  panel.classList.toggle('no-effort', !agents.some(agent => agent.effort))
  const list = byId('agent-list')
  morphChildren(list, agents.length ? agentRows(frame, expanded) : [h('p', { class: 'empty' }, '目前没有活跃的 Agent')])
  const button = byId('expand')
  button.hidden = agents.length <= 6
  button.textContent = expanded ? '收起' : `再显示 ${agents.length - 6} 个 Agent`
  button.setAttribute('aria-expanded', String(expanded))
}

function renderPlot() {
  for (const option of byId('minutes').children) {
    option.setAttribute('aria-pressed', String(Number(option.value) === minutes))
  }
  drawPlot(frame, minutes)
}

function render(view) {
  const { enabled, settings, today, sources, generating, tools, rate, estimatedShare } = view
  byId('consent').hidden = enabled
  byId('dashboard').hidden = !enabled
  const status = view.loading && enabled ? ['正在读取用量记录…', ...view.warnings] : view.warnings
  notice.textContent = status.join(' · ')
  notice.hidden = !status.length
  if (!enabled) {
    if (days.open) days.close()
    frame = null
    return
  }
  if (frame?.settings.minutes !== settings.minutes) minutes = settings.minutes
  frame = view
  host = view.selected
  const { labels, stale, lag } = hostOptions(view)
  picker.hidden = labels.size <= 2
  morphChildren(picker, [...labels].map(([id, name]) => h('option', { value: id, data: { key: id } }, name)))
  picker.value = host
  picker.title = labels.get(host)
  byId('lag').textContent = lag
  byId('lag').title = stale.join('\n')

  const sampled = today.requests > 0 || today.peak > 0 || rate > 0 || view.series.some(v => v > 0)
  const measured = today.requests > 0
  byId('rate').textContent = sampled ? rateText(rate, false) : '–'
  byId('activity').textContent = `生成中 ${generating} · 工具 ${tools}`
  drawGauge(view)
  if (!sampled) byId('tier').textContent = view.loading ? '读取中' : '等待数据'
  byId('estimate').hidden = estimatedShare <= 0
  byId('estimate').title = `当前速度中约 ${Math.round(estimatedShare * 100)}% 为估算，回应完成后按实测值校正。`
  renderPlot()
  morphChildren(byId('source-list'), sourceRows(view))
  renderAgents()

  for (const key of ['output', 'input', 'requests']) {
    byId(key).textContent = measured ? compact(today[key]) : '–'
    byId(key).title = measured ? today[key].toLocaleString('en-US') : ''
  }
  byId('average').textContent = rateText(today.average)
  byId('peak').textContent = rateText(today.peak || null)
  byId('peak-at').textContent = today.peakAt == null ? '' : time(today.peakAt)
  byId('cost').hidden = !settings.showCost
  byId('amount').textContent = measured ? cost(today) : '–'
  const detail = byId('breakdown')
  detail.hidden = !settings.showCost || byId('cost').getAttribute('aria-expanded') !== 'true'
  if (!detail.hidden) morphChildren(detail, costRows(sources, today.unpriced))
  byId('network').hidden = !settings.showNet
  if (settings.showNet) drawNetwork(byId('network'), view.net)
}

// Schedule the next snapshot only after the previous one settles. Host changes
// discard the old response and immediately read the newly selected host.
async function refresh() {
  clearTimeout(timer)
  if (document.hidden || busy) return
  busy = true
  const requested = host
  try {
    const view = await plugin.request('speed.snapshot', { host: requested })
    if (host === requested) render(view)
  } catch {
    notice.textContent = frame ? '刷新失败，显示上次读数。正在重试…' : '暂时无法读取采集状态，正在重试…'
    notice.hidden = false
  } finally {
    busy = false
    if (!document.hidden) timer = setTimeout(refresh, requested === host ? 500 : 0)
  }
}

byId('enable').addEventListener('click', async () => {
  byId('enable').disabled = true
  const message = byId('enable-error')
  message.textContent = ''
  try {
    const result = await plugin.request('speed.enable', {})
    if (result.enabled) refresh()
    else message.textContent = '未能开启采集，请查看插件设置。'
  } catch {
    message.textContent = '开启失败，请重试。'
  } finally {
    byId('enable').disabled = false
  }
})
picker.addEventListener('change', () => {
  host = picker.value
  expanded = false
  refresh()
})
byId('minutes').addEventListener('click', event => {
  if (event.target.tagName !== 'BUTTON') return
  minutes = Number(event.target.value)
  renderPlot()
})
byId('expand').addEventListener('click', () => {
  expanded = !expanded
  renderAgents()
})
byId('cost').addEventListener('click', () => {
  const detail = byId('breakdown')
  detail.hidden = !detail.hidden
  byId('cost').setAttribute('aria-expanded', String(!detail.hidden))
  if (!detail.hidden) morphChildren(detail, costRows(frame.sources, frame.today.unpriced))
})

async function history(source) {
  const scope = source ? sourceInfo(source).name : '全部来源'
  byId('scope').textContent = `${scope} · ${picker.hidden ? '本机' : picker.title}`
  const records = byId('records')
  const loading = h('p', { class: 'empty' }, '正在读取历史…')
  records.replaceChildren(loading)
  days.showModal()
  days.scrollTop = 0
  try {
    const query = { host: frame.selected }
    if (source) query.source = source
    const { days: rows } = await plugin.request('speed.history', query)
    if (days.open && loading.isConnected) records.replaceChildren(...historyRows(rows, source, frame.settings.showCost))
  } catch {
    loading.textContent = '无法读取历史，请返回后重试。'
  }
}

byId('source-list').addEventListener('click', event => {
  const row = event.target.closest('[data-source]')
  if (row) history(row.dataset.source)
})
byId('history').addEventListener('click', () => history())
byId('back').addEventListener('click', () => days.close())

if (plugin) {
  document.addEventListener('visibilitychange', refresh)
  refresh()
} else {
  notice.textContent = '请在 Orca 中打开 Agent 速度。'
}
