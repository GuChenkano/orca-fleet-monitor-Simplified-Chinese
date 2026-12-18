// Checks one language file against English: every key there, nothing extra, the same {placeholders}
// in every string (and every plural form), and every plural form the language's Intl.PluralRules
// uses. Prints what is wrong and exits 1, or prints a one-line summary.
//
//   node tools/check-locale.mjs panel/locales/ja.mjs
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import en from '../panel/locales/en.mjs'

const file = process.argv[2]
if (!file) {
  console.error('usage: node tools/check-locale.mjs panel/locales/<id>.mjs')
  process.exit(2)
}
const locale = (await import(pathToFileURL(path.resolve(file)).href)).default
const problems = []
const names = (entry) => {
  const texts = typeof entry === 'string' ? [entry] : Object.values(entry ?? {})
  return [...new Set(texts.flatMap((text) => [...String(text).matchAll(/\{(\w+(?::\w+)?)\}/g)].map((m) => m[1])))].sort().join(',')
}
if (typeof locale?.id !== 'string' || typeof locale?.name !== 'string' || !locale?.strings) problems.push('needs { id, name, strings }')
const categories = new Intl.PluralRules(locale.id).resolvedOptions().pluralCategories
const strings = locale.strings ?? {}
for (const key of Object.keys(en.strings)) if (!Object.hasOwn(strings, key)) problems.push(`missing ${key}`)
for (const [key, entry] of Object.entries(strings)) {
  if (!Object.hasOwn(en.strings, key)) {
    problems.push(`not an English key: ${key}`)
    continue
  }
  const source = en.strings[key]
  if (typeof source === 'string' && typeof entry !== 'string') problems.push(`${key}: English is a string, this is not`)
  if (typeof source !== 'string') {
    if (typeof entry !== 'object' || typeof entry.other !== 'string') problems.push(`${key}: plural forms need at least "other"`)
    else for (const c of categories) if (typeof entry[c] !== 'string') problems.push(`${key}: no "${c}" form (${locale.id} uses ${categories.join(', ')})`)
  }
  if (names(entry) !== names(source)) problems.push(`${key}: placeholders {${names(entry)}} but English has {${names(source)}}`)
  const texts = typeof entry === 'string' ? [entry] : Object.values(entry ?? {})
  if (!key.startsWith('punct.') && texts.some((t) => typeof t !== 'string' || !t.trim())) problems.push(`${key}: blank`)
}
if (problems.length > 0) {
  console.error(problems.join('\n'))
  process.exit(1)
}
console.log(`${locale.id} (${locale.name}): ${Object.keys(strings).length} keys, all match English; plural forms ${categories.join(', ')}`)
