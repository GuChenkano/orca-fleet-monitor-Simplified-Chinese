// The panel's language: the person's `language` setting, else Orca's own (the frame's
// `orca.locale`), else the browser's, which is the operating system's (i18n.mjs chooseLanguage).
import { chooseLanguage, language, LANGUAGE_SETTING, setLanguage } from './i18n.mjs'

/** The browser's languages, most preferred first. */
function browserLocales() {
  const nav = globalThis.navigator
  if (!nav) return []
  return Array.isArray(nav.languages) && nav.languages.length > 0 ? [...nav.languages] : nav.language ? [nav.language] : []
}

/** Applies the language for `setting`, and says it on <html lang>; true when it changed. */
export function applyLanguage(orca, setting, doc = globalThis.document) {
  const before = language()
  setLanguage(chooseLanguage({ setting, orca: orca?.locale, os: browserLocales() }))
  if (doc?.documentElement) doc.documentElement.lang = language()
  return language() !== before
}

/**
 * Follows the language: applies Orca's at once (the setting is read without waiting, so the first
 * draw is already in the likely language), then the setting once read and whenever it changes,
 * calling `changed` each time the language does.
 */
export function followLanguage(orca, changed = () => {}, doc = globalThis.document) {
  applyLanguage(orca, undefined, doc)
  const settings = orca?.settings
  if (!settings || typeof settings.get !== 'function') return { ready: Promise.resolve(), dispose() {} }
  let latest = 0
  let disposed = false
  const read = async () => {
    const mine = (latest += 1)
    let all
    try {
      all = await settings.get()
    } catch {
      return
    }
    if (disposed || mine !== latest || !all || typeof all !== 'object') return
    if (applyLanguage(orca, all[LANGUAGE_SETTING], doc)) changed()
  }
  const ready = read()
  let subscription = null
  try {
    subscription = settings.onDidChange?.((change) => {
      if (!change || typeof change.key !== 'string' || change.key === LANGUAGE_SETTING) void read()
    })
  } catch {
    // Changes cannot be heard: the language read now stands.
  }
  return {
    ready,
    dispose() {
      disposed = true
      try {
        subscription?.dispose?.()
      } catch {
        // Already gone.
      }
    }
  }
}
