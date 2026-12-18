import { t } from '../i18n.mjs'
import { h, morphChildren } from '../dom.mjs'
import { drawNetwork } from './charts.mjs'
import { createLiveReadout } from './live.mjs'
import { compact, cost, rateText, sourceInfo, time } from './metrics.mjs'
import { agentRows, costRows, historyRows, hostOptions, sourceRows } from './rows.mjs'
import { followLanguage } from '../language.mjs'

/** 按原生语言设置更新静态面板文案和辅助属性。 */
function translateStatic() {
  for (const node of document.querySelectorAll('[data-i18n]')) node.textContent = t(node.dataset.i18n)
  for (const attribute of ['title', 'aria-label']) {
    for (const node of document.querySelectorAll(`[data-i18n-${attribute}]`)) {
      node.setAttribute(attribute, t(node.getAttribute(`data-i18n-${attribute}`)))
    }
  }
}
followLanguage(window.orca, translateStatic)
translateStatic()

const byId = id => document.getElementById(id)
const plugin = window.orca?.plugin
const live = createLiveReadout()
const chart = document.querySelector('.live')
chart.before(live.hero)
chart.querySelector('header').append(live.estimate, live.minutes)
chart.append(live.plot)
const picker = byId('host')
const days = byId('days')
const notice = byId('notice')
let host = 'all'
let frame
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
  morphChildren(list, agents.length ? agentRows(frame, expanded) : [h('p', { class: 'empty' }, t('speed.noAgents'))])
  const button = byId('expand')
  button.hidden = agents.length <= 6
  button.textContent = expanded ? t('speed.collapse') : t('speed.showMore', { v0: agents.length - 6 })
  button.setAttribute('aria-expanded', String(expanded))
}

function render(view) {
  const { enabled, settings, today, sources } = view
  byId('consent').hidden = enabled
  byId('dashboard').hidden = !enabled
  const status = view.loading && enabled ? [t('speed.readingUsage'), ...view.warnings] : view.warnings
  notice.textContent = status.join(' · ')
  notice.hidden = !status.length
  if (!enabled) {
    if (days.open) days.close()
    frame = null
    return
  }
  frame = view
  host = view.selected
  const { labels, stale, lag } = hostOptions(view)
  picker.hidden = labels.size <= 2
  morphChildren(picker, [...labels].map(([id, name]) => h('option', { value: id, data: { key: id } }, name)))
  picker.value = host
  picker.title = labels.get(host)
  byId('lag').textContent = lag
  byId('lag').title = stale.join('\n')

  const measured = today.requests > 0
  live.update(view)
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
    const view = await plugin.request('speed.snapshot', { host: requested, locale: window.orca.locale })
    if (host === requested) render(view)
  } catch {
    notice.textContent = frame ? t('speed.refreshFailed') : t('speed.retryStatus')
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
    else message.textContent = t('speed.enableFailed')
  } catch {
    message.textContent = t('speed.enableRetry')
  } finally {
    byId('enable').disabled = false
  }
})
picker.addEventListener('change', () => {
  host = picker.value
  expanded = false
  refresh()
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
  const scope = source ? sourceInfo(source).name : t('speed.allSources')
  byId('scope').textContent = `${scope} · ${picker.hidden ? t('speed.local') : picker.title}`
  const records = byId('records')
  const loading = h('p', { class: 'empty' }, t('speed.readingHistory'))
  records.replaceChildren(loading)
  days.showModal()
  days.scrollTop = 0
  try {
    const query = { host: frame.selected }
    if (source) query.source = source
    const { days: rows } = await plugin.request('speed.history', query)
    if (days.open && loading.isConnected) records.replaceChildren(...historyRows(rows, source, frame.settings.showCost))
  } catch {
    loading.textContent = t('speed.historyFailed')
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
  notice.textContent = t('speed.outsideOrca')
}
