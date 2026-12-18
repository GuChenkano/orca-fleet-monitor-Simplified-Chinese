import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createOrderStore } from '../panel/reorder.mjs'
import { createSectionDrag, decorateSections } from '../panel/section-order.mjs'
import { h } from '../panel/dom.mjs'
import { installFakeDom } from './fake-dom.ts'
import { mountFleetView } from '../panel/view.mjs'
import { sampleSnapshot } from '../tools/preview/sample-fleet.mjs'

test('详情手柄拖动整张卡片，取消恢复、键盘调整、独立持久化，正文和图表不启动拖动', () => {
  const dom = installFakeDom()
  const storage = new Map()
  const store = createOrderStore({ getItem: key => storage.get(key) ?? null, setItem: (key, value) => { storage.set(key, value) } }, 'fleet-monitor.sections')
  const grid = h('div', { class: 'fm-sections' })
  const nodes = ['cpu', 'memory', 'speed'].map(id => h('section', { class: 'fm-section', 'data-key': id }, h('h2', {}, id)))
  decorateSections(nodes)
  grid.append(...nodes)
  dom.root.append(grid)
  const cards = () => dom.root.querySelectorAll('[data-section-id]')
  const ids = () => cards().map(el => el.getAttribute('data-section-id'))
  for (const node of nodes) Object.defineProperty(node, 'getBoundingClientRect', { value: () => {
    const top = cards().indexOf(node) * 110
    return { top, bottom: top + 100, left: 0, width: 300, height: 100 }
  } })
  dom.document.layout = el => {
    const index = cards().indexOf(el)
    return index < 0 ? null : { top: index * 110, left: 0, width: 300, height: 100 }
  }
  const drag = createSectionDrag({ root: dom.root, changed: order => store.save(order), refresh() {
    const order = drag.order() ?? store.load() ?? ['cpu', 'memory', 'speed']
    for (const id of order) grid.append(nodes.find(node => node.getAttribute('data-key') === id))
  } })
  const pointer = (target, type, y) => target.dispatchEvent({ type, target,
    clientY: y, clientX: 20, pointerId: 7, pointerType: 'mouse', button: 0, buttons: 1, isPrimary: true, preventDefault() {} })
  try {
    const handle = dom.root.querySelector('[data-section-handle="speed"]')
    pointer(nodes[2].querySelector('h2'), 'pointerdown', 230)
    pointer(dom.root, 'pointermove', 10)
    assert.deepEqual(ids(), ['cpu', 'memory', 'speed'])
    pointer(handle, 'pointerdown', 230)
    pointer(dom.root, 'pointermove', 10)
    assert.deepEqual(ids(), ['speed', 'cpu', 'memory'])
    assert.equal(storage.size, 0, '拖动预览不写入存储')
    pointer(dom.root, 'pointerup', 10)
    assert.deepEqual(store.load(), ['speed', 'cpu', 'memory'])
    assert.equal(storage.get('fleet-monitor.order'), undefined)
    const newStore = createOrderStore({ getItem: key => storage.get(key) ?? null, setItem() {} }, 'fleet-monitor.sections')
    assert.deepEqual(newStore.load(), ids(), '重开读取持久化顺序')
    handle.dispatchEvent({ type: 'keydown', target: handle, altKey: true, key: 'ArrowDown', preventDefault() {} })
    assert.deepEqual(ids(), ['cpu', 'speed', 'memory'])
    pointer(handle, 'pointerdown', 120)
    pointer(dom.root, 'pointermove', 10)
    assert.deepEqual(ids(), ['speed', 'cpu', 'memory'])
    pointer(dom.root, 'pointercancel', 10)
    assert.deepEqual(ids(), ['cpu', 'speed', 'memory'])
  } finally { drag.dispose(); dom.restore() }
})

test('未存过布局时在缺少工作区的设备上首次调整，换机后工作区保持默认第四位', () => {
  const dom = installFakeDom()
  const now = Date.now()
  const view = { ...sampleSnapshot('live', now), ready: true }
  const binding = { current: () => view, subscribe(fn) { fn(view); return () => {} }, watchSpeed: () => () => {} }
  const storage = new Map()
  window.localStorage = { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) }
  const panel = mountFleetView(dom.root, { binding, now: () => now, setInterval: () => 0, clearInterval() {} })
  try {
    panel.show('ci')
    const handle = dom.root.querySelector('[data-section-handle="memory"]')
    handle.dispatchEvent({ type: 'keydown', target: handle, altKey: true, key: 'ArrowUp', preventDefault() {} })
    panel.show('studio')
    const expected = ['memory', 'cpu', 'speed', 'workspaces', 'facts:System']
    assert.deepEqual(dom.root.querySelectorAll('[data-section-id]').map(n => n.dataset.sectionId), expected)
    assert.deepEqual(JSON.parse(storage.get('fleet-monitor.sections')), expected)
  } finally { panel.dispose(); dom.restore() }
})

test('告警不随卡片排序，切机及取消不存储，缺席的卡片重开时仍在原槽位', () => {
  const dom = installFakeDom()
  const now = Date.now()
  const snapshot = sampleSnapshot('live', now)
  snapshot.cli = { ...snapshot.cli, version: '1.6.1', pluginKey: 'local.fleet-monitor' }
  const studio = snapshot.machines.find(m => m.id === 'studio')
  studio.lost = { how: 'stale', since: now - 10000, lastReadingAt: now - 25000, level: 'critical', summary: '模拟旧读数' }
  studio.beacon = { ...studio.beacon, version: '1.5.3' }
  const initial = ['cpu', 'workspaces', 'memory', 'speed', 'facts:System']
  const storage = new Map([['fleet-monitor.sections', JSON.stringify([...initial, 'lost', 'version-warn'])]])
  let writes = 0
  window.localStorage = { getItem: key => storage.get(key) ?? null, setItem: (key, value) => { writes++; storage.set(key, value) } }
  const view = { ...snapshot, ready: true }
  const binding = { current: () => view, subscribe(fn) { fn(view); return () => {} }, watchSpeed: () => () => {} }
  const mount = () => mountFleetView(dom.root, { binding, now: () => now, setInterval: () => 0, clearInterval() {} })
  let panel = mount()
  const sections = () => dom.root.querySelector('.fm-sections').childNodes.map(n => n.dataset.key)
  const cards = () => dom.root.querySelectorAll('[data-section-id]')
  const ids = () => cards().map(n => n.dataset.sectionId)
  const pointer = (target, type, y) => target.dispatchEvent({ type, target, clientY: y, pointerId: 1, button: 0, buttons: 1, preventDefault() {} })
  const preview = () => {
    for (const node of cards()) node.getBoundingClientRect = () => {
      const top = cards().indexOf(node) * 110
      return { top, bottom: top + 100 }
    }
    pointer(dom.root.querySelector('[data-section-handle="speed"]'), 'pointerdown', 230)
    pointer(dom.root, 'pointermove', 10)
    assert.deepEqual(ids(), ['speed', 'cpu', 'memory', 'facts:System'])
  }
  try {
    panel.show('studio')
    assert.deepEqual(sections().slice(0, 2), ['lost', 'version-warn'])
    assert.deepEqual(ids(), initial)
    panel.show('ci')
    preview()
    panel.show('studio')
    pointer(dom.root, 'pointerup', 10)
    assert.deepEqual(ids(), initial)
    panel.show('ci')
    preview()
    pointer(dom.root, 'pointercancel', 10)
    assert.deepEqual(ids(), ['cpu', 'memory', 'speed', 'facts:System'])
    preview()
    pointer(dom.root, 'pointerup', -10)
    assert.deepEqual(ids(), ['cpu', 'memory', 'speed', 'facts:System'], '窗口外释放视作取消')
    preview()
    pointer(dom.root, 'lostpointercapture', 10)
    assert.deepEqual(ids(), ['cpu', 'memory', 'speed', 'facts:System'])
    preview()
    assert.equal(writes, 0)
    pointer(dom.root, 'pointerup', 10)
    assert.equal(writes, 1)
    const expected = ['speed', 'workspaces', 'cpu', 'memory', 'facts:System']
    assert.deepEqual(JSON.parse(storage.get('fleet-monitor.sections')), expected)
    panel.dispose()
    panel = mount()
    panel.show('studio')
    assert.deepEqual(sections().slice(0, 2), ['lost', 'version-warn'])
    assert.deepEqual(ids(), expected)
  } finally { panel.dispose(); dom.restore() }
})
