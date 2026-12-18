// The worker's language. Orca tells panels its UI language (`orca.locale`) but not workers, so a
// panel passes it along with its requests; until one has, the worker goes by the operating
// system's. The person's `language` setting beats both.
import { chooseLanguage, language, setLanguage } from '../panel/i18n.mjs'

/** The operating system's locales, most preferred first: the POSIX variables, then what Node's
 *  Intl was started with. Orca's worker gets an allowlisted environment, so any may be missing. */
export function osLocales(env: NodeJS.ProcessEnv = process.env): string[] {
  const out: string[] = []
  for (const key of ['LC_ALL', 'LC_MESSAGES', 'LANG'] as const) {
    const value = env[key]
    if (typeof value === 'string' && value.trim()) out.push(value.trim())
  }
  try {
    out.push(Intl.DateTimeFormat().resolvedOptions().locale)
  } catch {
    // No Intl locale: the POSIX ones, or English.
  }
  return out
}

/** Orca's language tag as a panel gave it: a short BCP 47 tag, or null. */
function cleanLocale(value: unknown): string | null {
  return typeof value === 'string' && /^[A-Za-z]{2,8}([-_][A-Za-z0-9]{1,8}){0,6}$/.test(value.trim()) ? value.trim() : null
}

export class WorkerLanguage {
  private orca: string | null = null
  private setting = 'auto'
  private readonly os: () => readonly string[]

  constructor(os: () => readonly string[] = osLocales) {
    this.os = os
  }

  /** Applies the setting; true when the language changed. */
  apply(setting: string): boolean {
    this.setting = setting
    return this.resolve()
  }

  /** Notes Orca's language from a panel; true when the language changed. */
  noteOrca(locale: unknown, setting: string = this.setting): boolean {
    const tag = cleanLocale(locale)
    if (tag === null || (tag === this.orca && setting === this.setting)) return false
    this.orca = tag
    this.setting = setting
    return this.resolve()
  }

  private resolve(): boolean {
    const before = language()
    let os: readonly string[] = []
    if (this.orca === null) {
      try {
        os = this.os()
      } catch {
        os = []
      }
    }
    setLanguage(chooseLanguage({ setting: this.setting, orca: this.orca, os }))
    return language() !== before
  }
}
