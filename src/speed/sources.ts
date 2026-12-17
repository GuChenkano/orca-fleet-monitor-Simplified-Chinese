// Local, opt-in session reader. Source rules adapted from agent-speed METRICS §5
// (MIT, © 2026 zoefix). No watcher, timer, child process or persistent file handles on idle.
import { createReadStream } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import * as zlib from 'node:zlib'
import type { Batch, ScanOptions } from './types.ts'
import { Codex } from './sources/codex.ts'
import { Claude } from './sources/claude.ts'
import { Buddy } from './sources/buddy.ts'
import { DeepSeek, Gemini, Grok, Kimi, Pi } from './sources/journals.ts'
import { Droid } from './sources/droid.ts'
import { hermes } from './sources/hermes.ts'
import { effort, hash, Ledger, object, project, Session, tag } from './sources/session.ts'
import { database, discover, document, locations, smallFile, wants } from './sources/discovery.ts'
import type { File } from './sources/discovery.ts'
import { DatabaseReader } from './sources/sqlite.ts'
import { BitFun } from './sources/bitfun.ts'
import { codexFrames, dshFrames } from './sources/zstd.ts'

const MiB = 1 << 20
const compressed = /\.zst(?:d)?$/
const readers = {
  codex: Codex, claudeCode: Claude, qoderCli: Claude, deepseek: DeepSeek, gemini: Gemini, grokBuild: Grok, kimi: Kimi,
  pi: Pi, omp: Pi, commandCode: Pi, droid: Droid, workbuddy: Buddy, workbuddyAi: Buddy, codebuddyCode: Buddy,
}

type Cursor = {
  identity: string; size: number; mtime: number; extra: string; checked: number; offset: number
  reader?: InstanceType<(typeof readers)[keyof typeof readers]>
  db?: DatabaseReader
  partial: Buffer[]; length: number; guard?: { length: number; digest: string }
  stream?: AsyncGenerator<number>
}

async function stat(path: string) {
  const info = await lstat(path).catch(() => null)
  if (!info?.isFile()) return
  return { size: info.size, mtime: info.mtimeMs, identity: info.dev + ':' + info.ino + ':' + info.birthtimeMs }
}

async function inspect(file: File, signal?: AbortSignal) {
  const { source, path } = file
  const info = await stat(path)
  if (!info || signal?.aborted) return
  const sidecar = database.test(path) ? path + '-wal'
    : source === 'droid' ? path.replace(/\.jsonl$/, '.settings.json')
    : source === 'grokBuild' ? join(dirname(path), 'summary.json') : ''
  const extra = sidecar ? JSON.stringify(await stat(sidecar)) || '' : ''
  return { ...file, ...info, extra }
}

type Info = NonNullable<Awaited<ReturnType<typeof inspect>>>

async function parser(ledger: Ledger, file: File, signal?: AbortSignal) {
  const { source, path } = file
  const Parser = readers[source as keyof typeof readers]
  if (!Parser) return
  const s = new Parser(ledger, source, path)
  const dir = dirname(path)
  if (s instanceof Pi && source !== 'commandCode' && await stat(dir + '.jsonl')) s.identify('', dir + '.jsonl')
  if (s instanceof Gemini) {
    const folder = dirname(basename(dir) === 'chats' ? dir : dirname(dir))
    s.agent.project = project(await smallFile(join(folder, '.project_root'), 8192, signal)) || project(folder)
  }
  if (s instanceof Kimi) {
    const id = basename(dir)
    s.identify(dir, id !== 'main' ? join(dirname(dir), 'main') : undefined)
    const state = await document(join(dir, 'state.json'), undefined, signal)
    s.agent.project = project(state?.cwd)
  }
  if (s instanceof Grok) {
    const summary = await document(join(dir, 'summary.json'), undefined, signal)
    if (summary) s.summary(summary)
  }
  return s
}

// Process one chunk at a time. Keep split UTF-8 sequences intact and discard
// oversize lines through their next newline, even across writes and ticks.
async function* readLines(ledger: Ledger, file: Info, cursor: Cursor, sessions: Map<string, Session>, signal?: AbortSignal) {
  const { path, source } = file
  const zipped = compressed.test(path)
  // A cold replay can be suspended at yield between two scans. Tie the file
  // handle to the session too, so disabling collection closes it even then.
  const stream = path.endsWith('.zst') ? codexFrames(path, file.size, signal)
    : path.endsWith('.zstd') ? dshFrames(path, file.size, cursor, ledger.warnings, signal)
    : createReadStream(path, { start: cursor.offset, end: file.size - 1, highWaterMark: 128 * 1024, signal })
  const reader = cursor.reader
  for await (const chunk of stream) {
    const data = chunk as Buffer
    let start = 0
    while (start < data.length) {
      const nl = data.indexOf(10, start)
      const part = data.subarray(start, nl < 0 ? data.length : nl)
      cursor.length += part.length
      if (cursor.length > 32 * MiB) {
        cursor.partial = []
        ledger.warnings.add('已跳过超过 32 MiB 的日志行')
      } else if (nl < 0) {
        cursor.partial.push(Buffer.from(part))
      } else if (cursor.length > 0) {
        const bytes = cursor.partial.length ? Buffer.concat([...cursor.partial, part], cursor.length) : part
        const line = bytes.toString('utf8').replace(/^\uFEFF|\r$/g, '')
        if (source === 'hermes') hermes(ledger, sessions, dirname(path), line)
        else if (reader) {
          let row
          try { row = JSON.parse(line) } catch { ledger.warnings.add('已跳过格式不完整的日志行') }
          if (object(row)) {
            if (reader instanceof Droid) reader.read(row, cursor.length)
            else reader.read(row)
          }
        }
      }
      if (nl < 0) break
      cursor.partial = []
      cursor.length = 0
      start = nl + 1
    }
    if (!zipped) {
      const tail = data.subarray(-64)
      cursor.guard = { length: tail.length, digest: hash(tail) }
      cursor.offset += data.length
    }
    yield data.length
  }
}

async function unchangedTail(path: string, pos: number, guard: NonNullable<Cursor['guard']>) {
  const fd = await open(path, 'r')
  try {
    const tail = Buffer.alloc(guard.length)
    await fd.read(tail, 0, tail.length, pos - tail.length)
    return hash(tail) === guard.digest
  } finally { await fd.close() }
}

export function createScanner() {
  let ledger = new Ledger()
  let scope = ''
  let filter = ''
  let nextDiscovery = 0
  let pages: ReturnType<typeof discover> | undefined
  const cursors = new Map<string, Cursor>()
  const recent = new Map<string, File>()
  const queue = new Map<string, Info>()
  const sessions = new Map<string, Session>()
  let bitfun = new BitFun(ledger)

  async function scan(options: ScanOptions): Promise<Batch> {
    const { now, signal } = options
    const identity = JSON.stringify([options.home, options.roots, options.account])
    const sources = JSON.stringify(options.sources || [])
    if (scope !== identity || filter !== sources) {
      for (const c of cursors.values()) await c.stream?.return(0)
      if (scope !== identity) {
        ledger = new Ledger()
        ledger.account = tag(options.account)
        bitfun = new BitFun(ledger)
        sessions.clear()
        scope = identity
      }
      filter = sources
      queue.clear()
      cursors.clear()
      recent.clear()
      pages = undefined
      nextDiscovery = 0
    }
    ledger.cutoff = now - 600_000
    ledger.sources = options.sources
    ledger.warnings.clear()
    const candidates = new Map<string, File>()
    // A mass copy or extraction can mark an entire archive as recent.
    // Rotate through a bounded number of stat calls even in that case.
    const polls = Math.min(recent.size, 128)
    for (let i = 0; i < polls; i++) {
      const [path, file] = recent.entries().next().value!
      candidates.set(path, file)
      recent.delete(path)
      recent.set(path, file)
    }
    if (!pages && now >= nextDiscovery && !signal?.aborted) {
      const roots = await locations(options)
      bitfun = new BitFun(ledger, roots.bitfun)
      pages = discover(roots, signal)
      nextDiscovery = now + 10_000
    }
    if (pages && queue.size < 512 && !signal?.aborted) {
      const page = await pages.next(signal)
      if (page.done) pages = undefined
      for (const f of page.value) candidates.set(f.path, f)
    }

    // Poll recent files directly (open writers can suppress change notifications).
    // Other files are revisited only during paged discovery.
    const pending = Array.from(candidates.values())
    const work: Info[] = []
    for (let i = 0; i < pending.length && !signal?.aborted; i += 32) {
      const stats = await Promise.all(pending.slice(i, i + 32).map(f => inspect(f, signal)))
      if (signal?.aborted) break
      for (const [j, file] of stats.entries()) {
        const path = pending[i + j].path
        const c = cursors.get(path)
        if (!file) {
          recent.delete(path)
          queue.delete(path)
          if (c?.reader && ledger.agents.get(c.reader.agent.id) === c.reader.agent) ledger.agents.delete(c.reader.agent.id)
          await c?.stream?.return(0)
          cursors.delete(path)
          continue
        }
        if (c && !c.stream && file.identity === c.identity && file.size === c.size && file.mtime === c.mtime && file.extra === c.extra) {
          if (now - c.checked > 120_000 && (!c.db || file.source === 'antigravity')) recent.delete(path)
          continue
        }
        if (!queue.has(path)) work.push(file)
      }
    }
    // Originals normally predate their copied histories. Do not let an old archive
    // delay a currently active transcript when catching up a large collection.
    work.sort((a, b) => {
      // Database roots claim duplicate sessions in location order.
      const dbA = database.test(a.path) && a.source !== 'antigravity'
      const dbB = database.test(b.path) && b.source !== 'antigravity'
      if (dbA || dbB) return Number(dbB) - Number(dbA)
      return Number(b.mtime >= ledger.cutoff) - Number(a.mtime >= ledger.cutoff) ||
        a.mtime - b.mtime || (a.path < b.path ? -1 : 1)
    })
    const live = work.filter(f => cursors.has(f.path))
    for (const file of work) queue.set(file.path, file)

    let budget = 12 * MiB
    let touched = 0
    for (const file of new Set([...live, ...queue.values()])) {
      if (signal?.aborted || budget <= 0 || touched++ >= 160 || ledger.changed.size >= 4096) break
      const { source, path, identity, mtime, size, extra } = file
      let c = cursors.get(path)
      try {
        const whole = path.endsWith('.zst') || path.endsWith('.json') || source === 'grokBuild' && extra !== c?.extra
        if (!c || identity !== c.identity || size < c.size || (!c.stream && !c.db && (whole ||
          (size === c.size && mtime !== c.mtime) ||
          (size > c.size && c.guard && !await unchangedTail(path, c.size, c.guard))))) {
          await c?.stream?.return(0)
          if (c?.reader && ledger.agents.get(c.reader.agent.id) === c.reader.agent) ledger.agents.delete(c.reader.agent.id)
          c = { identity, size: 0, mtime, extra, checked: now, offset: 0, partial: [], length: 0 }
          if (database.test(path)) c.db = new DatabaseReader(ledger, file)
          else c.reader = await parser(ledger, file, signal)
          if (signal?.aborted) break
          cursors.set(path, c)
        }
        c.checked = now
        let pendingDb = false
        if (c.db) {
          pendingDb = !await c.db.read(extra !== '', signal)
        } else if (path.endsWith('.json')) {
          if (size > 64 * MiB) ledger.warnings.add('已跳过过大的会话快照')
          else {
            const doc = await document(path, 64 * MiB, signal)
            if (doc && c.reader instanceof Gemini) c.reader.read(doc)
            if (doc && source === 'openbitfun') await bitfun.read(path, doc, signal)
            budget -= size
          }
        } else if (size > c.size || c.stream) {
          if (compressed.test(path) && !zlib.createZstdDecompress) ledger.warnings.add('当前环境无法读取 zstd 会话')
          else {
            c.stream ??= readLines(ledger, file, c, sessions, signal)
            while (budget > 0 && !signal?.aborted && ledger.changed.size < 4096) {
              const chunk = await c.stream.next()
              if (chunk.done) {
                c.stream = undefined
                break
              }
              budget -= chunk.value
            }
          }
        }
        if (signal?.aborted) break
        if (!c.stream) {
          // An incomplete plain line stays on disk between writes. Re-read just
          // that line on growth rather than pinning a large buffer per file.
          if (!compressed.test(path) && c.partial.length) {
            c.offset -= c.length
            c.partial = []
            c.length = 0
          }
          c.size = size
          c.extra = extra
          c.mtime = mtime
          if (c.reader instanceof Droid) await c.reader.allocate(signal)
          if (!pendingDb && !signal?.aborted) queue.delete(path)
        }
        if (c.reader) ledger.observe(c.reader.agent)
        if (c.db && source !== 'antigravity' || mtime >= now - 120_000 ||
          (c.reader?.agent.lastLineMs ?? 0) >= ledger.cutoff || recent.has(path)) recent.set(path, file)
      } catch {
        ledger.warnings.add(database.test(path) ? '部分会话数据库暂不可读或版本不支持' : '部分会话文件暂不可读')
        await c?.stream?.return(0)
        queue.delete(path)
        cursors.delete(path)
      }
    }
    if (signal?.aborted) {
      // The caller discards this batch. Keep unsent readings and queued work,
      // and rediscover any page that was only partly polled.
      pages = undefined
      nextDiscovery = 0
      for (const path of queue.keys()) {
        const c = cursors.get(path)
        if (!c?.stream) continue
        await c.stream.return(0)
        c.stream = undefined
        if (compressed.test(path)) cursors.delete(path)
        else c.size = c.offset
      }
      return { responses: [], agents: [], quotas: [], warnings: [] }
    }
    for (const [id, a] of ledger.agents) if (a.lastLineMs < ledger.cutoff) ledger.agents.delete(id)
    for (const [id, s] of sessions) if (s.agent.lastLineMs < ledger.cutoff) sessions.delete(id)
    if (queue.size || pages) ledger.warnings.add('正在分批读取历史会话')
    const agents = [...ledger.agents.values()].filter(a => wants(options, a.source)).map(a => {
      const row = { ...a, effort: effort(a.effort) }
      if (row.lastLineMs < now - 300_000) {
        row.phase = 'idle'
        row.inFlightStartMs = null
      }
      if (row.parentId && !ledger.agents.has(row.parentId)) row.parentId = null
      return row
    })
    const responses = [...ledger.changed.values()].filter(r => wants(options, r.source))
    ledger.changed.clear()
    return {
      responses, agents,
      quotas: ledger.quotas.filter(q => wants(options, q.source)), warnings: [...ledger.warnings],
    }
  }
  return { scan }
}
