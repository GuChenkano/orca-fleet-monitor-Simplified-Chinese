// Agent Speed METRICS 3, 6, 8 & 9, zoefix/agent-speed@19dc20fa, Copyright (c) 2026 zoefix (MIT).
import type { Agent, Batch, Frame } from './types.ts'
import { agentRows } from './engine/agents.ts'
import { createLedger } from './engine/daily.ts'
import { liveReadings, newestFirst, timed } from './engine/live.ts'
import type { Sample } from './engine/live.ts'
import { pricing } from './engine/pricing.ts'
import { createQuotaLedger } from './engine/quotas.ts'

const earliest = Date.parse('0001-01-03T00:00:00Z')
const latest = Date.parse('9999-12-29T23:59:59.999Z')

export function createEngine() {
  const ledger = createLedger()
  const quota = createQuotaLedger()
  // Keep full revisions for 65,536 keys (METRICS 3.4). After eviction retain only
  // the scanner's anonymous key so a late archive copy cannot inflate daily totals.
  const records = new Map<string, Sample | null>()
  const fifo: string[] = []
  let next = 0
  const recent = new Map<string, Sample>()
  let sorted: Sample[] | null = null
  let cutoff = -Infinity
  let agents = new Map<string, Agent>()

  let replaying = false
  let pendingSources: string[] | undefined
  function ingest(batch: Batch) {
    replaying = !!batch.replaying
    pendingSources = batch.pendingSources
    agents = new Map(batch.agents.map((a) => [a.id, a]))
    const incoming: Sample[] = []
    for (const r of batch.responses) {
      if (!(r.endMs >= earliest && r.endMs <= latest)) continue
      const old = records.get(r.key)
      if (old === null) continue
      if (old && (old.agentId !== r.agentId || old.source !== r.source)) continue
      const item = timed(r, pricing.costMicroUsd(r))
      item.account ??= agents.get(r.agentId)?.account
      if (old) {
        if (old.firstMs != null && (item.firstMs == null || old.firstMs < item.firstMs)) item.firstMs = old.firstMs
        ledger.change(old, -1)
        quota.change(old, -1)
      } else if (fifo.length < 65_536) {
        fifo.push(r.key)
      } else {
        records.set(fifo[next], null)
        fifo[next] = r.key
        next = (next + 1) % fifo.length
      }
      records.set(r.key, item)
      ledger.change(item, 1)
      quota.change(item, 1)
      incoming.push(item)
      if (r.endMs >= cutoff) {
        recent.set(r.key, item)
        sorted = null
      } else if (recent.delete(r.key)) sorted = null
    }
    quota.observe(batch.quotas, incoming)
    return incoming
  }

  function frame(now: number): Frame {
    ledger.activate(now, recent.values())
    cutoff = now - 30 * 60_000
    if (!sorted) {
      for (const [key, r] of recent) if (r.endMs < cutoff) recent.delete(key)
      sorted = [...recent.values()].sort(newestFirst)
    }
    while (sorted.length && sorted[sorted.length - 1].endMs < cutoff) recent.delete(sorted.pop()!.key)

    const { rate, estimatedShare, series, estimated, agentRates, sourceRates, byAgent } = liveReadings(now, sorted, agents)
    const rows = agentRows(now, agents, agentRates, byAgent)
    let generating = 0, tools = 0
    for (const row of rows) {
      if (row.phase === 'generating') generating++
      if (row.phase === 'tools') tools++
      if (!sourceRates.has(row.source)) sourceRates.set(row.source, 0)
    }
    return {
      ...(replaying ? { replaying } : pendingSources ? { pendingSources } : {}),
      rate, estimatedShare, series, estimated, agents: rows, generating, tools,
      ...ledger.snapshot(now, rate, sourceRates), quotas: quota.snapshot(now),
    }
  }

  return { ingest, frame, history: ledger.history }
}
