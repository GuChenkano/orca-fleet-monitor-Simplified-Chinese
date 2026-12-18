import { t } from '../i18n.mjs'
import { h, s, morphChildren } from '../dom.mjs'
import { compact, heatColor, nextTitle, palette, rateText, sourceInfo, time, titles, traffic } from './metrics.mjs'
import { vehicles } from './vehicles.mjs'

// Embedded LED gauge, adapted from Agent Speed DESIGN §§1, 2 and 4c
// (MIT, Copyright (c) 2026 zoefix). Each LED samples its own point on the scale.
const groundY = {
  walk: 79, bicycle: 72.2, ebike: 73.14, motorcycle: 66.8, car: 61.61,
  sportsCar: 60.11, bulletTrain: 65.18, raceCar: 63.73, maglev: 67.6
}

export function setupGauge(root) {
  const ring = root.querySelector('#segments')
  const leds = Array.from({ length: 36 }, (_, i) => {
    const led = s('rect', { width: 4.25, height: 5, fill: heatColor(i / 35) })
    ring.append(s('g', { transform: `rotate(${-131.25 + i * 7.5} 56 56) translate(53.875 7.6)` },
      s('rect', { width: 4.25, height: 5, class: 'unlit' }), led))
    return led
  })
  for (const threshold of [.15, .375, .75, 1]) {
    ring.append(s('circle', { cx: 56, cy: 5, r: 1, class: 'tick',
      transform: `rotate(${270 * threshold ** .6 - 135} 56 56)` }))
  }

  let title
  let host
  const vehicle = root.querySelector('#vehicle')
  return view => {
    const { rate, settings, now, agents, generating, selected } = view
    const heat = Math.min(1, (rate / settings.redline) ** .6)
    const lit = heat * 36
    leds.forEach((led, i) => {
      led.style.opacity = Math.min(1, Math.max(0, lit - i))
      led.classList.toggle('leading', i === Math.ceil(lit) - 1)
    })
    root.style.setProperty('--heat', heatColor(heat))
    root.style.setProperty('--intensity', heat)
    root.style.setProperty('--pace', `${1.4 - heat * 1.15}s`)
    title = nextTitle(host === selected ? title : null, rate, settings.redline, now)
    host = selected
    const [key, titleKey] = titles[title.index]
    root.querySelector('#tier').textContent = t(titleKey)
    root.querySelector('#gauge').classList.toggle('parked', !title.index)
    if (key !== vehicle.dataset.key && (title.index || !vehicle.dataset.key)) {
      vehicle.dataset.key = key
      vehicle.replaceChildren(...vehicles[key].map(([shape, width, opacity, role]) => {
        const paint = { 'stroke-width': width, opacity, class: role }
        return typeof shape === 'string' ? s('path', { d: shape, ...paint }) :
          s('circle', { cx: shape[0], cy: shape[1], r: shape[2], ...paint })
      }))
      const road = root.querySelector('#road')
      road.style.display = groundY[key] ? '' : 'none'
      if (groundY[key]) road.setAttribute('transform', `translate(0 ${groundY[key]})`)
    }
    const active = agents.filter(agent => agent.phase === 'generating').slice(0, 6)
    const dots = active.map(({ source }) => h('i', { style: { background: sourceInfo(source).color } }))
    if (generating > 6) dots.push(h('span', {}, `+${generating - 6}`))
    morphChildren(root.querySelector('#dots'), dots)
  }
}

// Catmull–Rom tangents clamped to each pair's range keep idle stretches at zero.
// Traversing the measured side backwards closes just the estimated band.
function trace(y, start = 0, end = y.length - 1, backwards = false) {
  if (y.length < 2) return ''
  const step = 328 / (y.length - 1)
  const dir = backwards ? -1 : 1
  const x = i => +(i * step).toFixed(2)
  let line = `${backwards ? 'L' : 'M'}${x(start)} ${y[start]}`
  for (let i = start; i !== end; i += dir) {
    const j = i + dir
    const from = y[i]
    const to = y[j]
    const clamp = v => +Math.max(Math.min(from, to), Math.min(Math.max(from, to), v)).toFixed(2)
    const a = clamp(from + (to - (y[i - dir] ?? from)) / 6)
    const b = clamp(to - ((y[j + dir] ?? to) - from) / 6)
    line += from === to ? `H${x(j)}` : `C${x(i + dir / 3)} ${a} ${x(j - dir / 3)} ${b} ${x(j)} ${to}`
  }
  return line
}

export function chartData(series, estimates, minutes, peak) {
  const values = series.slice(-minutes * 60)
  const estimated = estimates.slice(-values.length)
  const max = Math.max(10, ...values)
  const range = Math.max(max * 1.05, Math.min(peak, max * 2))
  const factor = 10 ** Math.floor(Math.log10(range))
  const top = [1, 2, 5, 10].find(n => n * factor >= range) * factor
  // Leave the top 16 px of the plot for the scale and the hover label.
  const y = v => +(96 - 80 * v / top).toFixed(2)
  const points = values.map(y)
  const measured = values.map((v, i) => y(Math.max(0, v - estimated[i])))
  let dashed = ''
  let band = ''
  for (let i = 0; i < values.length; i++) {
    if (estimated[i] <= 0) continue
    const start = Math.max(0, i - 1)
    while (i + 1 < values.length && estimated[i + 1] > 0) i++
    const end = Math.min(values.length - 1, i + 1)
    const line = trace(points, start, end)
    dashed += line
    band += line + trace(measured, end, start, true) + 'Z'
  }
  return { top, values, estimated, points, line: trace(measured), dashed, band }
}

export function setupPlot(plot) {
  const cursor = plot.querySelector('#cursor')
  const tip = plot.querySelector('#tooltip')
  const peakLine = plot.querySelector('#peak-line')
  const empty = plot.querySelector('#chart-empty')
  const find = id => plot.querySelector(`#${id}`)
  // Heat relative to the visible range, so even a quiet window is legible.
  find('scale').append(...palette.map(([heat, color]) =>
    s('stop', { offset: heat ** (1 / .6), 'stop-color': color })))

  let data
  let now
  let position = null
  function read(fraction) {
    position = fraction
    if (!empty.hidden) {
      cursor.hidden = tip.hidden = true
      plot.setAttribute('aria-valuenow', 0)
      plot.setAttribute('aria-valuetext', empty.textContent)
      return
    }
    const { values, points, estimated } = data
    const last = values.length - 1
    const i = Math.round((fraction ?? 1) * last)
    const x = i / last * 100
    const value = rateText(values[i])
    const estimate = estimated[i] > 0 ? t('speed.includesEstimate', { v0: rateText(estimated[i], false) }) : ''
    const text = `${time(now - (last - i) * 1000, true)} · ${value}${estimate}`
    plot.setAttribute('aria-valuenow', i)
    plot.setAttribute('aria-valuetext', text)
    cursor.hidden = tip.hidden = fraction == null
    if (tip.hidden) return
    cursor.style.left = `${x}%`
    cursor.style.setProperty('--point', `${points[i]}px`)
    tip.textContent = text
    const half = tip.offsetWidth / 2
    tip.style.left = `clamp(${half}px, ${x}%, 100% - ${half}px)`
  }

  function point(event) {
    const box = plot.getBoundingClientRect()
    read(Math.max(0, Math.min(1, (event.clientX - box.left) / box.width)))
  }
  plot.addEventListener('pointermove', point)
  plot.addEventListener('pointerdown', point)
  plot.addEventListener('pointerleave', () => read(null))
  plot.addEventListener('focus', () => read(position ?? 1))
  plot.addEventListener('blur', () => read(null))
  plot.addEventListener('keydown', event => {
    const step = 1 / (data.values.length - 1)
    const keys = { ArrowLeft: Math.max(0, (position ?? 1) - step), ArrowRight: Math.min(1, (position ?? 1) + step),
      Home: 0, End: 1, Escape: null }
    if (Object.hasOwn(keys, event.key)) {
      event.preventDefault()
      read(keys[event.key])
    }
  })

  return (view, minutes) => {
    now = view.now
    const peak = view.today.peak
    data = chartData(view.series, view.estimated, minutes, peak)
    empty.hidden = data.values.length >= 2 && data.values.some(v => v > 0)
    plot.tabIndex = empty.hidden ? 0 : -1
    plot.setAttribute('aria-disabled', String(!empty.hidden))
    plot.setAttribute('aria-valuemax', Math.max(0, data.values.length - 1))
    find('ceiling').textContent = compact(data.top)
    find('ceiling').hidden = !empty.hidden
    find('measured-line').setAttribute('d', empty.hidden ? data.line : '')
    find('measured-fill').setAttribute('d', empty.hidden ? data.line + 'V96H0Z' : '')
    find('estimate-line').setAttribute('d', data.dashed)
    find('estimate-fill').setAttribute('d', data.band)
    peakLine.hidden = !peak
    peakLine.style.top = `${Math.max(16, 96 - 80 * peak / data.top)}px`
    peakLine.textContent = t('speed.peakValue', { v0: peak > data.top ? '↑ ' : '', v1: rateText(peak, false) })
    read(position)
  }
}

export function drawNetwork(root, net) {
  for (const [key, arrow, label] of [['rx', '↓', t('speed.download')], ['tx', '↑', t('speed.upload')]]) {
    const output = root.querySelector(`#${key}`)
    const speed = traffic(net?.[key])
    output.textContent = `${arrow} ${speed}`
    output.setAttribute('aria-label', `${label} ${speed}`)
  }
  // Net.history carries one combined series, not per-direction samples.
  const values = net?.history ?? []
  const graph = root.querySelector('svg')
  graph.style.display = values.length > 1 ? '' : 'none'
  if (values.length < 2) return
  const high = Math.max(10_000, ...values)
  const line = trace(values.map(v => +(25 - 24 * v / high).toFixed(1)))
  root.querySelector('#net-line').setAttribute('d', line)
  root.querySelector('#net-fill').setAttribute('d', line + 'V26H0Z')
}
