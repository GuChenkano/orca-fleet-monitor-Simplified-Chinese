// Text for numbers, sizes and times, as the design writes them. Numbers stay as they are in every
// language; the words around times come from i18n.mjs.
import { t } from './i18n.mjs'

const GIB = 2 ** 30
const MIB = 2 ** 20
const finite = (value) => typeof value === 'number' && Number.isFinite(value)

/** 18 (no % sign; the view sets it smaller). A dash when unknown. */
export function pct(value) {
  return finite(value) ? String(Math.round(value)) : '–'
}

/** One decimal, without a trailing .0: 34.6, 64. Gigabytes as the OS reports them (2^30). */
export function gb(bytes) {
  return finite(bytes) ? (bytes / GIB).toFixed(1).replace(/\.0$/, '') : '–'
}

/** "6.4 GB", or "512 MB" below a gigabyte. */
export function size(bytes) {
  if (!finite(bytes)) return '–'
  return bytes >= GIB ? `${gb(bytes)} GB` : `${Math.max(0, Math.round(bytes / MIB))} MB`
}

/** A temperature given in °C: "62 °C", or in Fahrenheit "144 °F". A dash when unknown. */
export function temperature(celsius, fahrenheit = false) {
  if (!finite(celsius)) return '–'
  return fahrenheit ? `${Math.round((celsius * 9) / 5 + 32)} °F` : `${Math.round(celsius)} °C`
}

/** "38%", "<1%" for a little above nothing. */
export function share(value) {
  if (!finite(value)) return '–'
  if (value > 0 && value < 0.5) return '<1%'
  return `${Math.round(value)}%`
}

/** "2.31 · 2.64 · 2.90", or the one value known. */
export function loads(load) {
  if (!load) return '–'
  const parts = [load.one, load.five, load.fifteen].filter(finite)
  return parts.map((v) => v.toFixed(2)).join(' · ')
}

/** "23d 7h", "5h 12m", "12m". */
export function duration(seconds) {
  if (!finite(seconds) || seconds < 0) return '–'
  const minutes = Math.floor(seconds / 60)
  const hours = Math.floor(minutes / 60)
  const days = Math.floor(hours / 24)
  if (days > 0) return t('fmt.durationDays', { d: days, h: hours % 24 })
  if (hours > 0) return t('fmt.durationHours', { h: hours, m: minutes % 60 })
  return t('fmt.durationMinutes', { m: Math.max(0, minutes) })
}

/** "just now", "2s ago", "4m ago", "2h 14m ago", "3d 5h ago". */
/** "just now", "12s ago", "5m ago", "3h ago", "2d ago": never longer than eight characters, for a
 *  place that must keep one width as it ticks (a card's head). */
export function agoShort(at, now = Date.now()) {
  if (!finite(at)) return ''
  const seconds = Math.max(0, Math.floor((now - at) / 1000))
  if (seconds < 1) return t('fmt.justNow')
  if (seconds < 60) return t('fmt.agoS', { n: seconds })
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return t('fmt.agoM', { n: minutes })
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return t('fmt.agoH', { n: hours })
  return t('fmt.agoD', { n: Math.min(999, Math.floor(hours / 24)) })
}

/** A "since" template filled in: `{ago}` as ago() writes it, `{ago:short}` as agoShort() does. */
export function fillAgo(template, at, now = Date.now()) {
  return template.replace('{ago:short}', agoShort(at, now)).replace('{ago}', ago(at, now))
}

export function ago(at, now = Date.now()) {
  if (!finite(at)) return ''
  const seconds = Math.max(0, Math.floor((now - at) / 1000))
  if (seconds < 1) return t('fmt.justNow')
  if (seconds < 60) return t('fmt.agoS', { n: seconds })
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return t('fmt.agoM', { n: minutes })
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return t('fmt.agoHM', { h: hours, m: minutes % 60 })
  return t('fmt.agoDH', { d: Math.floor(hours / 24), h: hours % 24 })
}
