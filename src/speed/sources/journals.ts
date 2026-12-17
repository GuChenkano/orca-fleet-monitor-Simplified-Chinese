// Format adapters from agent-speed METRICS §§4.3, 4.6–7, 4.11–14, 4.22 (MIT, © 2026 zoefix).
import { basename, dirname } from 'node:path'
import { count, list, ms, object, project, Session, str, tag, timestamp, tokens } from './session.ts'
import type { Row } from './session.ts'

export class DeepSeek extends Session {
  created?: number

  read(row: Row) {
    if (row.type === 'snapshot') {
      if (object(row.header)) this.read({ ...row.header, type: 'session' })
      for (const r of list(row.records)) this.read(r)
      return
    }
    if (row.type === 'event') row = row.event ?? {}
    const { type, data: d } = row
    if (type === 'session') {
      if (this.created != null) return
      this.created = ms(row.createdAt) ?? 0
      this.agent.project = project(row.cwd)
      this.identify(row.id, row.parentSession)
      this.touch(this.created)
      return
    }
    const t = ms(row.time)
    if (!t || (this.created && t < this.created - 2000)) return
    this.touch(t)
    if (type === 'request/header') {
      const config = d?.header?.config
      this.agent.model = tag(config?.model) || this.agent.model
      this.agent.effort = tag(config?.reasoningEffort)
      this.provider = tag(config?.provider)
    } else if (type === 'step/start') this.phase('generating', t)
    else if (type === 'turn/end') this.phase('idle')
    else if (type === 'assistant/message') {
      const m = d?.message
      const c = this.claim(str(m?.id) || this.agent.id + ':' + row.seq)
      if (!c || c.reading) return
      const u = d?.usage
      this.agent.model = tag(m?.source?.model) || this.agent.model
      if (object(u)) this.emit(c, t, {
        ...tokens(count(u.inputTokens) + count(u.cacheReadTokens) + count(u.cacheWriteTokens),
          u.outputTokens, u.cacheReadTokens, u.cacheWriteTokens),
        provider: tag(m?.source?.provider) || this.provider || undefined,
      })
      this.phase(list(m?.content).some(b => b.type === 'tool-call') ? 'tools' : 'idle')
    }
  }
}

export class Gemini extends Session {
  marker = ''
  tools = new Set<string>()

  read(row: Row, checkpoint = false) {
    if (typeof row.$rewindTo === 'string') return this.phase('idle')
    if (object(row.$patch)) {
      if (Array.isArray(row.$patch.removeIds) && row.$patch.removeIds.includes(this.marker)) this.phase('idle')
      return
    }
    const id = str(row.id)
    if (!id) {
      const meta = row.$set ?? row
      const parent = basename(dirname(this.owner))
      if (str(meta.sessionId)) this.identify(meta.sessionId, parent !== 'chats' ? parent : '')
      for (const x of [meta.startTime, meta.lastUpdated]) this.touch(timestamp(x) ?? -Infinity)
      if (row.$set && str(meta.summary)) this.phase('idle')
      if (Array.isArray(meta.messages)) {
        const messages = list(meta.messages)
        for (const m of messages) if (str(m.id) && (!row.$set || m.type === 'gemini')) this.read(m, !!row.$set)
        if (row.$set && !messages.some(m => m.id === this.marker)) this.phase('idle')
      }
      return
    }
    const t = timestamp(row.timestamp)
    if (t === null) return
    const tools = list(row.toolCalls)
    if (!checkpoint) {
      this.touch(t)
      for (const r of [...tools, ...list(row.thoughts)]) this.touch(timestamp(r.timestamp) ?? -Infinity)
    }
    if (row.type === 'user') {
      this.marker = id
      this.phase('generating', t)
    } else if (row.type === 'error' || (row.type === 'info' && row.content === 'Request cancelled.')) this.phase('idle')
    else if (row.type === 'gemini') {
      const c = this.claim(id)
      if (!c) return
      const prev = c.reading
      const u = row.tokens
      if (object(u)) {
        const startMs = prev ? prev.startMs : checkpoint || tools.some(x => (timestamp(x.timestamp) ?? Infinity) <= t) ? null : this.start
        this.agent.model = tag(row.model) || prev?.model || ''
        this.emit(c, Math.max(prev?.endMs ?? t, t), {
          ...tokens(count(u.input) + count(u.tool), count(u.output) + count(u.thoughts), u.cached, 0, u.thoughts), startMs,
        })
        if ((!prev || this.owner.endsWith('.json')) && !checkpoint) {
          const parts = list(row.content)
          const visible = str(row.content).trim() || parts.some(p => !p.thought && str(p.text).trim())
          this.phase(!visible || parts.some(p => p.functionCall) ? 'tools' : 'idle')
          this.marker = ''
        }
      }
      if (checkpoint) return
      const fresh = tools.filter(x => str(x.id) && !this.tools.has(x.id))
      if (!fresh.length) return
      for (const x of fresh) this.tools.add(x.id)
      if (fresh.some(x => x.name === 'complete_task' && x.status === 'success') || fresh.every(x => x.status === 'cancelled')) {
        this.phase('idle')
      } else {
        this.marker = id
        this.phase('generating', fresh.reduce((v, x) => Math.max(v, timestamp(x.timestamp) ?? t), -Infinity))
      }
    }
  }
}

export class Pi extends Session {
  created?: number
  pending = new Set<string>()
  delegated = false
  mirror = false

  read(row: Row) {
    const { type, id, message: m } = row
    const t = timestamp(row.timestamp)
    const source = this.agent.source
    const omp = source === 'omp'
    const claw = source === 'openclaw'
    if (type === 'session') {
      if (this.created != null) return
      this.created = source === 'commandCode' && row.version !== 3 ? Infinity : t ?? 0
      if (this.created === Infinity) return
      this.agent.project = project(row.cwd)
      if (t !== null) this.touch(t)
      return
    }
    if (this.created == null || !str(id) || t === null || t < this.created - 2000 || type === 'title') return
    this.touch(t)
    if (type === 'thinking_level_change') this.agent.effort = tag(row.thinkingLevel)
    if (source === 'commandCode') return this.command(row, t)
    if (omp && type === 'custom' && row.customType === 'session_exit') {
      this.pending.clear()
      this.phase('idle')
    }
    const role = type === 'message' ? m?.role : ''
    if (role === 'user' || role === 'developer') {
      this.pending.clear()
      this.phase('generating', t)
    }
    if (role === 'toolResult') {
      this.pending.delete(m.toolCallId)
      this.result(m.toolCallId, t, m.isError === true)
      if (omp && m.toolName === 'yield' && m.isError !== true) this.phase('idle')
      else if (this.agent.phase === 'tools' && !this.pending.size) this.phase('generating', t)
    }
    const assistant = role === 'assistant'
    const side = (omp && type === 'model_usage') || (source === 'pi' && type === 'usage')
    if (!assistant && !side && !(source === 'pi' && (role === 'toolResult' || ['compaction', 'branch_summary'].includes(type)))) return
    const item = assistant || role === 'toolResult' ? m : row
    const u = item.usage
    if (!object(u) || ((assistant || side) && (!str(item.model) || !str(item.provider) || ((assistant || omp) && !str(item.api))))) return
    const start = assistant ? ms(item.timestamp) : null
    const c = this.claim(id + ':' + (start ?? t))
    if (!c) return
    const duration = omp ? item.duration : item.durationMs
    const end = !claw && start && Number.isFinite(duration) && duration >= 0 ? start + Math.trunc(duration)
      : (omp && assistant && ms(item.completedAt)) || t
    const stop = str(item.stopReason)
    const failed = !stop || ['error', 'aborted', 'pending', 'deferred'].includes(stop)
    const mirror = claw && (this.mirror || str(item.__openclaw?.mirrorOrigin) ||
      (item.api === 'cli' && item.provider === 'claude-cli') || str(item.provider).startsWith('acp-'))
    const fields = tokens(count(u.input) + count(u.cacheRead) + count(u.cacheWrite), u.output, u.cacheRead, u.cacheWrite,
      source === 'pi' ? u.reasoning : u.reasoningTokens, omp ? 0 : u.cacheWrite1h)
    if (!mirror && (fields.input || fields.output) && (!claw || u.usageReport?.state !== 'unavailable')) {
      const model = assistant || side ? tag(item.model) : ''
      this.emit(c, end, { ...fields, model, provider: tag(item.provider) || undefined,
        startMs: failed || this.delegated || (claw && item.api === 'cli') ? null : start })
      if (assistant) {
        this.agent.model = model
        this.agent.effort = tag(item.thinkingLevel) || this.agent.effort
      }
    }
    if (!assistant) return
    if (!mirror) this.blocks(m.content, t)
    this.pending.clear()
    if (!failed) for (const b of list(m.content)) if (b.type === 'toolCall' && str(b.id)) this.pending.add(b.id)
    if (this.delegated) this.phase('idle')
    else if (this.pending.size) this.phase('tools')
    else if (omp && stop === 'stop' && m.stopDetails?.type === 'pause_turn') this.phase('generating', end)
    else this.phase('idle')
  }

  command(row: Row, t: number) {
    const m = row.message
    if (row.type === 'effort_change') this.agent.effort = tag(row.effort)
    if (row.type !== 'message' || !m) return
    const created = ms(m.meta?.createdAt)
    if (m.role === 'user') {
      this.blocks(m.content, t)
      if (list(m.content).some(x => x.type === 'tool_result')) this.phase('generating', t)
      else if (!created) this.phase('idle')
      else this.start = created
    } else if (m.role === 'assistant') {
      const c = this.claim(row.id + ':' + t)
      if (!c) return
      const end = created || t
      this.blocks(m.content, end)
      const u = row.usage
      this.agent.effort = tag(row.effort) || this.agent.effort
      if (object(u)) {
        const fields = tokens(Math.max(count(u.inputTokens), count(u.cacheReadTokens) + count(u.cacheWriteTokens)),
          u.outputTokens, u.cacheReadTokens, u.cacheWriteTokens, 0, u.cacheWriteTokens1h)
        if (fields.input || fields.output) {
          this.agent.model = tag(row.model) || this.agent.model
          this.emit(c, end, { ...fields, model: tag(row.model) })
        }
      }
      this.phase(list(m.content).some(x => x.type === 'tool_use') ? 'tools' : 'idle')
    }
  }
}

export class Kimi extends Session {
  read(row: Row) {
    const t = ms(row.time)
    if (t === null) return
    this.touch(t)
    const { type, event, message } = row
    if (type === 'config.update') this.agent.project = project(row.environmentDisclosure?.cwd) || this.agent.project
    if (['llm.request', 'config.update', 'profile.bind'].includes(type)) {
      this.agent.effort = tag(row.thinkingEffort ?? row.thinkingLevel) || this.agent.effort
      this.agent.model = tag(row.model) || this.agent.model
      this.provider = tag(row.provider) || this.provider
    }
    if (type === 'turn.prompt' || type === 'llm.request') this.phase('generating', t)
    else if (type === 'turn.ended' || type === 'turn.cancelled') this.phase('idle')
    else {
      let m: Row
      let meta: Row
      if (type === 'context.append_loop_event' && event?.type === 'step.end') {
        m = meta = event
      } else if (['context.append_message', 'agent.message.appended', 'human.agent.message.appended'].includes(type)) {
        m = message?.message ?? message
        if (m?.role !== 'assistant' || m.partial === true) return
        meta = message.meta ?? m
      } else return
      const u = m.usage ?? meta.usage
      const c = this.claim(meta.messageId ?? m.id ?? meta.uuid)
      if (!c || !object(u)) return
      const timing = m.llmTiming ?? meta
      const duration = count(timing.llmFirstTokenLatencyMs) + count(timing.llmStreamDurationMs)
      this.agent.model = tag(meta.model?.model) || this.agent.model
      this.provider = tag(meta.model?.provider) || this.provider
      this.emit(c, t, { ...tokens(count(u.inputOther) + count(u.inputCacheRead) + count(u.inputCacheCreation),
        u.output, u.inputCacheRead, u.inputCacheCreation), startMs: c.startMs ?? (duration ? t - duration : null) })
      this.phase(m.finishReason === 'tool_calls' || list(m.toolCalls).length ? 'tools' : 'idle')
    }
  }
}

export class Grok extends Session {
  ready = false

  summary(row: Row) {
    this.ready = true
    this.identify(row.info?.id, ['subagent', 'subagent_fork'].includes(row.session_kind) ? row.parent_session_id : null)
    this.agent.model = tag(row.current_model_id)
    this.agent.project = project(row.info?.cwd)
    this.agent.effort = tag(row.reasoning_effort)
  }

  read(row: Row) {
    const { update: event, _meta: meta } = row.params ?? {}
    const t = ms(meta?.agentTimestampMs) ?? (ms(row.timestamp) ? Math.trunc(row.timestamp * 1000) : null)
    if (t === null || !event) return
    this.touch(t)
    const kind = event.sessionUpdate
    if (['user_message_chunk', 'agent_message_chunk', 'agent_thought_chunk', 'response_started'].includes(kind)) {
      if (this.agent.phase !== 'generating') this.phase('generating', t)
    } else if (kind === 'tool_call' || kind === 'tool_call_update') {
      if (['completed', 'failed'].includes(event.status)) this.phase('generating', t)
      else this.phase('tools')
    } else if (['turn_completed', 'turn_failed', 'turn_cancelled'].includes(kind)) this.phase('idle')
    if (kind !== 'turn_completed' || !this.ready || this.agent.parentId || !object(event.usage)) return
    const id = str(event.prompt_id) || str(meta?.eventId)
    if (!id) return
    const buckets = event.usage.modelUsage
    const usage = object(buckets) && Object.keys(buckets).length ? buckets : { [this.agent.model]: event.usage.totals ?? event.usage }
    for (const [name, u] of Object.entries(usage)) {
      if (!object(u)) continue
      const c = this.claim(id + ':' + name)
      if (!c) continue
      const dur = ms(u.apiDurationMs)
      const reasoning = count(u.reasoningTokens)
      const out = count(u.outputTokens)
      this.emit(c, t, { ...tokens(u.inputTokens, out + (reasoning > out ? reasoning : 0), u.cachedReadTokens, u.cacheCreationTokens, reasoning),
        startMs: dur && dur <= 900_000 ? t - dur : null, model: tag(name), requestCount: Math.min(100_000, count(u.modelCalls) || 1) })
    }
  }
}
