// Factory Droid: the transcript times calls, the session sidecar counts tokens.
// Allocation follows agent-speed METRICS §4.16 (MIT, © 2026 zoefix).
import { basename, dirname, join } from 'node:path'
import { document } from './discovery.ts'
import { count, list, object, project, Session, str, tag, timestamp, tokens } from './session.ts'
import type { Row } from './session.ts'

const counters = ['inputTokens', 'cacheCreationTokens', 'cacheReadTokens', 'outputTokens', 'thinkingTokens']
const validId = (x: unknown) => /^[\w-]{1,128}$/.test(str(x)) ? str(x) : ''

export class Droid extends Session {
  header = false
  parent = ''
  offset = 0
  context = 0
  high = counters.map(() => 0)
  pending = counters.map(() => 0)
  open = new Map<string, { input: number; output: number; time: number; model: string }>()

  read(row: Row, length: number) {
    const position = this.offset
    this.offset += length + 1
    if (row.type === 'session_start' && !this.header) {
      this.header = true
      this.agent.project = project(row.cwd)
      this.parent = validId(row.parent)
      const parent = validId(row.callingSessionId)
      this.identify(basename(this.owner, '.jsonl'), parent)
    }
    if (row.type === 'agent_turn_outcome') this.phase('idle')
    const t = timestamp(row.timestamp)
    if (t == null) return
    this.touch(t)
    if (row.type === 'compaction_state') {
      this.context = position
      if (this.agent.phase === 'generating') this.phase('generating', t)
    }
    if (row.type !== 'message') return
    const m = row.message
    if (m?.role === 'user' && m.visibility !== 'user_only') {
      this.blocks(m.content, t)
      this.phase('generating', t)
    } else if (m?.role === 'assistant' && !this.open.has(row.id)) {
      const c = this.claim(row.id)
      if (!c || c.reading) return
      this.agent.model = tag(m.modelId)
      this.agent.effort = tag(m.reasoningEffort)
      this.blocks(m.content, t)
      this.open.set(row.id, { input: Math.min(8388608, 65536 + position - this.context),
        output: Math.min(8388608, length), time: t, model: this.agent.model })
      this.phase(list(m.content).some(b => b.type === 'tool_use') ? 'tools' : 'idle')
    }
  }

  async allocate(signal?: AbortSignal) {
    const doc = await document(this.owner.replace(/\.jsonl$/, '.settings.json'), undefined, signal)
    if (!doc) return
    const fallback = tag(doc.effectiveFactoryRouterModel?.modelId) || (str(doc.model).toLowerCase() === 'auto' ? '' : tag(doc.model))
    this.agent.model ||= fallback
    if (object(doc.tokenUsage)) {
      const parent = this.parent && await document(join(dirname(this.owner), this.parent + '.settings.json'), undefined, signal)
      if (signal?.aborted) return
      const own = counters.map(k => Math.max(0, count(doc.tokenUsage[k]) - (parent ? count(parent.tokenUsage?.[k]) : 0)))
      own[4] = Math.min(own[4], own[3])
      own.forEach((n, i) => {
        this.pending[i] += Math.max(0, n - this.high[i])
        this.high[i] = Math.max(n, this.high[i])
      })
    }
    if (!this.pending.some(Boolean) || !this.open.size) return
    const calls = Array.from(this.open)
    const shares = this.pending.map((total, i) => {
      const weights = calls.map(([, c]) => BigInt(i < 3 ? c.input : c.output))
      const sum = weights.reduce((n, w) => n + w)
      const parts = weights.map(w => Number(BigInt(total) * w / sum))
      const left = total - parts.reduce((n, p) => n + p)
      const rank = weights.map((w, index) => ({ index, remainder: BigInt(total) * w % sum }))
        .sort((a, b) => Number(b.remainder - a.remainder))
      for (let j = 0; j < left; j++) parts[rank[j].index]++
      return parts
    })
    calls.forEach(([id, call], i) => {
      const [input, write, read, output, reasoning] = shares.map(row => row[i])
      const model = call.model || fallback
      const c = this.claim(id)!
      this.emit(c, call.time, { ...tokens(input + write + read, output, read, write, reasoning),
        model, provider: /^custom:/i.test(model) ? 'custom' : undefined })
    })
    this.pending.fill(0)
    this.open.clear()
  }
}
