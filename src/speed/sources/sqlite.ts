// Native read-only stores. Schema and timing rules from agent-speed METRICS
// §§4.5, 4.10, 4.14, 4.17–18 (MIT, © 2026 zoefix).
import { lstat } from 'node:fs/promises'
import type { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import * as zlib from 'node:zlib'
import type { File } from './discovery.ts'
import { count, list, ms, object, project, Session, str, tag, tokens } from './session.ts'
import type { Ledger, Row } from './session.ts'
import { Pi } from './journals.ts'
import { Antigravity } from './antigravity.ts'

function json(text: unknown): Row | undefined {
  if (typeof text !== 'string') return
  try {
    const value = JSON.parse(text)
    if (object(value)) return value
  } catch { /* malformed row */ }
}

function query(db: DatabaseSync, source: string) {
  const has = (table: string, col: string) => db.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name=?').get(table, col)
  switch (source) {
    case 'opencode':
      return 'm.rowid n, m.id, m.session_id, m.type, m.seq, m.time_updated, s.directory, s.parent_id, s.time_created, ' +
        'CASE WHEN length(m.data)<=33554432 THEN m.data END data FROM session_message m JOIN session_v2 s ON s.id=m.session_id'
    case 'devin':
      return 'm.row_id n, m.session_id, m.created_at, s.working_directory directory, s.model, ' +
        'CASE WHEN length(m.chat_message)<=33554432 THEN m.chat_message END data FROM message_nodes m JOIN sessions s ON s.id=m.session_id'
    case 'qoder': {
      const record = has('chat_message', 'request_id') && has('chat_record', 'extra') && has('chat_record', 'request_id')
      return 'm.rowid n, m.id, m.session_id, m.role, m.gmt_create, s.project_uri directory, ' +
        'CASE WHEN length(m.token_info)<=1048576 THEN m.token_info END token_info, ' +
        'CASE WHEN length(m.model_info)<=1048576 THEN m.model_info END model_info, ' +
        (has('chat_session', 'parent_session_id') ? 's.parent_session_id' : 'NULL') + ' parent_id, ' +
        (record ? 'CASE WHEN length(r.extra)<=1048576 THEN r.extra END' : 'NULL') +
        ' extra FROM chat_message m JOIN chat_session s ON s.session_id=m.session_id ' +
        (record ? 'LEFT JOIN chat_record r ON r.request_id=m.request_id' : '')
    }
    case 'zcode':
      return 'm.rowid n, m.id, m.session_id, m.started_at, m.completed_at, m.model_id, m.provider_id, m.input_tokens, ' +
        'm.output_tokens, m.reasoning_tokens, m.cache_creation_input_tokens, m.cache_read_input_tokens, s.directory, s.parent_id, ' +
        (has('model_usage', 'variant') ? 'm.variant' : 'NULL') +
        ' variant FROM model_usage m JOIN session s ON s.id=m.session_id'
    case 'openclaw': {
      const parent = has('session_nodes', 'current_session_id') && has('session_windows', 'spawned_by')
      return 'm.rowid n, m.session_id, m.seq, CASE WHEN length(m.event_json)<=33554432 THEN m.event_json END data, ' +
        (has('transcript_events', 'event_zstd') && has('transcript_events', 'event_utf8_bytes')
          ? 'CASE WHEN m.event_json IS NULL AND m.event_utf8_bytes<=4194304 AND length(m.event_zstd)<=4194304 THEN m.event_zstd END'
          : 'NULL') + ' compressed, ' +
        (has('session_windows', 'acp_owned') ? 's.acp_owned' : '0') + ' acp, ' +
        (has('session_windows', 'agent_harness_id') ? 's.agent_harness_id' : 'NULL') + ' harness, ' +
        (parent ? 'p.current_session_id' : 'NULL') +
        ' parent_id FROM transcript_events m JOIN session_windows s ON s.session_id=m.session_id ' +
        (parent ? 'LEFT JOIN session_nodes p ON p.session_key=s.spawned_by' : '')
    }
    default: throw new Error('Unsupported source')
  }
}

export class DatabaseReader {
  ledger: Ledger
  file: File
  sessions = new Map<string, Session>()
  cursor = 0
  paging = false
  available = false
  agy?: Antigravity

  constructor(ledger: Ledger, file: File) {
    this.ledger = ledger
    this.file = file
    if (file.source === 'antigravity') this.agy = new Antigravity(ledger, file.source, file.path)
  }

  async read(wal: boolean, signal?: AbortSignal): Promise<boolean> {
    this.available = false
    const { path, source } = this.file
    const sqlite = process.getBuiltinModule('node:sqlite')
    if (!sqlite) {
      this.ledger.warnings.add('speed.warning.sqlite')
      return true
    }
    // A cold WAL database opened with mode=ro alone can create -shm/-wal. Never
    // create either. If the writer is between creating the two, wait for it.
    if (wal && !(await lstat(path + '-shm').catch(() => null))?.isFile()) return false
    if (signal?.aborted) return false
    const uri = pathToFileURL(path).href + (wal ? '?mode=ro' : '?mode=ro&immutable=1')
    const db = new sqlite.DatabaseSync(uri, { readOnly: true })
    try {
      db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=40')
      this.available = true
      if (this.agy) return this.agy.page(db)
      const sql = query(db, source)
      const rowid = source === 'devin' ? 'm.row_id' : 'm.rowid'
      // The tail includes recent in-place updates (stream end, usage, record finish).
      const from = this.paging || source === 'openclaw' ? this.cursor : Math.max(0, this.cursor - 128)
      const rows = db.prepare('SELECT ' + sql + ' WHERE ' + rowid + '>? ORDER BY ' + rowid + ' LIMIT 512')
      let n = 0
      let bytes = 0
      this.paging = false
      for (const row of rows.iterate(from)) {
        const r: Row = row
        this.cursor = r.n
        this.accept(r)
        bytes += r.data?.length || r.compressed?.length || 0
        if (++n === 512 || bytes >= 8 * 1024 * 1024) {
          this.paging = true
          break
        }
      }
      return !this.paging
    } finally { db.close() }
  }

  accept(r: Row) {
    const { path, source } = this.file
    const id = str(r.session_id)
    if (!id) return
    let s = this.sessions.get(id)
    if (!s) {
      if (source !== 'openclaw') {
        const key = source + ':' + id
        const previous = this.ledger.stores.get(key)
        if (previous && previous !== path) return
        this.ledger.stores.set(key, path)
      }
      const owner = path + '#' + id
      s = source === 'openclaw' ? new Pi(this.ledger, source, owner) : new Session(this.ledger, source, owner)
      s.identify(owner, r.parent_id && path + '#' + r.parent_id)
      this.sessions.set(id, s)
    }
    const a = s.agent
    if (r.directory) {
      const directory = str(r.directory)
      let path = directory
      if (directory.startsWith('file:')) {
        try { path = decodeURIComponent(new URL(directory).pathname) } catch { /* use the final path segment */ }
      }
      a.project = project(path)
    }
    if (s instanceof Pi) {
      const runtime = str(r.harness).trim().toLowerCase()
      s.delegated = !!r.acp || !['', 'openclaw', 'pi', 'auto', 'default'].includes(runtime)
      s.mirror = !!r.acp || ['codex', 'claude-cli'].includes(runtime) || runtime.startsWith('acp')
      let text = r.data
      if (r.compressed && zlib.zstdDecompressSync) {
        try { text = zlib.zstdDecompressSync(r.compressed, { maxOutputLength: 4194304 }).toString() } catch { return }
      }
      const entry = json(text)
      if (entry) s.read(entry)
      if (s.delegated) s.phase('idle')
    } else if (source === 'opencode') {
      const msg = json(r.data)
      if (!msg) return
      const created = ms(msg.time?.created)
      if (r.type === 'assistant' && created && created < r.time_created - 2000) return
      const latest = r.time_updated >= a.lastLineMs
      if (ms(r.time_updated)) s.touch(r.time_updated)
      if (r.type === 'idle' && latest) s.phase('idle')
      if (r.type === 'assistant' || r.type === 'compaction') {
        const model = tag(msg.model?.id)
        const end = r.type === 'assistant' ? ms(msg.time?.streamed) : ms(msg.time?.completed) ?? ms(r.time_updated)
        if (r.type === 'assistant' && latest) {
          a.model = model
          a.effort = msg.model?.variant === 'default' ? '' : tag(msg.model?.variant)
          if (end === null) s.phase('generating', created)
          else s.phase(msg.finish === 'tool-calls' ? 'tools' : 'idle')
        }
        const u = msg.tokens
        const c = end && object(u) && s.claim(r.id)
        if (c) s.emit(c, end!, { ...tokens(count(u.input) + count(u.cache?.read) + count(u.cache?.write),
          count(u.output) + count(u.reasoning), u.cache?.read, u.cache?.write, u.reasoning), model,
          startMs: created, provider: tag(msg.model?.providerID) || undefined })
      }
    } else if (source === 'zcode') {
      const startMs = ms(r.started_at)
      const end = ms(r.completed_at)
      const t = end ?? startMs
      if (t == null) return
      const model = tag(r.model_id)
      if (t >= a.lastLineMs) {
        a.model = model
        a.effort = tag(r.variant)
        if (end) s.phase('idle')
        else s.phase('generating', startMs)
      }
      s.touch(t)
      const c = end && s.claim(r.id)
      if (c) s.emit(c, end!, { ...tokens(r.input_tokens, r.output_tokens, r.cache_read_input_tokens,
        r.cache_creation_input_tokens, r.reasoning_tokens), model, provider: tag(r.provider_id) || undefined, startMs })
    } else if (source === 'devin') {
      if (!Number.isFinite(r.created_at)) return
      const t = Math.trunc(r.created_at * 1000)
      const msg = json(r.data)
      const meta = msg?.metadata
      const u = meta?.metrics
      const model = tag(meta?.generation_model) || (str(r.model).toLowerCase() === 'adaptive' ? '' : tag(r.model))
      if (t >= a.lastLineMs) {
        if (msg?.role === 'user' || msg?.role === 'tool') s.phase('generating', t)
        if (msg?.role === 'assistant') {
          s.phase(list(msg.tool_calls).length || meta?.finish_reason === 'tool_calls' ? 'tools' : 'idle')
          a.model = model
        }
        a.model ||= model
      }
      s.touch(t)
      if (msg?.role === 'assistant' && object(u)) {
        const fields = tokens(count(u.input_tokens) + count(u.cache_read_tokens) + count(u.cache_creation_tokens),
          u.output_tokens, u.cache_read_tokens, u.cache_creation_tokens)
        const c = s.claim(id + ':' + (str(meta.request_id).trim() || 'row:' + r.n))
        const d = ms(u.total_time_ms)
        const latency = ms(u.ttft_ms)
        if (c && (fields.input || fields.output)) s.emit(c, t, { ...fields, model, startMs: d ? t - d : null,
          firstMs: d && latency && latency <= d ? t - d + latency : null })
      }
    } else if (source === 'qoder') {
      const t = ms(r.gmt_create)
      if (!t) {
        s.start = null
        return
      }
      const model = tag(json(r.model_info)?.model_key)
      const latest = t >= a.lastLineMs
      s.touch(t)
      if (r.role === 'assistant') {
        if (latest) {
          const finished = ms(json(r.extra)?.['ai-coding/turn-info']?.finishedAt)
          s.phase(finished && finished >= t ? 'idle' : 'tools', s.start)
          a.model = model || a.model
        }
        const u = json(r.token_info)
        if (u && (count(u.prompt_tokens) || count(u.completion_tokens))) {
          const c = s.claim(str(r.id).trim() || id + ':row:' + r.n)
          if (c) s.emit(c, t, { ...tokens(u.prompt_tokens, u.completion_tokens,
            Math.min(count(u.cached_tokens), count(u.prompt_tokens))), model })
        }
      } else if (latest && (r.role === 'user' || r.role === 'tool')) s.phase('generating', t)
      s.start = t
    }
    this.ledger.observe(a)
  }
}
