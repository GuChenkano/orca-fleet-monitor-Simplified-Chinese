import { h, s, morphChildren } from '../dom.mjs'
import { createLiveReadout } from './live.mjs'
import { compact, cost, rateText, sourceInfo } from './metrics.mjs'

// The section is a DOM island. Fleet redraws must not reset the range or the cursor.
export function mountSpeedCard(slot, machine, binding) {
  const host = machine.local ? 'local' : machine.id
  const label = h('span', {}, '完整面板')
  const open = h('button', {
    type: 'button', class: 'fm-speed-open fm-ghost', title: '打开独立的「Agent 速度」面板，可切换主机并查看历史'
  }, label, s('svg', { viewBox: '0 0 12 12', width: 12, height: 12, fill: 'none', stroke: 'currentColor',
    'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' },
    s('path', { d: 'M2.5 9.5 9 3M3.5 3H9v5.5' })))
  const error = h('p', { class: 'fm-note', role: 'alert', hidden: true }, '打开失败，请在 Orca 侧栏选择「Agent 速度」。')
  const body = h('div', { class: 'fm-speed-body' }, h('p', { class: 'fm-note' }, '正在读取速度…'))
  slot.append(h('div', { class: 'fm-section-head' }, h('h2', {}, 'Agent Speed'), open), error, body)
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
    if (!view) message = '暂时无法读取速度，正在重试…'
    else if (!view.enabled) message = machine.local
      ? '本机采集已关闭。可在「Agent 速度」面板查看说明并开启。'
      : '请在本机开启用量采集和「接收配对设备统计」，并在此设备上开启采集和分享。'
    // The full panel falls back to local when its selected peer disappears. Never display that here.
    else if (view.selected !== host || host === 'all') message = '未接收此设备的统计。请检查本机的「接收配对设备统计」设置。'
    else if (!machine.local && !peer?.online)
      message = '尚未收到此设备的最新统计。请检查远端的用量采集和「向配对设备分享」设置。'
    const action = machine.local && view?.enabled === false ? '前往开启' : '完整面板'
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
    ] : [h('span', {}, '实时')]
    if (names.length > 1) badges.push(h('span', {}, `+${names.length - 1}`))
    morphChildren(info, badges)

    const stats = [
      ['今日输出', compact(today.output), `${today.output} tokens`],
      ['请求', compact(today.requests), `${today.requests} 次请求`],
      ['平均速度', rateText(today.average), '今日平均速度']
    ]
    if (settings.showCost) stats.push(['API 等值', cost(today), '今日费用估算，实际账单可能不同'])
    morphChildren(daily, stats.map(([key, value, title]) => h('div', { title }, h('dt', {}, key),
      h('dd', {}, today.requests ? value : '–'))))
    const age = machine.local ? 0 : peer.ageMs
    note.textContent = machine.local ? (view.loading ? '正在读取用量记录…' : view.warnings[0] ?? '')
      : age >= 10_000 ? `此设备的统计滞后 ${Math.floor(age / 1000)} 秒` : ''
    note.hidden = !note.textContent
  })
}
