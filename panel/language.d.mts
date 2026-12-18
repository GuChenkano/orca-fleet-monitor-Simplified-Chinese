// Types for language.mjs.
export type LanguageOrca = {
  locale?: string
  settings?: {
    get(): Promise<Record<string, unknown>>
    onDidChange?(handler: (change: { key?: string }) => void): { dispose?(): void }
  }
}
export function applyLanguage(orca: LanguageOrca | null | undefined, setting: unknown, doc?: Document): boolean
export function followLanguage(orca: LanguageOrca | null | undefined, changed?: () => void, doc?: Document): { ready: Promise<void>; dispose(): void }
