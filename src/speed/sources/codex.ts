// agent-speed METRICS §4.2, QUOTAS §3, EXECUTION-MODES (MIT, © 2026 zoefix).
import type { Quota } from '../types.ts'
import { count, list, object, project, Session, str, tag, timestamp, tokens } from './session.ts'
import type { Row } from './session.ts'

const fields = ['input_tokens', 'output_tokens', 'cached_input_tokens', 'cache_write_input_tokens',
  'reasoning_output_tokens', 'total_tokens']

function usage(u: Row) {
  return tokens(u.input_tokens, u.output_tokens, u.cached_input_tokens, u.cache_write_input_tokens, u.reasoning_output_tokens)
}

function failed(output: unknown): boolean {
  // Some rollouts serialize the input_text array itself as JSON. Don't retain tool text.
  if (typeof output === 'string' && output.trimStart().startsWith('[')) {
    try { output = JSON.parse(output) } catch { return false }
  }
  const raw = Array.isArray(output) ? list(output).find(x => x.type === 'input_text')?.text : output
  if (object(raw)) return Number.isInteger(raw.exit_code) && raw.exit_code !== 0
  const match = /^\s*\{[^}\n]*?"exit_code"\s*:\s*(-?\d+)\s*[,}]/.exec(str(raw))
  return !!match && Number(match[1]) !== 0
}

export class Codex extends Session {
  created?: number
  boundary = 0
  thread = ''
  agentPath = '/root'
  first: number | null = null
  modern = false
  total?: number[]
  selected = ''
  effort = ''

  limits(rates: Row, observedAt: number) {
    const { ledger } = this
    if ((rates.limit_id != null && rates.limit_id !== 'codex') || ledger.quotas[0]?.observedAt > observedAt) return
    const windows = new Map<number, Quota>()
    for (const w of [rates.primary, rates.secondary]) {
      if (!object(w) || !Number.isFinite(w.used_percent)) continue
      const minutes = Number.isFinite(w.window_minutes) && w.window_minutes > 0 ? Math.trunc(w.window_minutes) : 0
      if (!minutes) continue
      const kind = minutes >= 290 && minutes <= 310 ? 300 : minutes >= 10_000 && minutes <= 10_160 ? 10_080 : minutes
      if (windows.has(kind)) continue
      const resetsAt = Number.isFinite(w.resets_at) ? w.resets_at * 1000
        : Number.isFinite(w.resets_in_seconds) ? observedAt + w.resets_in_seconds * 1000 : null
      windows.set(kind, { source: 'codex', account: ledger.account || 'local', minutes: kind, observedAt, resetsAt,
        percent: Math.max(0, Math.min(w.used_percent, 100)) })
    }
    if (windows.size) ledger.quotas = [...windows.values()].sort((a, b) => a.minutes - b.minutes)
  }

  read(row: Row) {
    const { type, payload: p, ordinal } = row
    const t = timestamp(row.timestamp)
    if (t === null || !object(p)) return
    if (type === 'session_meta') {
      if (this.created != null) return
      this.created = t
      if (Number.isInteger(p.subagent_history_start_ordinal) && p.subagent_history_start_ordinal > 0 &&
        p.subagent_history_start_ordinal < 2 ** 63) this.boundary = p.subagent_history_start_ordinal
      this.thread = str(p.id)
      this.identify(this.thread, p.parent_thread_id ?? p.source?.subagent?.thread_spawn?.parent_thread_id)
      this.agentPath = str(p.agent_path) || '/root'
      this.agent.project = project(p.cwd)
      this.provider = tag(p.model_provider)
      this.touch(t)
      return
    }
    if ((this.created != null && t < this.created - 2000) ||
      (Number.isInteger(ordinal) && ordinal >= 0 && ordinal < this.boundary)) return
    this.touch(t)
    const kind = str(p.type)
    if (type === 'turn_context') {
      this.agent.model = tag(p.model) || this.agent.model
      this.agent.project = project(p.cwd) || this.agent.project
      this.effort = tag(p.effort ?? p.collaboration_mode?.settings?.reasoning_effort)
      this.agent.effort = this.effort || this.selected
    } else if (type === 'response_item') {
      if (kind === 'function_call' || kind === 'custom_tool_call') {
        if (str(p.name)) this.call(p.call_id, t)
      } else if (kind.endsWith('_output')) {
        if (this.calls.has(p.call_id)) this.result(p.call_id, t, failed(p.output))
      }
      if (kind === 'reasoning' || kind.endsWith('_call') || (kind === 'message' && p.role === 'assistant')) {
        this.first ??= t
        this.agent.phase = 'generating'
        this.agent.inFlightStartMs = this.start ?? this.first
      } else if (this.first === null) {
        if (kind.endsWith('_output') || (kind === 'message' && ['user', 'developer', 'system'].includes(p.role))) {
          this.phase('generating', t)
        } else if (kind === 'agent_message' && p.recipient === this.agentPath) this.start = t
      }
    } else if (type === 'token_usage_record') {
      this.modern = true
      if (!object(p.usage)) return
      const thread = str(p.thread_id) || this.thread || this.owner
      if (!this.thread) this.identify(thread)
      const c = this.claim(str(p.response_id) || 'modern:' + thread + ':' + t)
      if (!c || c.reading) return
      this.agent.model = tag(p.model) || this.agent.model
      this.emit(c, t, { ...usage(p.usage), firstMs: this.first })
      this.first = null
      this.phase('tools', t)
    } else if (type === 'event_msg') {
      if (kind === 'thread_settings_applied' && object(p.thread_settings)) {
        const settings = p.thread_settings
        if ('reasoning_effort' in settings) this.selected = tag(settings.reasoning_effort)
        this.agent.model = tag(settings.model) || this.agent.model
        this.agent.effort = this.effort || this.selected
      } else if (kind === 'task_complete' || kind === 'turn_aborted') {
        this.first = null
        this.phase('idle')
      } else if ((kind === 'task_started' || kind === 'user_message') && this.first === null) {
        this.phase('generating', t)
      } else if (kind === 'token_count') {
        if (object(p.rate_limits)) this.limits(p.rate_limits, t)
        if (this.modern) {
          if (this.first !== null) {
            this.first = null
            this.phase('tools', t)
          }
          return
        }
        const total = p.info?.total_token_usage
        const last = p.info?.last_token_usage
        if (!object(total) && !object(last)) return
        let sample = object(last) ? last : total
        let id = String(t)
        if (object(total)) {
          const values = fields.map(k => count(total[k]))
          if (total.total_tokens == null) values[5] = values[0] + values[1]
          if (this.total) {
            const prev = this.total
            const delta = values.map((v, i) => v - prev[i])
            if (!delta[5]) return
            if (delta.every(v => v >= 0)) sample = Object.fromEntries(fields.map((k, i) => [k, delta[i]]))
          }
          this.total = values
          id = String(values[5])
        }
        const c = this.claim('legacy:' + (this.thread || this.owner) + ':' + id)
        if (!c || c.reading) return
        this.emit(c, t, { ...usage(sample), firstMs: this.first })
        this.first = null
        this.phase('tools', t)
      }
    }
  }
}
