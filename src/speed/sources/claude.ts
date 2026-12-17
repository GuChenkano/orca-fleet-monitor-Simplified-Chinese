// Claude Code / Desktop and Qoder CLI, agent-speed METRICS §§4.1, 4.19 (MIT, © 2026 zoefix).
import { basename, dirname } from 'node:path'
import { count, list, maxima, project, Session, str, tag, timestamp, tokens } from './session.ts'
import type { Ledger, Row } from './session.ts'

export class Claude extends Session {
  classified = false
  precise = false
  ended = -Infinity
  ultra = false
  workflow = false
  effort = ''

  constructor(ledger: Ledger, source: string, path: string) {
    super(ledger, source, path)
    this.classified = source === 'qoderCli'
    this.link()
  }

  link() {
    const dir = dirname(this.owner)
    if (basename(dir) === 'subagents') this.identify('', dirname(dir) + '.jsonl')
  }

  read(row: Row) {
    if (!this.classified && typeof row.entrypoint === 'string') {
      this.classified = true
      this.agent.source = row.entrypoint.startsWith('claude-desktop') ? 'claudeDesktop' : 'claudeCode'
      this.identify(this.owner)
      this.link()
    }
    const t = timestamp(row.timestamp)
    if (t === null) return
    this.touch(t)
    this.agent.project = project(row.cwd) || this.agent.project
    const qoder = this.agent.source === 'qoderCli'
    const m = row.message
    const content = m?.content
    const blocks = list(content)
    const interrupt = (v: unknown) => str(v).startsWith('[Request interrupted by user')
    if (row.type === 'api-request' && !qoder) {
      this.phase('generating', t)
      this.precise = true
      this.agent.model = tag(row.params?.model) || this.agent.model
    } else if (row.type === 'attachment' && !qoder) {
      const kind = row.attachment?.type
      if (kind === 'ultra_effort_enter' || kind === 'ultra_effort_exit') this.ultra = kind === 'ultra_effort_enter'
      if (kind === 'workflow_keyword_request') this.workflow = true
    } else if (row.type === 'user') {
      if (!qoder) this.blocks(content, t)
      if (row.isMeta !== true && (typeof content === 'string' || blocks.some(b => b.type === 'text'))) this.workflow = false
      if (row.toolEndsTurn === true || interrupt(content) || blocks.some(b => b.type === 'text' && interrupt(b.text))) {
        this.phase('idle')
        this.ended = t
        this.precise = false
      } else this.phase('generating', this.precise ? this.start : t)
    } else if (row.type === 'system' && row.subtype === 'api_error') {
      this.agent.inFlightStartMs = null
    } else if (row.type === 'assistant' && m) {
      if (m.model === '<synthetic>') {
        if (row.isApiErrorMessage === true) {
          this.phase('idle')
          this.precise = false
          this.ended = t
        }
        return
      }
      const c = this.claim(str(m.id) || (!qoder && str(row.requestId)) || row.uuid)
      if (!c) return
      const prev = c.reading
      const replay = !qoder && prev && t <= prev.endMs && (prev.final || prev.endMs <= this.ended)
      if (!prev) {
        this.start = null
        this.precise = false
      }
      const u = m.usage ?? {}
      const cache = count(u.cache_creation_input_tokens) + count(u.cache_read_input_tokens)
      const input = count(u.input_tokens)
      const usage = maxima(tokens(qoder && input >= cache ? input : input + cache, u.output_tokens,
        u.cache_read_input_tokens, u.cache_creation_input_tokens, u.output_tokens_details?.thinking_tokens,
        u.cache_creation?.ephemeral_1h_input_tokens), prev)
      this.agent.model = tag(m.model) || prev?.model || this.agent.model
      const reason = m.stop_reason
      if (!qoder || usage.input || usage.output) {
        this.emit(c, Math.max(prev?.endMs ?? t, t), {
          ...usage, firstMs: qoder ? null : Math.min(prev?.firstMs ?? t, t),
          final: prev?.final === true || reason != null, fast: !qoder && (prev?.fast === true || u.speed === 'fast'),
        })
      }
      if (!qoder) {
        this.blocks(content, t)
        this.effort = tag(row.perTurnEffort) || tag(row.effort) || tag(row.params?.output_config?.effort)
      }
      if (!replay) {
        if (reason === 'tool_use' || (reason == null && blocks.some(b => b.type === 'tool_use'))) this.phase('tools')
        else if (reason == null || reason === 'pause_turn') this.phase('generating', c.startMs ?? t)
        else this.phase('idle')
      }
    }
    this.agent.effort = this.ultra || this.workflow ? 'ultracode' : this.effort
  }
}
