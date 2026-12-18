// Session locations and filename rules: agent-speed METRICS §§2, 4 (MIT, © 2026 zoefix).
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { lstat, readdir, readFile, realpath } from 'node:fs/promises'
import type { ScanOptions } from '../types.ts'
import { object } from './session.ts'
import type { Row } from './session.ts'

export type File = { source: string; path: string }
export const database = /\.(db|sqlite)$/
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}\.db$/i
const transcripts: Record<string, RegExp> = {
  codex: /\.jsonl(?:\.zst)?$/,
  claudeCode: /\.jsonl$/,
  qoderCli: /\.jsonl$/,
  deepseek: /(?:^|\/)session\.v\d+\.jsonl(?:\.zstd)?$/,
  gemini: /^[^/]+\/chats\/(?:[^/]+\/)?[^/]+\.jsonl?$/,
  pi: /\.jsonl$/,
  omp: /^.+\/[^/]+\.jsonl$/,
  commandCode: /^[^/]+\/[^/.]+\.jsonl$/,
  droid: /^(?:[^/]+\/)?[^/]+\.jsonl$/,
  kimi: /^[^/]+\/[^/]+\/agents\/[^/]+\/wire\.jsonl$/,
  grokBuild: /^[^/]+\/[^/]+\/updates\.jsonl$/,
  hermes: /^agent\.log(?:\.\d+)?$/,
  antigravity: uuid,
  openbitfun: /^(?:model-attempts\/)?\d{4}-\d\d-\d\d\.json$/,
}
for (const name of ['workbuddy', 'workbuddyAi', 'codebuddyCode']) {
  transcripts[name] = /^(?!cloud\/)[^/]+\/(?:[^/]+\/subagents\/)?[^/]+\.jsonl$/
}

export async function smallFile(path: string, limit = 1 << 20, signal?: AbortSignal) {
  if (signal?.aborted) return ''
  const s = await lstat(path).catch(() => null)
  if (!s?.isFile() || s.size > limit) return ''
  return (await readFile(path, { encoding: 'utf8', signal }).catch(() => '')).replace(/^\uFEFF/, '')
}

export async function document(path: string, limit?: number, signal?: AbortSignal): Promise<Row | undefined> {
  const data = await smallFile(path, limit, signal)
  if (!data) return
  try {
    const doc = JSON.parse(data)
    if (object(doc)) return doc
  } catch { /* a whole-document writer may still be replacing its snapshot */ }
}

/** 仅直采启用。先逐层检查再访问子目录，不先跟随联接去枚举目标。每轮只验证一次公共祖先。 */
export class DefaultPaths {
  private home: string
  private checked = new Map<string, Promise<boolean>>()

  constructor(home: string) { this.home = resolve(home) }
  reset(): void { this.checked.clear() }

  async allows(dir: string): Promise<boolean> {
    if (process.platform === 'win32' && !/^[a-z]:\\/i.test(this.home)) return false
    const name = relative(this.home, dir)
    if (isAbsolute(name) || name === '..' || name.startsWith('..' + sep)) return false
    return this.check(dir)
  }

  private check(dir: string): Promise<boolean> {
    let result = this.checked.get(dir)
    if (!result) {
      result = this.verify(dir)
      this.checked.set(dir, result)
    }
    return result
  }

  private async verify(dir: string): Promise<boolean> {
    const parent = dirname(dir)
    if (parent !== dir && !await this.check(parent)) return false
    const info = await lstat(dir).catch(() => null)
    if (!info?.isDirectory() || info.isSymbolicLink()) return false
    const path = await realpath(dir).catch(() => null)
    return path !== null && relative(dir, path) === ''
  }
}

export async function entries(dir: string, signal?: AbortSignal, scope?: DefaultPaths) {
  if (signal?.aborted) return []
  const allowed = scope ? await scope.allows(dir) : (await lstat(dir).catch(() => null))?.isDirectory()
  return allowed && !signal?.aborted ? readdir(dir, { withFileTypes: true }).catch(() => []) : []
}

export function wants(options: ScanOptions, source: string) {
  return !options.sources?.length || options.sources.includes(source)
}

export async function locations(options: ScanOptions, scope = options.defaultPathsOnly ? new DefaultPaths(options.home) : undefined) {
  const { home, signal } = options
  const roots = options.defaultPathsOnly ? {} : options.roots ?? {}
  async function folders(dir: string) {
    return (await entries(dir, signal, scope)).filter(e => e.isDirectory()).map(e => join(dir, e.name))
  }
  // Only the actual host home may use host overrides. An isolated home (including tests) stays isolated.
  const env = !options.defaultPathsOnly && resolve(home) === resolve(homedir()) ? process.env : {}
  const data = env.XDG_DATA_HOME || join(home, '.local/share')
  const windows = process.platform === 'win32' && !home.startsWith('\\\\wsl.localhost\\')
  const config = windows ? env.APPDATA || join(home, 'AppData/Roaming')
    : process.platform === 'darwin' ? join(home, 'Library/Application Support') : env.XDG_CONFIG_HOME || join(home, '.config')
  const orca = env.ORCA_USER_DATA_PATH || join(config, 'orca')
  const files: File[] = []
  const dirs: File[] = []
  const bitfun: string[] = []
  const active = (key: string) => wants(options, key) || (key === 'claudeCode' && wants(options, 'claudeDesktop'))
  function add(source: string, ...paths: (string | undefined)[]) {
    if (!active(source)) return
    for (const path of paths) {
      if (!path) continue
      const item = { source, path: resolve(path) }
      if (database.test(path)) files.push(item)
      else dirs.push(item)
    }
  }
  for (const root of [join(home, '.codex'), env.CODEX_HOME, env.ORCA_CODEX_HOME, join(orca, 'codex-runtime-home/home')]) {
    if (root) add('codex', join(root, 'sessions'), join(root, 'archived_sessions'))
  }
  add('claudeCode', join(home, '.claude/projects'), env.CLAUDE_CONFIG_DIR && join(env.CLAUDE_CONFIG_DIR, 'projects'))
  add('deepseek', join(env.DSH_HOME || join(home, '.dsh'), 'sessions'))
  add('opencode', join(data, 'opencode/opencode.db'))
  add('gemini', join(env.GEMINI_CLI_HOME || home, '.gemini/tmp'), join(home, '.cache/.gemini/tmp'))
  const omp = join(home, env.PI_CONFIG_DIR || '.omp')
  add('omp', join(omp, 'agent/sessions'), join(data, 'omp/sessions'))
  if (active('omp')) {
    for (const profile of await folders(join(omp, 'profiles'))) add('omp', join(profile, 'agent/sessions'))
  }
  const pi = env.PI_CODING_AGENT_DIR || join(home, '.pi/agent')
  add('pi', join(pi, 'sessions'), env.PI_CODING_AGENT_SESSION_DIR)
  add('kimi', join(env.KIMI_CODE_HOME || join(home, '.kimi-code'), 'sessions'))
  add('grokBuild', join(env.GROK_HOME || join(home, '.grok'), 'sessions'))
  add('workbuddy', join(home, '.workbuddy/projects'))
  add('workbuddyAi', join(home, '.workbuddy-ai/projects'))
  add('codebuddyCode', join(env.CODEBUDDY_CONFIG_DIR || join(home, '.codebuddy'), 'projects'))
  add('qoderCli', join(env.QODER_CONFIG_DIR || join(home, '.qoder'), 'projects'),
    join(env.QODERCN_CONFIG_DIR || join(home, '.qoder-cn'), 'projects'))
  add('commandCode', join(env.HOME || home, '.commandcode/projects'))
  add('droid', join(home, '.factory/sessions'))
  add('zcode', join(env.ZCODE_DATA_BASE_DIR || home, '.zcode/cli/db/db.sqlite'))
  add('devin', env.CHISEL_SESSION_DB || join(windows ? config : data, 'devin/cli/sessions.db'))
  for (const edition of ['Qoder', 'QoderCN']) add('qoder', join(config, edition, 'SharedClientCache/cache/db/local.db'))
  if (active('antigravity')) {
    for (const name of ['antigravity-cli', 'antigravity', 'antigravity-ide']) add('antigravity', join(home, '.gemini', name, 'conversations'))
    for (const dir of [join(orca, 'agy-sessions'), join(home, '.gemini/sessions')]) {
      for (const slot of await folders(dir)) add('antigravity', join(slot, 'conversations'))
    }
    for (const dir of await folders(join(env.T3CODE_HOME || join(home, '.t3'), 'userdata/providers/antigravity'))) {
      add('antigravity', join(dir, 'antigravity-acp/conversations'))
    }
  }
  if (active('hermes')) {
    const homes = env.HERMES_HOME ? [env.HERMES_HOME] : [join(home, '.hermes'), join(env.LOCALAPPDATA || join(home, 'AppData/Local'), 'hermes')]
    for (const dir of [...homes, ...roots.hermes ?? []]) {
      if (basename(dir) === 'logs') add('hermes', dir)
      else {
        add('hermes', join(dir, 'logs'))
        for (const p of await folders(join(dir, 'profiles'))) add('hermes', join(p, 'logs'))
      }
    }
  }
  if (active('openclaw') || active('codex')) {
    const base = env.OPENCLAW_HOME || home
    const states = env.OPENCLAW_STATE_DIR ? [env.OPENCLAW_STATE_DIR]
      : (await entries(base, signal, scope)).filter(e => e.isDirectory() && /^\.openclaw(?:-(?!default$)[a-z0-9][a-z0-9_-]{0,63})?$/i.test(e.name)).map(e => join(base, e.name))
    for (const state of [...states, ...roots.openclaw ?? []]) {
      const agents = basename(state) === 'openclaw-agent.sqlite' ? [resolve(state, '..')]
        : basename(state) === 'agent' ? [state] : (await folders(join(state, 'agents'))).filter(p => !basename(p).startsWith('.')).map(p => join(p, 'agent'))
      for (const dir of agents) {
        add('openclaw', join(dir, 'openclaw-agent.sqlite'))
        add('codex', join(dir, 'codex-home/sessions'))
      }
    }
  }
  if (active('openbitfun')) {
    add('openbitfun', join(env.OPENBITFUN_USER_ROOT || join(config, 'openbitfun'), 'data/token_usage/records'))
    bitfun.push(env.OPENBITFUN_HOME || join(home, '.openbitfun'))
  }
  for (const [key, paths] of Object.entries(roots)) {
    const source = key === 'claudeDesktop' ? 'claudeCode' : key
    if (!active(source) || source === 'openclaw' || source === 'hermes') continue
    for (const path of paths) {
      if (signal?.aborted) break
      if (!path) continue
      if (source === 'openbitfun') {
        add(source, join(path, 'data/token_usage/records'), join(path, 'records'))
        if (basename(path) === 'records') add(source, path)
        bitfun.push(path)
      } else if (source === 'antigravity') add(source, basename(path) === 'conversations' ? path : join(path, 'conversations'))
      else if (transcripts[source]) {
        const target = ['workbuddy', 'workbuddyAi', 'codebuddyCode', 'commandCode', 'qoderCli'].includes(source)
          ? 'projects' : ['kimi', 'grokBuild', 'droid'].includes(source) ? 'sessions' : ''
        const nested = target && await lstat(join(path, target)).catch(() => null)
        add(source, nested && nested.isDirectory() ? join(path, target) : path)
      } else {
        const names: Record<string, string[]> = {
          opencode: ['opencode.db'], devin: ['sessions.db', 'cli/sessions.db'],
          zcode: ['db.sqlite', 'db/db.sqlite', 'cli/db/db.sqlite'],
          qoder: ['local.db', 'cache/db/local.db', 'SharedClientCache/cache/db/local.db'],
        }
        if (names[source]) add(source, ...names[source].map(name => basename(path) === name ? path : join(path, name)))
      }
    }
  }
  return { dirs, files, bitfun, scope }
}

// Yield in pages. A large archive cannot monopolize a tick or create unbounded stat requests.
export async function* discover(roots: Awaited<ReturnType<typeof locations>>, signal?: AbortSignal):
  AsyncGenerator<File[], File[], AbortSignal | undefined> {
  const visited = new Set<string>()
  let page = roots.files.slice()
  for (const root of roots.dirs) {
    if (visited.has(root.path)) continue
    visited.add(root.path)
    const { source } = root
    const stack = ['']
    while (stack.length) {
      const prefix = stack.pop()!
      const children = await entries(join(root.path, prefix), signal, roots.scope)
      if (signal?.aborted) return []
      for (const e of children) {
        if (e.name.startsWith('.') || /^(auth|credentials?|accounts?|tokens?)\./i.test(e.name)) continue
        const name = prefix + e.name
        if (e.isDirectory() && name.split('/').length < 6 && !['hermes', 'antigravity'].includes(source) &&
          !['tool-results', 'workflows', 'stdio', 'node_modules'].includes(e.name)) {
          stack.push(name + '/')
        } else if (e.isFile() && transcripts[source].test(name)) {
          page.push({ source, path: join(root.path, name) })
          if (page.length >= 512) {
            // A resumed page belongs to the new scan's cancellation scope.
            signal = yield page
            if (signal?.aborted) return []
            page = []
          }
        }
      }
    }
  }
  return page
}
