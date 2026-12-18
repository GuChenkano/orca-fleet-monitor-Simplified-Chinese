import { t } from '../i18n.mjs'
import { h, s, morphChildren } from '../dom.mjs'
import { createLiveReadout } from './live.mjs'
import { compact, cost, rateText, sourceInfo } from './metrics.mjs'
import { sectionHandle } from '../section-order.mjs'

// The section is a DOM island. Fleet redraws must not reset the range or the cursor.
export function mountSpeedCard(slot, machine, binding) {
  const host = machine.local ? 'local' : machine.id
  const label = h('span', {}, t('speed.fullPanel'))
  const open = h('button', {
    type: 'button', class: 'fm-speed-open fm-ghost', title: t('speed.openPanel')
  }, label, s('svg', { viewBox: '0 0 12 12', width: 12, height: 12, fill: 'none', stroke: 'currentColor',
    'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' },
    s('path', { d: 'M2.5 9.5 9 3M3.5 3H9v5.5' })))
  const error = h('p', { class: 'fm-note', role: 'alert', hidden: true }, t('speed.openFailed'))
  const body = h('div', { class: 'fm-speed-body' }, h('p', { class: 'fm-note' }, t('speed.readingSpeed')))
  slot.append(sectionHandle('speed'), h('div', { class: 'fm-section-head' }, h('h2', {}, 'Agent Speed'), open), error, body)
  open.addEventListener('click', async () => {
    open.disabled = true
    error.hidden = true
    const result = await binding.openSpeed().catch(() => null)
    error.hidden = !!result?.opened
    open.disabled = false
  })

  let live
  const info = h('div', { class: 'fm-speed-sources' })
  const daily = h('dl', { class: 'fm-speed-daily' })
  const note = h('p', { class: 'fm-note', role: 'status' })

  return binding.watchSpeed(host, view => {
    const peer = view?.hosts.find(item => item.id === host)
    let message
    if (!view) message = t('speed.retrySpeed')
    else if (!view.enabled) message = machine.local
      ? t('speed.disabledLocal')
      : t('speed.enablePair')
    // The full panel falls back to local when its selected peer disappears. Never display that here.
    else if (view.selected !== host || host === 'all') message = t('speed.missingPair')
    else if (!machine.local && !peer?.online)
      message = peer?.direct ? t(`speed.state.${peer.state}`) : t('speed.missingShare')
    const action = machine.local && view?.enabled === false ? t('speed.enable') : t('speed.fullPanel')
    if (label.textContent !== action) label.textContent = action
    if (message) {
      live = null
      morphChildren(body, [h('p', { class: 'fm-note' }, message)])
      return
    }

    if (!live) {
      live = createLiveReadout()
      live.hero.querySelector('.reading').append(live.estimate)
      body.replaceChildren(live.hero, h('div', { class: 'fm-speed-controls' }, info, live.minutes),
        live.plot, daily, note)
    }
    live.update(view)
    const { sources, settings, today } = view
    const active = sources.filter(row => row.rate > 0 || row.output > 0).sort((a, b) => b.rate - a.rate || b.output - a.output)
    const names = active.map(row => sourceInfo(row.source).name)
    info.title = names.join(' · ')
    const badges = active.length ? [
      h('i', { style: { background: sourceInfo(active[0].source).color } }),
      h('span', {}, names[0])
    ] : [h('span', {}, t('speed.state.ready'))]
    if (names.length > 1) badges.push(h('span', {}, `+${names.length - 1}`))
    morphChildren(info, badges)

    const stats = [
      [t('speed.todayOutput'), compact(today.output), `${today.output} tokens`],
      [t('speed.requests'), compact(today.requests), t('speed.requestCount', { v0: today.requests })],
      [t('speed.average'), rateText(today.average), t('speed.todayAverage')]
    ]
    if (settings.showCost) stats.push([t('speed.apiEquivalent'), cost(today), t('speed.costHint')])
    morphChildren(daily, stats.map(([key, value, title]) => h('div', { title }, h('dt', {}, key),
      h('dd', {}, today.requests ? value : '–'))))
    const age = machine.local ? 0 : peer.ageMs
    note.textContent = machine.local ? (view.loading ? t('speed.readingUsage') : view.warnings[0] ?? '')
      : age >= 10_000 ? t('speed.deviceLag', { v0: Math.floor(age / 1000) }) : ''
    note.hidden = !note.textContent
  })
}
