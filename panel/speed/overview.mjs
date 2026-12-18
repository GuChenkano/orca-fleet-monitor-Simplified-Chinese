import { h } from '../dom.mjs'
import { t } from '../i18n.mjs'
import { chartSlot } from '../chart-view.mjs'
import { HISTORY_SLOTS, SLOT_MS } from '../fleet-binding.mjs'

/** 用各自量纲的上限归一化到公用小图坐标，保留原始请求整数和真实采样时间。 */
export function speedSpark(history, key, current, now, ready) {
  const times = !ready ? [] : (key === 'requests' ? history?.requestsT : null) ?? history?.t ?? []
  const values = ready ? history?.[key] ?? [] : []
  const maximum = Math.max(1, current ?? 0, ...values)
  const unit = 10 ** Math.floor(Math.log10(maximum))
  const ceiling = Math.ceil(maximum / unit) * unit
  const offset = history?.offset ?? 0
  const points = times.map((t, index) => {
    // 按采样端的分钟和桶内角色配对动画；横坐标仍用校正到本机的时间。
    const sampleAt = t + offset
    const minute = Math.floor(sampleAt / SLOT_MS)
    const last = Math.floor((times[index + 1] + offset) / SLOT_MS) !== minute
    const v = values[index] / ceiling * 100
    return { key: minute * 2 + Number(last), minute, sampleAt, t, v, lo: v, hi: v }
  })
  const label = key === 'rate' ? 'tok/s' : t('speed.activeRequests')
  return chartSlot({ kind: 'spark', rule: [], label: null,
    current: ready && current !== null ? current / ceiling * 100 : null,
    frame: { start: now - HISTORY_SLOTS * SLOT_MS, end: now, count: points.length, points, preserveSamples: true } },
  { class: 'fm-spark-box', 'data-key': `spark:speed:${key}:${points.length >= 2 ? history.since ?? 'ready' : 'empty'}`,
    'data-speed-chart': key, 'data-scale': ceiling, title: t('speed.trendHint', { label, max: ceiling }) })
}

/** 同一卡片的等宽实时指标，缺测与零值使用不同展示。 */
export function speedMetricRow(machine, metric, now) {
  const state = !machine.online ? 'offline' : metric?.state ?? 'loading'
  const ready = state === 'ready'
  const value = ready ? `${metric.estimated ? '≈' : ''}${metric.rate.toLocaleString(undefined, { maximumFractionDigits: 1 })}` : '–'
  const status = t(`speed.state.${state}`)
  return h('span', { class: 'fm-speed-metrics', 'data-speed-state': state, title: status },
    h('span', { class: 'fm-speed-metric', 'data-tone': 'ok', title: t('speed.rateHint') },
      h('span', { class: 'fm-metric-label' }, 'tok/s'), h('span', { class: 'fm-speed-value' }, value),
      speedSpark(metric?.history, 'rate', metric?.rate ?? null, now, ready)),
    h('span', { class: 'fm-speed-metric', 'data-tone': 'ok', title: t('speed.requestsHint') },
      h('span', { class: 'fm-metric-label' }, t('speed.activeRequests')),
      h('span', { class: 'fm-speed-value' }, ready ? String(metric.requests) : status),
      speedSpark(metric?.history, 'requests', metric?.requests ?? null, now, ready)))
}
