// WorkBuddy, WorkBuddy AI and CodeBuddy Code. agent-speed METRICS §§4.9, 4.20 (MIT, © 2026 zoefix).
import { basename, dirname } from 'node:path'
import { count, list, maxima, ms, object, project, Session, str, tag, timestamp, tokens } from './session.ts'
import type { Ledger, Row } from './session.ts'

function sum(details: unknown, field: string) {
  return (object(details) ? [details] : list(details)).reduce((n, d) => n + count(d[field]), 0)
}

const first = (...xs: number[]) => count(xs.find(x => Number.isFinite(x) && x > 0))

export class Buddy extends Session {
  open = new Map<string, string>()

  constructor(ledger: Ledger, source: string, path: string) {
    super(ledger, source, path)
    if (basename(dirname(path)) === 'subagents') this.identify('', dirname(dirname(path)) + '.jsonl')
  }

  read(row: Row) {
    const t = ms(row.timestamp) ?? timestamp(row.timestamp)
    if (t === null) return
    this.touch(t)
    this.agent.project = project(row.cwd) || this.agent.project
    const data = row.providerData ?? {}
    const skip = data.skipRun === true
    const { type, role, callId } = row
    if (type === 'message' && role === 'user') {
      if (!skip) {
        this.open.clear()
        this.phase('generating', t)
      }
    } else if (type === 'function_call_result') {
      this.open.delete(callId)
      if (!skip) this.start = t
      if (!this.open.size) {
        if (skip) this.phase('idle')
        else this.phase('generating', t)
      }
    } else if (type === 'message' && role === 'assistant' && skip) {
      if (row.status === 'incomplete' || object(data.error)) {
        this.phase('idle')
        this.open.clear()
      }
    } else if ((type === 'message' && role === 'assistant') || ['reasoning', 'function_call', 'model-usage'].includes(type)) {
      if (data.isPartialAborted === true) return
      const c = this.claim(str(data.messageId) || str(row.id))
      if (!c) return
      const u = data.usage ?? {}
      const r = data.rawUsage ?? {}
      const cached = Math.max(sum(u.inputTokensDetails, 'cached_tokens'),
        first(r.cache_read_input_tokens, r.prompt_tokens_details?.cached_tokens, r.prompt_cache_hit_tokens))
      const write = first(r.cache_creation_input_tokens, r.prompt_cache_write_tokens)
      const fields = tokens(Math.max(count(u.inputTokens), count(r.prompt_tokens), cached + write),
        Math.max(count(u.outputTokens), count(r.completion_tokens)), cached, write,
        Math.max(sum(u.outputTokensDetails, 'reasoning_tokens'), count(r.completion_tokens_details?.reasoning_tokens)))
      if (fields.input || fields.output) {
        const prev = c.reading
        const attempt = Array.isArray(r.model_calls) && r.model_calls.at(-1)
        const duration = ms(attempt?.duration_ms)
        const latency = ms(attempt?.time_to_first_token_ms)
        let startMs = prev ? prev.startMs : c.startMs
        let firstMs = prev?.firstMs ?? null
        if (!c.measured && duration) {
          startMs = t - duration
          firstMs = latency && latency <= duration ? startMs + latency : null
          c.measured = true
        }
        const name = str(data.model).replace(/^[\s\x1c-\x1f\x85]+|[\s\x1c-\x1f\x85]+$/g, '') || str(data.requestModelId).trim()
        const custom = /^custom(?:-local)?:/i
        this.agent.model = tag(name.replace(custom, '')) || prev?.model || ''
        this.emit(c, Math.max(prev?.endMs ?? t, t), { ...maxima(fields, prev), startMs, firstMs,
          provider: custom.test(name) ? 'custom' : prev?.provider })
        if (!prev) this.start = null
      }
      for (const [id, key] of this.open) if (key !== c.key) this.open.delete(id)
      if (type === 'model-usage') {
        this.open.clear()
        this.phase('idle')
      } else if (type === 'function_call') {
        if (typeof callId === 'string') this.open.set(callId, c.key)
        this.phase('tools', this.start)
      } else if (type === 'message' && !this.open.size) {
        if (data.agent === 'compact') this.phase('generating', t)
        else this.phase('idle')
      }
    }
  }
}
