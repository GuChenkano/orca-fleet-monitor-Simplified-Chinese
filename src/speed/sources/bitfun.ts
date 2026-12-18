// OpenBitFun ledger and accepted-round timing. agent-speed METRICS §4.21 (MIT, © 2026 zoefix).
import { join } from 'node:path'
import { document, entries, type DefaultPaths } from './discovery.ts'
import { count, list, ms, project, Session, str, tag, timestamp, tokens } from './session.ts'
import type { Ledger, Row } from './session.ts'

export class BitFun {
  ledger: Ledger
  homes: string[]
  folders?: Map<string, string>
  private paths?: DefaultPaths

  constructor(ledger: Ledger, homes: string[] = [], paths?: DefaultPaths) {
    this.paths = paths
    this.ledger = ledger
    this.homes = homes
  }

  async read(path: string, doc: Row, signal?: AbortSignal) {
    const groups = new Map<string, Row[]>()
    for (const record of list(doc.records)) {
      const id = str(record.session_id)
      if (!id.trim()) continue
      if (!groups.has(id)) groups.set(id, [])
      groups.get(id)!.push(record)
    }
    // Build one directory index per discovery pass, shared across all ledger days.
    const folders = this.folders ?? new Map<string, string>()
    if (!this.folders) for (const home of this.homes) {
      const root = join(home, 'projects')
      for (const dir of await entries(root, signal, this.paths)) {
        if (signal?.aborted) return
        if (!dir.isDirectory()) continue
        const base = join(root, dir.name, 'sessions')
        for (const session of await entries(base, signal, this.paths)) {
          if (session.isDirectory() && !folders.has(session.name)) {
            folders.set(session.name, join(base, session.name))
          }
        }
      }
    }
    if (signal?.aborted) return
    this.folders = folders
    for (const [id, records] of groups) {
      const s = new Session(this.ledger, 'openbitfun', path + '#' + id)
      const sessionDir = folders.get(id)
      const dir = sessionDir && (!this.paths || await this.paths.allows(sessionDir)) ? sessionDir : undefined
      const meta = dir && await document(join(dir, 'metadata.json'), 16 << 20, signal)
      const info = meta && meta.sessionId === id ? meta : {}
      const child = info.sessionKind === 'subagent' || info.relationship?.kind === 'subagent'
      s.identify(id, child && info.relationship?.parentSessionId)
      s.agent.project = project(info.workspacePath)
      const last = info.lastTurn
      const usage = info.currentContextUsage
      s.touch(ms(info.lastActiveAt) ?? -Infinity)
      const wanted = new Set(records.map(r => str(r.turn_id)))
      if (last) wanted.add(last.turnId)
      const turns = new Map<string, Row[]>()
      if (dir && (!meta || meta.sessionId === id)) {
        const folder = join(dir, 'turns')
        const names = (await entries(folder, signal, this.paths)).map(e => e.name).filter(x => /^turn-\d{4,}\.json$/.test(x))
          .sort((a, b) => Number(b.slice(5, -5)) - Number(a.slice(5, -5)))
        for (const name of names) {
          if (!wanted.size || signal?.aborted) break
          const turn = await document(join(folder, name), 64 << 20, signal)
          if (!turn || !wanted.delete(turn.turnId)) continue
          const rounds = list(turn.modelRounds)
          turns.set(turn.turnId, rounds.map(r => ({ id: r.id, count: r.attemptCount, latency: r.ttftMs,
            first: r.firstVisibleOutputMs, duration: r.streamDurationMs })))
          if (last?.turnId === turn.turnId && last.status === 'inprogress') {
            const r = rounds.at(-1)
            if (r && !['streaming', 'pending'].includes(r.status)) s.phase('tools')
            else s.phase('generating', ms(r?.startTime) ?? (usage?.turnId === turn.turnId ? ms(usage.timestamp) : null) ?? ms(turn.startTime))
          }
        }
      }
      if (signal?.aborted) return
      for (const r of records) {
        const ctx = r.token_details?.openbitfunModelRequest
        const request = ctx?.version === 1 && str(ctx.attemptId).trim() ? ctx : undefined
        const t = timestamp(request?.startedAt) ?? timestamp(r.timestamp)
        const input = count(r.input_tokens)
        const output = count(r.output_tokens)
        if (t == null || request?.usageKnown === false || !(input || output)) continue
        const c = s.claim(request?.attemptId || id + '@' + r.timestamp)
        if (!c || c.measured) continue
        const model = tag(request?.responseModel) || tag(request?.requestedModel) || tag(r.effective_model_name)
        const round = request && turns.get(r.turn_id)?.find(x => x.id === request.roundId && x.count === request.attemptIndex)
        let startMs = null
        let firstMs = null
        let endMs = t
        if (round && [round.latency, round.first, round.duration].every(Number.isFinite) &&
          round.first >= 0 && round.latency >= round.first && round.duration >= round.first) {
          startMs = t
          firstMs = t + Math.trunc(round.latency)
          endMs = firstMs - Math.trunc(round.first) + Math.trunc(round.duration)
          c.measured = true
        } else if (request?.outcome === 'completed' && usage?.source === 'model_request' && usage.turnId === r.turn_id &&
          usage.inputTokens === input && usage.outputTokens === output && ms(usage.timestamp) && usage.timestamp >= t) {
          startMs = t
          endMs = Math.trunc(usage.timestamp)
        }
        const read = Math.min(count(r.cached_tokens), input)
        s.agent.model = model || s.agent.model
        s.touch(endMs)
        s.emit(c, endMs, { ...tokens(input, output, read, Math.min(input - read, count(r.cache_write_tokens)),
          Math.min(count(r.token_details?.reasoningTokenCount), output)), model, startMs, firstMs })
      }
      this.ledger.observe(s.agent)
    }
  }
}
