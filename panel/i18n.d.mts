// Types for i18n.mjs.
export type PluralForms = { zero?: string; one?: string; two?: string; few?: string; many?: string; other: string }
export type LocaleStrings = Record<string, string | PluralForms>
export type Locale = { id: string; name: string; strings: LocaleStrings }

export const LANGUAGE_SETTING: 'language'
export const AUTO: 'auto'
export const SOURCE: string
export function languages(): { id: string; name: string }[]
export function language(): string
export function setLanguage(id: unknown): string
export function matchLocale(tag: unknown): string | null
export function chooseLanguage(input?: { setting?: unknown; orca?: unknown; os?: unknown }): string
export function t(key: string, params?: Record<string, string | number | null | undefined>, lang?: string): string
export function hasKey(key: string): boolean
export function joinReasons(list: readonly string[]): string
