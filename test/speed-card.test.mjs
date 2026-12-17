import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createFleetBinding } from '../panel/fleet-binding.mjs'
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

test('speed is a device overview card, keeps the time range through redraws, releases the watch off-screen', async t => {
  const { dom, binding, panel, find, speed, calls, tick } = await device(t)
  assert.equal(find('.fm-speed'), null)
  assert.deepEqual(calls.map(c => c[0]), ['fleet.snapshot'])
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
})

test('collection off offers the full panel only, no silent opt-in or invented readings', async t => {
  const { panel, find, calls, speed, tick } = await device(t, 'off')
  panel.show('mbp')
  await settle()
  assert.match(find('.fm-speed').textContent, /本机采集已关闭/)
  assert.equal(find('#rate'), null)
  find('.fm-speed-open').click()
  await settle()
  assert.deepEqual(calls.map(c => c[0]), ['fleet.snapshot', 'speed.snapshot', 'speed.open'])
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
  speed.enabled = false
  await tick()
  assert.equal(find('#plot'), null)
})
