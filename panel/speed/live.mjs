import { t } from '../i18n.mjs'
import { h, s } from '../dom.mjs'
import { setupGauge, setupPlot } from './charts.mjs'
import { rateText } from './metrics.mjs'

export function createLiveReadout() {
  const gauge = h('div', { id: 'gauge', 'aria-hidden': 'true' },
    s('svg', { viewBox: '0 0 112 112' },
      s('g', { id: 'segments' }),
      s('svg', { id: 'scene', x: 16, y: 16, width: 80, height: 80, viewBox: '0 0 100 100' },
        s('defs', {},
          s('radialGradient', { id: 'edge' },
            s('stop', { offset: .86, 'stop-color': 'white' }),
            s('stop', { offset: 1, 'stop-color': 'white', 'stop-opacity': 0 })),
          s('mask', { id: 'lens', maskUnits: 'userSpaceOnUse', x: 0, y: 0, width: 100, height: 100 },
            s('circle', { cx: 50, cy: 50, r: 49, fill: 'url(#edge)' }))),
        s('g', { mask: 'url(#lens)' },
          s('path', { id: 'road', d: 'M3 0H97M10 9H90M6 17H92', fill: 'none', stroke: 'currentColor' }),
          s('g', { id: 'vehicle', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', fill: 'none' })))),
    h('div', { id: 'dots' }))
  const rate = h('strong', { id: 'rate' })
  const tier = h('div', { id: 'tier' })
  const activity = h('div', { id: 'activity' })
  const hero = h('section', { class: 'hero', 'aria-label': t('speed.currentRate') }, gauge,
    h('div', { class: 'speed' }, h('div', { class: 'reading' }, rate, ' tok/s'), tier, activity))
  const estimate = h('span', { id: 'estimate', hidden: true }, t('speed.estimating'))
  const options = [1, 2, 5].map(value => h('button', { type: 'button', value }, t('speed.minutes', { v0: value })))
  const minutes = h('div', { id: 'minutes', role: 'group', 'aria-label': t('speed.range') }, options)
  const plot = h('div', { id: 'plot', tabindex: 0, role: 'slider', 'aria-label': t('speed.plotLabel'), 'aria-valuemin': 0 },
    s('svg', { viewBox: '0 0 328 96', preserveAspectRatio: 'none', 'aria-hidden': 'true' },
      s('defs', {},
        s('linearGradient', { id: 'scale', gradientUnits: 'userSpaceOnUse', x1: 0, y1: 96, x2: 0, y2: 16 }),
        s('linearGradient', { id: 'fade', x2: 0, y2: 1 },
          s('stop', { 'stop-color': 'white', 'stop-opacity': .4 }),
          s('stop', { offset: 1, 'stop-color': 'white', 'stop-opacity': .1 })),
        s('mask', { id: 'area' }, s('rect', { width: 328, height: 96, fill: 'url(#fade)' }))),
      s('path', { class: 'gridline', d: 'M0 96H328M0 56H328' }),
      s('g', { fill: 'url(#scale)', mask: 'url(#area)' },
        s('path', { id: 'measured-fill' }), s('path', { id: 'estimate-fill', opacity: .45 })),
      s('g', { fill: 'none', stroke: 'url(#scale)', 'stroke-width': 1.5, 'stroke-linecap': 'round' },
        s('path', { id: 'measured-line' }), s('path', { id: 'estimate-line', 'stroke-dasharray': '3 3' }))),
    h('span', { id: 'ceiling' }), h('span', { id: 'peak-line', hidden: true }),
    h('span', { id: 'chart-empty', hidden: true }, t('speed.waitingGeneration')),
    h('div', { id: 'cursor', hidden: true }, h('i')), h('span', { id: 'tooltip', hidden: true }))

  const drawGauge = setupGauge(hero)
  const drawPlot = setupPlot(plot)
  let frame, defaultRange
  let range
  function showRange(value) {
    range = value
    for (const button of options) button.setAttribute('aria-pressed', String(Number(button.getAttribute('value')) === range))
    drawPlot(frame, range)
  }
  for (const button of options) button.addEventListener('click', () => showRange(Number(button.getAttribute('value'))))

  function update(view) {
    hero.setAttribute('aria-label', t('speed.currentRate'))
    estimate.textContent = t('speed.estimating')
    minutes.setAttribute('aria-label', t('speed.range'))
    plot.setAttribute('aria-label', t('speed.plotLabel'))
    plot.querySelector('#chart-empty').textContent = t('speed.waitingGeneration')
    for (const button of options) button.textContent = t('speed.minutes', { v0: button.getAttribute('value') })
    const { today, generating, tools, estimatedShare, settings } = view
    if (defaultRange !== settings.minutes) defaultRange = range = settings.minutes
    frame = view
    const sampled = view.sampled ?? (today.requests > 0 || today.peak > 0 || view.rate > 0 || view.series.some(v => v > 0))
    rate.textContent = sampled ? rateText(view.rate, false) : '–'
    activity.textContent = sampled ? t('speed.activity', { v0: generating, v1: tools }) : '–'
    drawGauge(view)
    if (!sampled) tier.textContent = view.loading ? t('speed.state.loading') : t('speed.waiting')
    estimate.hidden = estimatedShare <= 0
    estimate.title = t('speed.estimateHint', { v0: Math.round(estimatedShare * 100) })
    showRange(range)
  }
  return { hero, minutes, plot, estimate, update }
}
