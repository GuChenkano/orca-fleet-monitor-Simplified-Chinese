// Agent Speed METRICS 9.1–9.3, zoefix/agent-speed@19dc20fa, Copyright (c) 2026 zoefix (MIT).
import type { Reading } from '../types.ts'
import { prices } from './prices.ts'

type Rates = { input: number; output: number; cachedInput?: number; cacheWrite?: number; cacheWrite1h?: number }
type Base = { prices: Rates; tiers?: (Rates & { above: number })[] }
type Period = Base & { offPeak?: Base & { peakUtc: string[]; peakWeekdays: number[]; offPeakDates?: string[] } }
type Plan = Period & { periods?: (Period & { from?: string; to?: string })[] }
type Model = { id: string; aliases?: string[] } & (
  | { free: true }
  | (Plan & { free?: false; fast?: Plan; ultrafast?: Plan })
)
type Mode = 'fast' | 'ultrafast'
type Resolution = 'free' | 'unknown' | { model: Exclude<Model, { free: true }>; mode?: Mode }

export type PriceTable = {
  version: number
  normalize: {
    freeProviders: string[]; cloudSuffixes: string[]; bedrockRegions: string[]; bedrockVendors: string[]
    freeSuffixes: string[]; variantSuffixes: string[]; fastSuffixes: string[]; ultrafastSuffixes?: string[]
    rewrites: { prefix: string; to: string }[]; dateSuffixPrefixes: string[]
    modifierSuffixes: { prefix: string; suffixes: string[] }[]; dotHyphenPrefixes: string[]
  }
  unknown: { match: 'prefix' | 'exact'; value: string }[]
  models: Model[]
}

function cloudKey(key: string, rules: PriceTable['normalize']) {
  const region = rules.bedrockRegions.find((r) => key.startsWith(r + '.'))
  const rest = region ? key.slice(region.length + 1) : key
  const vendor = rules.bedrockVendors.find((v) => rest.startsWith(v + '.'))
  if (vendor) key = rest.slice(vendor.length + 1).replace(/-v\d+(?::\d+)?$/, '')
  return key.replace(/@(\d{8})$/, '-$1').replace(/@[^@/]*$/, '')
}

function exactKey(model: string) {
  return model.replace(/\[[^\]]*\]/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase()
}

// Bedrock and Vertex charges aren't subscription spend (QUOTAS 10.3).
export function isCloudModel(model: string) {
  const key = exactKey(model).split('/').at(-1)!
  return cloudKey(key, prices.normalize) !== key
}

function stripSuffixes(key: string, suffixes: string[], prefixLength = 0) {
  for (;;) {
    const found = suffixes.find((s) => key.length > s.length + prefixLength && key.endsWith(s))
    if (!found) return key
    key = key.slice(0, -found.length)
  }
}

// Look up each intermediate name before stripping anything else. For instance grok-4-fast is a model.
function* candidates(key: string, rules: PriceTable['normalize']): Generator<[string, Mode?] | 'free'> {
  yield [key]
  if (key.startsWith('custom:')) {
    key = key.slice(7).replace(/-\d+$/, '').replace(/^[ -]+|[ -]+$/g, '')
    yield [key]
  }
  if (key.includes('/')) {
    key = key.slice(key.lastIndexOf('/') + 1)
    yield [key]
  }
  key = cloudKey(key, rules)
  yield [key]
  if (rules.freeSuffixes.some((s) => key.length > s.length && key.endsWith(s))) {
    yield 'free'
    return
  }
  key = stripSuffixes(key, rules.variantSuffixes)
  yield [key]
  const rewrite = rules.rewrites.find((r) => key.startsWith(r.prefix))
  if (rewrite) {
    key = rewrite.to + key.slice(rewrite.prefix.length)
    yield [key]
  }
  let mode: Mode | undefined
  const fast = rules.fastSuffixes.find((s) => key.endsWith(s) && key.length > s.length)
  const suffix = fast ?? rules.ultrafastSuffixes?.find((s) => key.endsWith(s) && key.length > s.length)
  if (suffix) {
    mode = fast ? 'fast' : 'ultrafast'
    key = key.slice(0, -suffix.length)
    yield [key, mode]
  }
  if (rules.dateSuffixPrefixes.some((p) => key.startsWith(p))) {
    key = key.replace(/-\d{8}$/, '')
    yield [key, mode]
  }
  const modifier = rules.modifierSuffixes.find((m) => key.startsWith(m.prefix))
  if (modifier) {
    key = stripSuffixes(key, modifier.suffixes, modifier.prefix.length)
    yield [key, mode]
  }
  if (rules.dotHyphenPrefixes.some((p) => key.startsWith(p))) yield [key.replaceAll('.', '-'), mode]
}

function pico(tokens: number, rate: number) {
  return BigInt(Math.min(tokens, 100_000_000)) * BigInt(Math.round(rate * 1_000_000))
}

export function createPricing(table: PriceTable) {
  const rules = table.normalize
  const index = new Map<string, Model>()
  for (const m of table.models) {
    index.set(m.id, m)
    for (const alias of m.aliases ?? []) index.set(alias, m)
  }

  function resolve(name: string, provider?: string): Resolution {
    if (provider && rules.freeProviders.includes(provider.trim().toLowerCase()) &&
        !rules.cloudSuffixes.some((s) => name.trim().toLowerCase().endsWith(s))) return 'free'
    if (!name) return 'unknown'
    for (const candidate of candidates(exactKey(name), rules)) {
      if (candidate === 'free') return 'free'
      const [key, mode] = candidate
      const model = index.get(key)
      if (model?.free) return 'free'
      if (model) return mode && !model[mode] ? 'unknown' : { model, mode }
      if (table.unknown.some((u) => u.match === 'prefix' ? key.startsWith(u.value) : key === u.value)) return 'unknown'
    }
    return 'unknown'
  }

  // Fixed point until the single half-up rounding per response. Even the clamped products may exceed 2^53.
  function costMicroUsd(r: Reading): number | null {
    const resolved = resolve(r.model, r.provider)
    if (resolved === 'free') return 0
    if (resolved === 'unknown') return null
    const mode = resolved.mode ?? (r.fast ? 'fast' : undefined)
    const plan = mode ? resolved.model[mode] : resolved.model
    if (!plan) return null
    const period = plan.periods?.find((p) =>
      (!p.from || Date.parse(p.from) <= r.endMs) && (!p.to || r.endMs < Date.parse(p.to))) ?? plan
    let base: Base = period
    const off = period.offPeak
    if (off) {
      const date = new Date(r.endMs)
      const iso = date.toISOString()
      const time = iso.slice(11, 16)
      if (off.offPeakDates?.includes(iso.slice(0, 10)) || !off.peakWeekdays.includes(date.getUTCDay() || 7) ||
          !off.peakUtc.some((w) => w.slice(0, 5) <= time && time < w.slice(6))) base = off
    }
    let rates = base.prices
    for (const tier of base.tiers ?? []) if (r.input > tier.above) rates = tier
    const write = r.cacheWriteInput ?? 0
    const hour = Math.min(r.cacheWrite1hInput ?? 0, write)
    const sum = pico(Math.max(0, r.input - r.cachedInput - write), rates.input)
      + pico(r.cachedInput, rates.cachedInput ?? rates.input)
      + pico(write - hour, rates.cacheWrite ?? rates.input)
      + pico(hour, rates.cacheWrite1h ?? rates.cacheWrite ?? rates.input)
      + pico(r.output, rates.output)
    return Number((sum + 500_000n) / 1_000_000n)
  }

  return { resolve, costMicroUsd }
}

export const pricing = createPricing(prices)
