import { setLanguage } from '../panel/i18n.mjs'
setLanguage('zh-CN')
// Only invented readings. Run with node --test test/speed-panel.test.mjs.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chartData } from '../panel/speed/charts.mjs'
import { compact, cost, dailyTotals, nextTitle, quotaLine, rateText, titles, traffic } from '../panel/speed/metrics.mjs'
import { agentRows, historyRows, hostOptions, sourceRows } from '../panel/speed/rows.mjs'
import { vehicles } from '../panel/speed/vehicles.mjs'
import { installFakeDom } from './fake-dom.ts'

const now = Date.UTC(2026, 10, 8, 9)
test('切换面板语言后重置日星期立即更新，未知语言回退为英语', t => {
  t.after(() => setLanguage('zh-CN'))
  const resetsAt = now + 172_800_000
  for (const lang of ['en', 'zh-CN', 'es', 'unknown']) {
    const locale = setLanguage(lang)
    const quota = { resetsAt, minutes: 10080, percent: 15, observedAt: now }
    assert.equal(quotaLine(quota, now, false).next, new Intl.DateTimeFormat(locale, { weekday: 'short' }).format(resetsAt))
  }
})

const today = {
  date: '2026-11-08', source: 'codex', input: 1055, output: 101, measuredOutput: 90, measuredMs: 3000,
  requests: 7, peak: 42, peakAt: now - 2500, usd: 0.019, unpriced: 0
}

test('speed panel — all vehicle thresholds scale with redline, with hysteresis and no idle flicker', () => {
  const at = (rate, redline = 400) => nextTitle(null, rate, redline, now)
  assert.equal(titles.length, 14)
  for (const [i, [key, , threshold]] of titles.entries()) {
    assert.ok(vehicles[key].length > 0)
    assert.equal(at(i === 1 ? .5 : threshold * 2000, 2000).index, i)
  }
  assert.equal(titles[at(26).index][0], 'car')
  assert.equal(at(26, 2000).index, 1)
  assert.equal(at(.49).index, 0)
  assert.equal(at(4000).index, 13)
  const car = at(26)
  assert.deepEqual(nextTitle(car, 22, 400, now), car)
  const faster = nextTitle(car, 40, 400, now)
  assert.equal(nextTitle(faster, 40, 400, now + 799).index, car.index)
  assert.equal(nextTitle(faster, 40, 400, now + 800).index, at(40).index)
  const stopping = nextTitle(car, 0, 400, now)
  assert.equal(nextTitle(stopping, 0, 400, now + 2999).index, car.index)
  assert.equal(nextTitle(stopping, 0, 400, now + 3000).index, 0)
})

test('speed panel — summaries distinguish an absent cost or reading from a measured zero', () => {
  assert.equal(rateText(null), '–')
  assert.equal(rateText(0), '0 tok/s')
  assert.equal(rateText(4.2), '4.2 tok/s')
  assert.equal(compact(999_700), '1.00M')
  assert.equal(compact(25_420_000), '25.4M')
  assert.equal(traffic(999_500), '1.00 MB/s')
  assert.equal(traffic(0), '0 B/s')
  assert.equal(traffic(null), '–')
  assert.equal(cost({ usd: null, unpriced: 12 }), '–')
  assert.equal(cost({ usd: 0, unpriced: 0 }), 'US$0.00')
  assert.equal(cost({ usd: 0.00415, unpriced: 1 }), '≥US$0.0042')
})

test('speed panel — chart clips to 1/2/5 minutes and separates each estimated run from measured output', () => {
  const series = Array.from({ length: 300 }, (_, i) => i)
  const estimated = series.map(i => i === 199 || i === 297 || i === 299 ? 12 : 0)
  for (const minutes of [1, 2, 5]) {
    const plot = chartData(series, estimated, minutes, 420)
    assert.equal(plot.values.length, minutes * 60)
    assert.equal(plot.values.at(-1), 299)
    assert.equal(plot.estimated.at(-1), 12)
    assert.equal(plot.band.match(/Z/g).length, minutes === 1 ? 2 : 3)
    assert.equal(plot.dashed.match(/M/g).length, minutes === 1 ? 2 : 3)
    assert.ok(plot.points.every(y => y >= 0 && y <= 96))
    assert.doesNotMatch(plot.line + plot.band, /NaN|Infinity/)
  }
  const idle = chartData(Array(300).fill(0), Array(300).fill(0), 2, 0)
  assert.ok(idle.points.every(y => y === 96))
  assert.equal(idle.dashed + idle.band, '')
  assert.equal(chartData([], [], 2, 0).line, '')
})

test('speed panel — reset, stale, amount and missing windows', () => {
  const quota = { minutes: 300, percent: 103, observedAt: now - 7_300_000, resetsAt: now + 3_600_000, spentUsd: 138, capUsd: 507 }
  assert.deepEqual(quotaLine(quota, now, true), {
    label: '5h', percent: 100, used: 'US$138', cap: ' / ≈507', next: '1h', pace: 80, stale: '2 小时前'
  })
  assert.equal(quotaLine(quota, now, false).used, '')
  assert.equal(quotaLine({ ...quota, minutes: 10080 }, now, false).label, '7d')
  assert.equal(quotaLine({ ...quota, resetsAt: null }, now, false).next, '')
  assert.equal(quotaLine(quota, quota.resetsAt, true).percent, 0)
  assert.equal(quotaLine(quota, quota.resetsAt, true).cap, '')
})

test('speed panel — daily history merges dates with a weighted average and never sums peaks', () => {
  const rows = [
    { ...today, date: '2026-11-07', usd: null, unpriced: 7 }, today,
    { ...today, source: 'claudeCode', measuredOutput: 110, measuredMs: 1000, usd: null, unpriced: 2 }
  ]
  const [current, previous] = dailyTotals(rows)
  assert.equal(current.date, today.date)
  assert.equal(current.output, 202)
  assert.equal(current.measuredOutput * 1000 / current.measuredMs, 50)
  assert.equal(current.peak, 42)
  assert.equal(current.peakAt, today.peakAt)
  assert.equal(cost(current), '≥US$0.019')
  assert.equal(cost(previous), '–')
  const dom = installFakeDom()
  try {
    const [all] = historyRows(rows, undefined, true)
    assert.match(all.textContent, /50 tok\/s/)
    assert.match(all.textContent, /峰值42 tok\/s/)
    assert.match(all.textContent, /Claude Code/)
    const [one] = historyRows([today], 'codex', false)
    assert.doesNotMatch(one.textContent, /峰值|US\$/)
  } finally {
    dom.restore()
  }
})

test('speed panel — host lag, source and agent values remain text, hidden options suppress their data', () => {
  const payload = '<img src=x onerror=alert(1)>'
  const view = {
    now, selected: 'all', hosts: [{ id: 'lab', name: payload, ageMs: 30_000, online: true }],
    sources: [{ ...today, rate: 0 }], quotas: [], settings: { showCost: false, showScore: false, showQuota: false },
    agents: Array.from({ length: 7 }, (_, i) => ({
      source: 'codex', id: String(i), host: 'lab', model: payload, project: payload, effort: 'high',
      score: 1577, rate: null, phase: 'idle', provisional: false
    }))
  }
  assert.match(hostOptions(view).labels.get('lab'), /滞后 30 秒/)
  const dom = installFakeDom()
  try {
    const rows = agentRows(view, false)
    assert.equal(rows.length, 6)
    assert.equal(agentRows(view, true).length, 7)
    assert.ok(rows[0].textContent.includes(payload))
    assert.doesNotMatch(rows[0].textContent, /1,577/)
    const [source] = sourceRows(view)
    assert.match(source.textContent, /Codex/)
    assert.doesNotMatch(source.textContent, /US\$|0 tok\/s/)
    assert.deepEqual(dom.document.markupWrites, [])
  } finally {
    dom.restore()
  }
})
