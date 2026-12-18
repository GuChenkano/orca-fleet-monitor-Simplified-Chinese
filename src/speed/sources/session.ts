// Log formats and normalization follow agent-speed METRICS §§3–5, 6.10.
// Copyright (c) 2026 zoefix, MIT. Only metric fields leave the parser.
import { createHash } from 'node:crypto'
import type { Action, Agent, Phase, Quota, Reading } from '../types.ts'

// Each format adapter is a boundary for untrusted JSON. Never spread a log object into a metric.
export type Row = Record<string, any>
export const object = (x: unknown): x is Row => x != null && typeof x === 'object' && !Array.isArray(x)
export const list = (x: unknown): Row[] => Array.isArray(x) ? x.filter(object) : []
export const str = (x: unknown) => typeof x === 'string' ? x : ''
export const count = (x: unknown) => typeof x === 'number' ? Math.min(1e12, Math.max(0, Math.trunc(x))) : 0
export const ms = (x: unknown) => typeof x === 'number' && Number.isFinite(x) && x > 0 ? Math.trunc(x) : null
export const project = (x: unknown) => str(x).trim().split(/[/\\]/).filter(Boolean).at(-1)?.replace(/[\p{Cc}]/gu, '').slice(0, 128) ?? ''
export const hash = (x: string | Uint8Array) => createHash('sha256').update(x).digest('hex').slice(0, 32)

export function effort(value: unknown) {
  const s = str(value).toLowerCase()
  if (!/^[a-z0-9_-]{1,32}$/.test(s) || ['auto', 'default', 'inherit', 'inherited', 'unknown', 'thinking_level_unspecified'].includes(s)) return ''
  if (s === 'none' || s === 'disabled') return 'off'
  return s === 'enabled' ? 'on' : s
}

export function tag(x: unknown): string {
  const s = str(x).trim()
  return /^[\p{L}\d][\p{L}\d.:_@+/ ()\[\]-]{0,159}$/u.test(s) && !/(?:^sk-|:\/\/|^[a-z]:\/|\/.*\/)/i.test(s) ? s : ''
}

export function timestamp(x: unknown): number | null {
  if (typeof x !== 'string' || x.length > 64 ||
    !/^\d{4}-\d\d-\d\d[Tt ](?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:[Zz]|[+-](?:[01]\d|2[0-3]):?[0-5]\d)$/.test(x)) return null
  const t = Date.parse(x)
  if (!Number.isFinite(t)) return null
  // Date.parse accepts e.g. February 30 and silently moves it to March.
  if (+x.slice(8, 10) > 28 && new Date(x.slice(0, 10)).getUTCDate() !== +x.slice(8, 10)) return null
  return t
}

export type Tokens = Pick<Reading, 'input' | 'output' | 'cachedInput' | 'cacheWriteInput' | 'cacheWrite1hInput' | 'reasoning'>

export function tokens(input: unknown, output: unknown, read?: unknown, write?: unknown, reasoning?: unknown, hour?: unknown): Tokens {
  return { input: count(input), output: count(output), cachedInput: count(read), cacheWriteInput: count(write),
    cacheWrite1hInput: Math.min(count(write), count(hour)), reasoning: count(reasoning) }
}

export function maxima(a: Tokens, b?: Tokens): Tokens {
  if (!b) return a
  for (const k of Object.keys(a) as (keyof Tokens)[]) a[k] = Math.max(a[k] ?? 0, b[k] ?? 0)
  return a
}

type Claim = { key: string; owner: string; reading?: Reading; startMs: number | null; measured?: boolean }
type Sample = Tokens & Partial<Pick<Reading, 'startMs' | 'firstMs' | 'model' | 'provider' | 'fast' | 'final' | 'requestCount'>>

export class Ledger {
  seen = new Map<string, Claim>()
  fifo: string[] = []
  oldest = 0
  stores = new Map<string, string>()
  changed = new Map<string, Reading>()
  agents = new Map<string, Agent>()
  quotas: Quota[] = []
  warnings = new Set<string>()
  // 只把解析器实际识别的会话算作来源。扫描器按文件比较此计数，不重读全文。
  observations = 0
  account = ''
  sources?: string[]
  cutoff = 0

  observe(agent: Agent) {
    if (this.sources?.length && !this.sources.includes(agent.source)) return
    if (Number.isFinite(agent.lastLineMs)) this.observations++
    const last = this.agents.get(agent.id)
    if (agent.lastLineMs >= this.cutoff && (!last || last.lastLineMs < agent.lastLineMs)) this.agents.set(agent.id, agent)
  }
}

export class Session {
  ledger: Ledger
  owner: string
  agent: Agent
  start: number | null = null
  provider = ''
  calls = new Map<string, { callMs: number; result?: Action }>()

  constructor(ledger: Ledger, source: string, owner: string) {
    this.ledger = ledger
    this.owner = owner
    this.agent = { id: hash(source + ':' + owner), source, project: '', model: '', lastLineMs: -Infinity,
      phase: 'idle', inFlightStartMs: null, account: ledger.account || undefined }
  }

  identify(id: unknown, parent?: unknown) {
    const prefix = this.agent.source + ':'
    if (str(id)) this.agent.id = hash(prefix + id)
    if (str(parent)) this.agent.parentId = hash(prefix + parent)
  }

  touch(t: number) {
    this.agent.lastLineMs = Math.max(this.agent.lastLineMs, t)
  }

  phase(phase: Phase, since: number | null = null) {
    this.agent.phase = phase
    this.agent.inFlightStartMs = phase === 'generating' ? since : null
    this.start = since
  }

  call(id: unknown, time: number) {
    if (typeof id !== 'string' || !id || this.calls.has(id)) return
    if (this.calls.size === 64) this.calls.delete(this.calls.keys().next().value!)
    this.calls.set(id, { callMs: time })
  }

  result(id: unknown, resultMs: number, failed: boolean) {
    const call = this.calls.get(str(id))
    if (!call || call.result) return
    call.result = { callMs: call.callMs, resultMs, failed }
    this.agent.actions = Array.from(this.calls.values()).flatMap(x => x.result ?? [])
  }

  blocks(body: unknown, t: number) {
    for (const b of list(body)) {
      if (b.type === 'tool_use' && str(b.name)) this.call(b.id, t)
      if (b.type === 'tool_result') this.result(b.tool_use_id, t, b.is_error === true)
      if (b.type === 'toolCall' && str(b.name)) this.call(b.id, t)
    }
  }

  // One owner across copies. Keep only the bounded merge window and this scan's final revisions.
  claim(id: unknown): Claim | undefined {
    if (!str(id)) return
    const source = this.agent.source
    if (this.ledger.sources?.length && !this.ledger.sources.includes(source)) return
    const family = source === 'claudeDesktop' ? 'claudeCode'
      : ['codebuddyCode', 'workbuddyAi'].includes(source) ? 'workbuddy' : source
    const key = hash(family + ':' + id)
    const seen = this.ledger.seen
    const old = seen.get(key)
    if (old) return old.owner === this.owner ? old : undefined
    const { fifo, oldest } = this.ledger
    if (fifo.length < 65_536) fifo.push(key)
    else {
      seen.delete(fifo[oldest])
      fifo[oldest] = key
      this.ledger.oldest = (oldest + 1) % fifo.length
    }
    const item = { key, owner: this.owner, startMs: this.start }
    seen.set(key, item)
    return item
  }

  emit(c: Claim, endMs: number, fields: Sample) {
    const a = this.agent
    const next: Reading = {
      key: c.key, agentId: a.id, source: a.source, project: a.project, model: a.model,
      startMs: c.startMs, endMs, firstMs: null, final: true, provider: this.provider || undefined,
      fast: false, requestCount: 1, account: a.account, ...fields,
    }
    const prev = c.reading
    if (prev && (Object.keys(next) as (keyof Reading)[]).every(k => next[k] === prev[k])) return
    c.reading = next
    this.ledger.changed.set(c.key, next)
  }
}
