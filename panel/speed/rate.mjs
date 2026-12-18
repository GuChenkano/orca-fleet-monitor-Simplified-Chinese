// 面板和后台状态栏共用数字精度与单位；不依赖 DOM 或面板状态。
const scaled = new Intl.NumberFormat('en-US', { minimumSignificantDigits: 3, maximumSignificantDigits: 3, useGrouping: false })

function scale(value) {
  return value >= 999_500_000 ? 3 : value >= 999_500 ? 2 : value >= 999.5 ? 1 : 0
}

export function compact(value) {
  const i = scale(value)
  return i ? scaled.format(value / 1000 ** i) + ['', 'k', 'M', 'B'][i] : String(Math.round(value))
}

export function rateText(rate, unit = true) {
  if (rate == null) return '–'
  const number = rate > 0 && rate < 9.95 ? rate.toFixed(1) : compact(rate)
  return unit ? `${number} tok/s` : number
}

export function traffic(value) {
  if (value == null) return '–'
  const i = scale(value)
  const number = i ? scaled.format(value / 1000 ** i) : Math.round(value)
  return `${number} ${['B', 'KB', 'MB', 'GB'][i]}/s`
}
