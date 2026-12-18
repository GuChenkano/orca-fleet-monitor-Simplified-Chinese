import { setLanguage } from '../panel/i18n.mjs'
setLanguage('zh-CN')
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createFleetBinding } from '../panel/fleet-binding.mjs'
import { ISLAND } from '../panel/dom.mjs'
import { mountFleetView } from '../panel/view.mjs'
import { sampleActivitySnapshot } from '../tools/preview/activity-sample.mjs'
import { sampleSpeed } from '../tools/preview/speed-sample.mjs'
import { installFakeDom } from './fake-dom.ts'

const settle = () => new Promise(resolve => setImmediate(resolve))

async function device(t, flags = '') {
  const dom = installFakeDom()
  const fleet = sampleActivitySnapshot()
  const speed = sampleSpeed(new URLSearchParams(flags))
  const calls = []
  const timers = new Set()
  const plugin = {
    on: () => ({ dispose() {} }),
    async request(name, input) {
      calls.push([name, input?.host])
      if (name === 'fleet.snapshot') return fleet
      if (name === 'fleet.processes') return { state: 'loading' }
      if (name === 'speed.open') return { opened: true }
      if (name === 'speed.overview') return { machines: [] }
      if (name === 'speed.snapshot') return { ...speed, selected: input.host }
      throw new Error(name)
    }
  }
  const clock = {
    setInterval(fn, ms) { const timer = { fn, ms }; timers.add(timer); return timer },
    clearInterval(timer) { timers.delete(timer) }
  }
  const binding = createFleetBinding({ plugin }, clock)
  await binding.ready
  const panel = mountFleetView(dom.root, { binding, ...clock })
  t.after(() => { panel.dispose(); binding.dispose(); dom.restore() })
  const find = selector => dom.root.querySelector(selector)
  const tick = async () => {
    for (const timer of timers) if (timer.ms === 1000) timer.fn()
    await settle()
  }
  return { dom, binding, panel, plugin, find, speed, calls, tick }
}

test('独立的每秒速率刷新不重建 CPU 和内存图表数据', async t => {
  const { plugin, find, tick } = await device(t)
  await settle()
  const cpu = find('[data-key="spark:cpu"]')[ISLAND]
  const memory = find('[data-key="spark:mem"]')[ISLAND]
  const wall = 1_888_888_888_888
  plugin.request = async () => ({ now: wall, machines: [{ id: 'local', state: 'ready', rate: 25, requests: 3 }] })
  await tick()
  assert.equal(find('.fm-speed-value').textContent, '25')
  assert.equal(find('[data-speed-chart="rate"]')[ISLAND].frame.end, wall)
  assert.equal(find('[data-key="spark:cpu"]')[ISLAND], cpu)
  assert.equal(find('[data-key="spark:mem"]')[ISLAND], memory)
})

test('从详情或隐藏状态返回首页，下一次响应前不显示旧读数', async t => {
  const { panel, dom, plugin, find, tick } = await device(t)
  const request = plugin.request
  let waiting = false
  plugin.request = (name, input) => name !== 'speed.overview' ? request(name, input) : waiting
    ? new Promise(() => {})
    : Promise.resolve({ machines: [{ id: 'local', state: 'ready', rate: 25, requests: 3 }] })
  const status = () => find('.fm-speed-metrics').getAttribute('data-speed-state')
  await settle()
  await tick()
  assert.equal(status(), 'ready')
  panel.show('mbp')
  waiting = true
  panel.show(null)
  assert.equal(status(), 'loading')
  panel.show('mbp')
  waiting = false
  panel.show(null)
  await settle()
  assert.equal(status(), 'ready')
  waiting = true
  for (const state of ['hidden', 'visible']) {
    dom.document.visibilityState = state
    dom.document.dispatchEvent({ type: 'visibilitychange', target: dom.document })
  }
  assert.equal(status(), 'loading')
})

test('speed is a device overview card, keeps the time range through redraws, releases the watch off-screen', async t => {
  const { dom, binding, panel, find, speed, calls, tick } = await device(t)
  assert.equal(find('.fm-speed'), null)
  assert.deepEqual(calls.map(c => c[0]), ['fleet.snapshot', 'speed.overview'])
  panel.show('mbp')
  await settle()
  assert.deepEqual(calls.at(-1), ['speed.snapshot', 'local'])
  const keys = find('.fm-sections').childNodes.map(n => n.dataset.key)
  assert.deepEqual(keys.slice(keys.indexOf('memory'), keys.indexOf('memory') + 3), ['memory', 'speed', 'workspaces'])
  assert.equal(find('#rate').textContent, '26')
  assert.match(find('.fm-speed-sources').textContent, /Codex/)
  assert.match(find('.fm-speed-daily').textContent, /129k.*182.*34 tok\/s.*US\$18.39/)
  assert.equal(find('#estimate').hidden, false)
  const plot = find('#plot')
  assert.equal(plot.getAttribute('aria-valuemax'), '119')
  find('#minutes [value="1"]').click()
  speed.rate = 13
  speed.estimatedShare = 0
  speed.settings.showCost = false
  speed.sources.push({ ...speed.sources[0], source: 'pi' })
  await binding.refresh()
  await tick()
  assert.equal(find('#plot'), plot)
  assert.equal(plot.getAttribute('aria-valuemax'), '59')
  assert.equal(find('#rate').textContent, '13')
  assert.equal(find('#estimate').hidden, true)
  assert.match(find('.fm-speed-sources').textContent, /Codex\+1/)
  assert.doesNotMatch(find('.fm-speed-daily').textContent, /API|US\$/)
  speed.settings.minutes = 5
  await tick()
  assert.equal(plot.getAttribute('aria-valuemax'), '299')
  const before = calls.length
  dom.document.visibilityState = 'hidden'
  await tick()
  assert.equal(calls.length, before)
  dom.document.visibilityState = 'visible'
  dom.document.dispatchEvent({ type: 'visibilitychange', target: dom.document })
  await settle()
  assert.equal(calls.at(-1)[0], 'speed.snapshot')
  panel.showTab('activity')
  assert.equal(find('.fm-speed'), null)
  const count = calls.length
  await tick()
  assert.equal(calls.length, count)
  panel.showTab('overview')
  await settle()
  assert.equal(find('#rate').textContent, '13')
  panel.show(null)
  assert.equal(find('.fm-speed'), null)
  const end = calls.length
  await tick()
  assert.equal(calls.length, end)
  assert.equal(calls.at(-1)[0], 'speed.overview')
})

test('collection off offers the full panel only, no silent opt-in or invented readings', async t => {
  const { panel, find, calls, speed, tick } = await device(t, 'off')
  panel.show('mbp')
  await settle()
  assert.match(find('.fm-speed').textContent, /本机采集已关闭/)
  assert.equal(find('#rate'), null)
  find('.fm-speed-open').click()
  await settle()
  assert.deepEqual(calls.map(c => c[0]), ['fleet.snapshot', 'speed.overview', 'speed.snapshot', 'speed.open'])
  speed.enabled = true
  await tick()
  assert.equal(find('#rate').textContent, '26')
  speed.enabled = false
  await tick()
  assert.equal(find('#rate'), null)
  assert.doesNotMatch(find('.fm-speed').textContent, /US\$/)
})

test('peer unavailable, fallback to local, late responses and offline never show other host statistics', async t => {
  const { panel, find, plugin, calls, speed, tick } = await device(t)
  let release
  const original = plugin.request
  plugin.request = (name, input) => input?.host === 'local'
    ? new Promise(resolve => { release = () => resolve({ ...speed, selected: 'local', rate: 999 }) })
    : original(name, input)
  panel.show('mbp')
  const first = release
  await tick()
  assert.equal(release, first)
  panel.show('studio')
  await settle()
  assert.deepEqual(calls.at(-1), ['speed.snapshot', 'studio'])
  assert.match(find('.fm-speed').textContent, /尚未收到/)
  speed.hosts.push({ id: 'studio', online: true, ageMs: 11000 })
  await tick()
  release()
  await settle()
  assert.equal(find('#rate').textContent, '26')
  assert.match(find('.fm-speed').textContent, /滞后 11 秒/)
  plugin.request = async () => ({ ...speed, selected: 'local', rate: 777 })
  await tick()
  assert.equal(find('#rate'), null)
  assert.match(find('.fm-speed').textContent, /未接收/)
  plugin.request = async () => { throw new Error('test failure') }
  await tick()
  assert.match(find('.fm-speed').textContent, /重试/)
  panel.show('air')
  assert.equal(find('.fm-speed'), null)
})

test('empty samples show dashes, measured idle shows zero, and disabling removes the graph', async t => {
  const { panel, speed, find, tick } = await device(t, 'empty')
  panel.show('mbp')
  await settle()
  assert.equal(find('#rate').textContent, '–')
  assert.equal(find('#chart-empty').hidden, false)
  assert.equal(find('#tier').textContent, '等待数据')
  speed.today.requests = 1
  await tick()
  assert.equal(find('#rate').textContent, '0')
  speed.sampled = false
  await tick()
  assert.equal(find('#rate').textContent, '–', '当日累计不代表此刻有采样')
  assert.equal(find('#activity').textContent, '–')
  speed.sampled = true
  speed.today.requests = 0
  await tick()
  assert.equal(find('#rate').textContent, '0', '有效的空闲不要求今天已有累计')
  speed.enabled = false
  await tick()
  assert.equal(find('#plot'), null)
})

test('配对入口先展示范围，二次点击才授权；重连和撤销不打开详情或扩大授权范围', async t => {
  const { plugin, find, tick } = await device(t)
  const original = plugin.request
  const actions = []
  let state = 'disabled', granted = false
  plugin.request = async (name, input) => {
    if (name === 'speed.overview') return { machines: [{ id: 'studio', state,
      access: { key: 'device-key', granted, state: granted ? 'connected' : 'off' } }] }
    if (name === 'speed.enable') {
      state = 'unavailable'
      return { enabled: true }
    }
    if (name !== 'speed.remote') return original(name, input)
    actions.push(input)
    granted = input.action !== 'revoke'
    return { ok: true }
  }
  await settle(); await tick()
  const click = op => find(`[data-op="${op}"]`).click()
  click('toggle')
  const scope = find('.fm-access').textContent
  assert.match(scope, /采样时间.*趋势.*分来源用量.*费用估算.*日汇总/)
  assert.match(scope, /近 5 分钟内结束的最多 32 条.*来源、起止时间、输出量和去重指纹/)
  assert.match(scope, /分批回传历史各响应的日期、来源、指纹、用量、次数、计量时长和费用估算/)
  assert.match(scope, /不含对话、密钥或原始日志.*撤销后保留本机已存历史/)
  assert.equal(find('[data-op="grant"]'), null)
  click('enable')
  await settle(); await tick()
  assert.deepEqual(actions, [])
  for (const op of ['grant', 'reconnect', 'revoke']) {
    if (op !== 'grant') click('toggle')
    click(op)
    await settle(); await tick()
    assert.deepEqual(actions.at(-1), { id: 'studio', key: 'device-key', action: op })
    assert.equal(find('.fm-speed'), null)
  }
  assert.equal(find('.fm-access').textContent, '采集 Agent 用量')
})

test('撤销未保存时持续说明重启风险，折叠后仍可重试，不展示授权和重连', async t => {
  const { plugin, find, tick } = await device(t)
  const original = plugin.request
  let state = 'connected', attempts = 0
  plugin.request = async (name, input) => {
    if (name === 'speed.overview') return { machines: [{ id: 'studio', state: 'unavailable',
      access: { key: 'device-key', state, granted: state !== 'off' } }] }
    if (name !== 'speed.remote') return original(name, input)
    assert.deepEqual(input, { id: 'studio', key: 'device-key', action: 'revoke' })
    state = ++attempts === 1 ? 'revokePending' : 'off'
    return { ok: state === 'off' }
  }
  await settle(); await tick()
  const click = op => find('[data-op="' + op + '"]').click()
  click('toggle'); click('revoke'); await settle(); await tick()
  assert.match(find('.fm-access').textContent, /撤销未保存.*重启后可能恢复采集/)
  assert.equal(find('[data-op="grant"]'), null)
  assert.equal(find('[data-op="reconnect"]'), null)
  click('toggle')
  assert.equal(find('[data-op="revoke"]').textContent, '重试撤销')
  click('revoke'); await settle(); await tick()
  assert.equal(attempts, 2)
  assert.equal(find('.fm-access').textContent, '采集 Agent 用量')
})
