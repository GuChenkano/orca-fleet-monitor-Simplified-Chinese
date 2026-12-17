// Normalized metrics shared by local history and the paired log. Only these
// fields ever cross either boundary. No Reading, action or filesystem path.
import { createHash } from 'node:crypto'
import type { Daily, Totals } from './types.ts'

export const digest = (id: string): string => createHash('sha256').update(id).digest('hex').slice(0, 24)
export const dayKey = (row: Daily): string => row.date + '/' + row.source

export function localDay(ms: number): string {
  const date = new Date(ms)
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-')
}

export function sumDays(rows: Daily[], date: string, source: string): Totals {
  const total: Totals = { date, source, input: 0, output: 0, requests: 0, measuredOutput: 0, measuredMs: 0,
    peak: 0, peakAt: null, usd: null, unpriced: 0, average: null }
  for (const row of rows) {
    total.input += row.input
    total.output += row.output
    total.requests += row.requests
    total.measuredOutput += row.measuredOutput
    total.measuredMs += row.measuredMs
    total.unpriced += row.unpriced
    if (row.usd !== null) total.usd = (total.usd ?? 0) + row.usd
    if (row.peak > total.peak) {
      total.peak = row.peak
      total.peakAt = row.peakAt
    }
  }
  if (total.measuredMs > 0) total.average = total.measuredOutput * 1000 / total.measuredMs
  return total
}

export function packDay(d: Daily): unknown[] {
  return [d.date, d.source, d.input, d.output, d.requests, d.measuredOutput, d.measuredMs, d.peak, d.peakAt, d.usd, d.unpriced]
}

// Canonical source keys from Agent Speed METRICS §1. In particular a peer
// cannot invent arbitrary source names to grow the history store.
export const sourceId = /^(?:codex|claudeCode|claudeDesktop|deepseek|opencode|gemini|omp|antigravity|workbuddy|workbuddyAi|zcode|kimi|grokBuild|pi|openclaw|hermes|droid|devin|qoder|qoderCli|codebuddyCode|openbitfun|commandCode)$/
export const fingerprint = /^[a-f0-9]{24}$/
export const alias = /^[\p{L}\p{N}_-]{0,32}$/u
export const label = /^[\p{L}\p{N} _.()+-]{0,64}$/u
export const datePattern = /^(?:20\d\d|2100)-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/

// Untrusted JSON is decoded once, in the caller's parse boundary.
export function field(value: unknown, pattern: RegExp): string {
  if (typeof value !== 'string' || !pattern.test(value)) throw new Error('无效字段')
  return value
}

export function metric(value: unknown, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !(value >= 0 && value <= max)) throw new Error('无效指标')
  return value
}

export function unpackDay(data: unknown, overall = false): Daily {
  if (!Array.isArray(data) || data.length !== 11) throw new Error('无效日汇总')
  const date = field(data[0], datePattern)
  if (new Date(date).toISOString().slice(0, 10) !== date) throw new Error('无效日期')
  return {
    date, source: field(data[1], overall ? /^all$/ : sourceId),
    input: metric(data[2]), output: metric(data[3]), requests: metric(data[4]),
    measuredOutput: metric(data[5]), measuredMs: metric(data[6]), peak: metric(data[7], 1e10),
    peakAt: data[8] === null ? null : metric(data[8], 5e12),
    usd: data[9] === null ? null : metric(data[9], 1e12), unpriced: metric(data[10])
  }
}
