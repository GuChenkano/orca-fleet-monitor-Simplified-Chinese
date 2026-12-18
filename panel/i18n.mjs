// Fleet Monitor's words, in the person's language. The panel and the worker both say everything
// through t(): each language is one file in ./locales (see ./locales/index.mjs), keyed the same
// way, and English is the source every other language falls back on key by key, so a missing
// translation shows English rather than a key or nothing.
//
// A string may hold {name} placeholders, filled from t()'s params; a placeholder with no param
// stays as written, so "Updated {ago}" can be filled later by format.mjs's fillAgo. A string that
// depends on a count is an object of plural forms ({ one, other } in English, just { other } in
// Chinese), picked with Intl.PluralRules on params.count.
import { LOCALES, SOURCE } from './locales/index.mjs'

/** The setting that picks the language: 'auto' (follow Orca), or a language's id. */
export const LANGUAGE_SETTING = 'language'
export const AUTO = 'auto'
export { SOURCE }

let current = SOURCE
const pluralRules = new Map()

/** Every language offered: its id and its own name for itself. */
export function languages() {
  return Object.values(LOCALES).map((l) => ({ id: l.id, name: l.name }))
}

/** The language in use. */
export function language() {
  return current
}

/** Switches the language (an id from languages()); anything else is English. Returns the one now
 *  in use. */
export function setLanguage(id) {
  current = typeof id === 'string' && Object.hasOwn(LOCALES, id) ? id : SOURCE
  return current
}

/**
 * The language offered for a BCP 47 tag or a POSIX locale ("zh-CN", "zh_CN.UTF-8", "en-GB"), or
 * null when none is. Simplified Chinese answers zh, zh-CN, zh-SG and zh-Hans-*; Traditional Chinese
 * answers zh-Hant-*, zh-TW, zh-HK and zh-MO (as Orca matches them), and never falls back on Simplified.
 */
export function matchLocale(tag) {
  if (typeof tag !== 'string') return null
  const clean = tag.trim().split(/[.@]/)[0].replace(/_/g, '-')
  if (!clean || clean === 'C' || clean === 'POSIX') return null
  const lower = clean.toLowerCase()
  const ids = Object.keys(LOCALES)
  const exact = ids.find((id) => id.toLowerCase() === lower)
  if (exact) return exact
  const parts = lower.split('-')
  const lang = parts[0]
  if (lang === 'zh') {
    const traditional = parts.includes('hant') || (!parts.includes('hans') && parts.some((p) => p === 'tw' || p === 'hk' || p === 'mo'))
    if (traditional) return ids.find((id) => id.toLowerCase() === 'zh-tw' || id.toLowerCase() === 'zh-hant') ?? null
    return ids.find((id) => id.toLowerCase() === 'zh-cn' || id.toLowerCase() === 'zh-hans') ?? null
  }
  return ids.find((id) => id.toLowerCase() === lang) ?? ids.find((id) => id.toLowerCase().split('-')[0] === lang) ?? null
}

/**
 * The language to use: the person's setting when it names one; else Orca's own language when Orca
 * gives one (English when Fleet Monitor has no file for it); else the operating system's.
 */
export function chooseLanguage({ setting, orca, os } = {}) {
  if (typeof setting === 'string' && setting !== AUTO && Object.hasOwn(LOCALES, setting)) return setting
  if (typeof orca === 'string' && orca.trim()) return matchLocale(orca) ?? SOURCE
  for (const tag of Array.isArray(os) ? os : [os]) {
    const match = matchLocale(tag)
    if (match) return match
  }
  return SOURCE
}

function pluralOf(lang, count) {
  let rules = pluralRules.get(lang)
  if (!rules) {
    try {
      rules = new Intl.PluralRules(lang)
    } catch {
      rules = new Intl.PluralRules('en')
    }
    pluralRules.set(lang, rules)
  }
  return rules.select(count)
}

/** A language's text for `key`, or null when it has none (plural forms picked by `count`). */
function lookup(lang, key, count) {
  const entry = LOCALES[lang]?.strings?.[key]
  if (typeof entry === 'string') return entry
  if (entry && typeof entry === 'object') {
    const form = typeof count === 'number' && Number.isFinite(count) ? pluralOf(lang, count) : 'other'
    const text = entry[form] ?? entry.other
    return typeof text === 'string' ? text : null
  }
  return null
}

/** `key` in the language in use (or `lang`), with its {placeholders} filled from `params`. */
export function t(key, params = {}, lang = current) {
  const text = lookup(lang, key, params.count) ?? (lang === SOURCE ? null : lookup(SOURCE, key, params.count)) ?? key
  return text.replace(/\{(\w+)\}/g, (whole, name) => (Object.hasOwn(params, name) && params[name] !== undefined && params[name] !== null ? String(params[name]) : whole))
}

/** Whether `key` has text in English (every key used must). */
export function hasKey(key) {
  return Object.hasOwn(LOCALES[SOURCE].strings, key)
}

/** A list joined as the language joins one: "a; b" in English, "a；b" in Chinese. */
export function joinReasons(list) {
  return list.join(t('punct.semicolon'))
}
