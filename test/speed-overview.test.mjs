import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createCharts, MOVE_MS } from '../panel/chart-view.mjs'
import { placeFrame } from '../panel/charts.mjs'
import { SpeedTrends } from '../src/speed/trends.ts'
import { ISLAND, morphChildren } from '../panel/dom.mjs'
import { setLanguage } from '../panel/i18n.mjs'
import { speedMetricRow } from '../panel/speed/overview.mjs'
import { installFakeDom } from './fake-dom.ts'

const NOW = 1_800_000_000_000
const HISTORY = { t: [NOW - 120_000, NOW - 60_000, NOW], rate: [150, 250, 0], requests: [1, 4, 0] }
const METRIC = { state: 'ready', rate: 0, requests: 0, estimated: false, history: HISTORY }

test('真实压缩数据连续刷新：峰值与末点有稳定身份，1→0 过渡不闪回旧尖峰', t => {
  const dom = installFakeDom()
  t.after(dom.restore)
  const trends = new SpeedTrends()
  let time = 0, frame
  const charts = createCharts({ frame: fn => { frame = fn }, clock: () => time, motion: () => true })
  const draw = (second, requests) => {
    const at = NOW + second * 1000
    trends.add('local', at, 0, requests)
    morphChildren(dom.root, [speedMetricRow({ online: true }, {
      ...METRIC, requests, history: trends.read('local', at)
    }, at)])
    charts.sync(dom.root)
    return dom.root.querySelector('[data-speed-chart="requests"]')
  }
  for (let i = 0; i < 57; i++) trends.add('local', NOW + 1000 * i, 0, i >= 15 ? 1 : 0)
  const chart = draw(57, 1)
  const before = chart[ISLAND].frame.points.map(p => p.key)
  const line = chart.querySelector('.fm-line')
  for (const second of [58, 59]) {
    assert.equal(draw(second, 0), chart)
    const points = chart[ISLAND].frame.points
    assert.deepEqual(points.map(p => p.key), before)
    assert.deepEqual(points.map(p => p.t), [NOW + 15_000, NOW + second * 1000])
    const base = time
    for (const ms of [1, 300, 330, MOVE_MS - 1, MOVE_MS]) {
      time = base + ms
      frame()
      assert.doesNotMatch(line.getAttribute('d'), /C/, '过渡中不能额外插入第三个旧末点')
    }
    assert.match(line.getAttribute('d'), / 2 L100 26$/)
  }
})

test('600 毫秒内的短峰从末点升为峰值，过渡全程和跨分钟后的实际 SVG 都保留峰高', t => {
  const dom = installFakeDom()
  t.after(dom.restore)
  const trends = new SpeedTrends()
  let time = 0, frame
  const charts = createCharts({ frame: fn => { frame = fn }, clock: () => time, motion: () => true })
  const draw = (ms, requests) => {
    const at = NOW + ms
    trends.add('local', at, requests * 20, requests)
    morphChildren(dom.root, [speedMetricRow({ online: true }, {
      ...METRIC, rate: requests * 20, requests, history: trends.read('local', at)
    }, at)])
    charts.sync(dom.root)
  }
  for (let i = 0; i < 58; i++) trends.add('local', NOW + 1000 * i, 0, 0)
  draw(58500, 1)
  for (const ms of [59100, 60100, 61100]) {
    draw(ms, 0)
    const base = time
    for (const step of [1, 50, 124, 300, MOVE_MS - 1, MOVE_MS]) {
      time = base + step
      frame()
      for (const chart of dom.root.querySelectorAll('[data-speed-chart]')) {
        const path = chart.querySelector('.fm-line').getAttribute('d')
        assert.match(path, /^M[\d.]+ 2 /, `峰高不可在 ${ms} / ${step} 毫秒处降低`)
        assert.doesNotMatch(path, /NaN|Infinity/)
        if (step === MOVE_MS) {
          assert.match(path, / 26$/)
          const points = chart[ISLAND].frame
          assert.deepEqual(placeFrame(points, 100, 28, 2).flat().map(p => p.v), points.points.map(p => p.v))
        }
      }
    }
  }
})

test('两次刷新间经历故障并恢复两帧，旧曲线不参与恢复后的动画', t => {
  const dom = installFakeDom()
  t.after(dom.restore)
  const trends = new SpeedTrends()
  const charts = createCharts({ frame: () => {}, clock: () => 0, motion: () => true })
  const draw = (at, rate) => {
    trends.add('local', at - 1000, rate, 0)
    trends.add('local', at, rate, 0)
    morphChildren(dom.root, [speedMetricRow({ online: true }, { ...METRIC, rate, history: trends.read('local', at) }, at)])
    charts.sync(dom.root)
    return dom.root.querySelector('[data-speed-chart="rate"] .fm-line').getAttribute('d')
  }
  const old = draw(NOW + 1000, 100)
  trends.clear('local')
  const recovered = draw(NOW + 4000, 0)
  assert.notEqual(old, recovered)
  assert.match(recovered, / 26 L100 26$/)
})

test('两张小图复用 CPU 样式和 30 分钟窗口，按独立量纲缩放并显示真实零点', t => {
  const dom = installFakeDom()
  t.after(dom.restore)
  setLanguage('zh-CN')
  dom.root.append(speedMetricRow({ online: true }, METRIC, NOW))
  createCharts().sync(dom.root)
  const rate = dom.root.querySelector('[data-speed-chart="rate"]')
  const requests = dom.root.querySelector('[data-speed-chart="requests"]')
  assert.equal(rate.getAttribute('data-scale'), '300')
  assert.equal(requests.getAttribute('data-scale'), '4')
  assert.equal(rate[ISLAND].frame.end - rate[ISLAND].frame.start, 30 * 60_000)
  assert.deepEqual(requests[ISLAND].frame.points.map(p => p.v), [25, 100, 0])
  assert.equal(rate.querySelector('.fm-end').hasAttribute('hidden'), false)
  assert.notEqual(rate.querySelector('.fm-line').getAttribute('d'), 'M0 0')
  assert.match(rate.getAttribute('title'), /300/)
})

test('连续更新产生新走势，缺测和陈旧立即清空线与末端点，恢复只从新采样开始', t => {
  const dom = installFakeDom()
  t.after(dom.restore)
  const charts = createCharts()
  const draw = (metric, now = NOW, online = true) => {
    morphChildren(dom.root, [speedMetricRow({ online }, metric, now)])
    charts.sync(dom.root)
    return dom.root.querySelector('[data-speed-chart="rate"]')
  }
  const initial = draw(METRIC).querySelector('.fm-line').getAttribute('d')
  const next = { ...METRIC, rate: 120, requests: 2,
    history: { t: [...HISTORY.t, NOW + 1000], rate: [...HISTORY.rate, 120], requests: [...HISTORY.requests, 2] } }
  assert.notEqual(draw(next, NOW + 1000).querySelector('.fm-line').getAttribute('d'), initial)
  for (const state of ['unavailable', 'stale', 'offline', 'disabled', 'loading']) {
    const node = draw({ ...next, state }, NOW + 2000)
    assert.equal(node.querySelector('.fm-line').getAttribute('d'), 'M0 0')
    assert.equal(node.querySelector('.fm-end').hasAttribute('hidden'), true)
  }
  const offline = draw(next, NOW + 2000, false)
  assert.equal(offline[ISLAND].frame.count, 0)
  const fresh = { ...METRIC, rate: 10, history: { t: [NOW + 3000], rate: [10], requests: [0] } }
  assert.equal(draw(fresh, NOW + 3000)[ISLAND].frame.count, 1)
  assert.equal(dom.root.querySelector('.fm-end').hasAttribute('hidden'), true)
})
