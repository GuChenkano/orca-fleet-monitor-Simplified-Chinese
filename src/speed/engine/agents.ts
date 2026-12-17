// Agent Speed METRICS 6.7 & 6.9, zoefix/agent-speed@19dc20fa, Copyright (c) 2026 zoefix (MIT).
import type { Agent, AgentRow } from '../types.ts'
import type { Sample } from './live.ts'

const actionSources = new Set(['codex', 'claudeCode', 'claudeDesktop', 'omp', 'pi', 'openclaw', 'droid', 'commandCode'])

// The newest 20 completed, timed requests were selected while computing the live rates.
export function performanceScore(agent: Agent, sample: Sample[], now: number): number | null {
  if (sample.length < 3) return null
  const latency: number[] = []
  const spans: [number, number][] = []
  let output = 0, duration = 0, thinking = 0, thoughtMs = 0, thoughtN = 0
  let cached = 0, input = 0, cacheN = 0
  for (const r of sample) {
    output += r.output
    duration += r.duration
    spans.push([r.endMs - r.duration, r.endMs])
    if (r.firstMs != null && r.startMs !== null && r.firstMs >= r.startMs) latency.push(r.firstMs - r.startMs)
    const reason = Math.min(r.reasoning, r.output)
    if (reason > 0) {
      thinking += reason
      thoughtMs += r.duration
      thoughtN++
    }
    if (r.input > 0) {
      cached += r.cachedInput
      input += r.input
      cacheN++
    }
  }

  const spanStart = Math.min(...spans.map(([start]) => start))
  let calls = 0, failed = 0, logTime = 0, activeMs = 0
  if (actionSources.has(agent.source)) {
    for (const { callMs, resultMs, failed: error } of agent.actions?.slice(-64) ?? []) {
      if (callMs < spanStart || resultMs > now || resultMs < callMs || resultMs - callMs > 900_000) continue
      calls++
      if (error) failed++
      spans.push([callMs, resultMs])
      logTime += Math.log(Math.max(50, resultMs - callMs))
    }
    // Parallel calls and overlapping requests count once in the active time denominator.
    let last = spanStart
    for (const [start, end] of spans.sort((a, b) => a[0] - b[0])) {
      activeMs += Math.max(0, end - Math.max(last, start))
      last = Math.max(end, last)
    }
  }

  // T has no upper bound. Missing components contribute neither weight nor a penalty.
  let weight = 0.30
  let sum = weight * Math.log(Math.max(0.01, output / (duration / 1000) / 50))
  function include(w: number, ratio: number) {
    sum += w * Math.log(Math.min(20, Math.max(0.05, ratio)))
    weight += w
  }
  if (latency.length >= 3) {
    latency.sort((a, b) => a - b)
    const mid = Math.floor(latency.length / 2)
    const median = latency.length % 2 ? latency[mid] : (latency[mid - 1] + latency[mid]) / 2
    include(0.20, 5000 / Math.max(median, 250))
  }
  if (calls >= 3) include(0.15, calls / (activeMs / 60_000) / 3)
  if (thoughtN >= 3 && agent.source !== 'deepseek' && agent.source !== 'commandCode') {
    include(0.10, thinking / (thoughtMs / 1000) / 20)
  }
  if (cacheN >= 3 && agent.source !== 'hermes') include(0.10, cached / input / 0.95)
  if (calls >= 3) {
    include(0.10, 400 / Math.exp(logTime / calls))
    include(0.05, (1 - failed / calls) / 0.95)
  }
  return 1000 * Math.exp(sum / weight)
}

type Rank = { generating: boolean; rate: number; last: number; id: string }
type Node = { row: AgentRow; children: Node[]; rank: Rank; group: Rank }

function compare(a: Rank, b: Rank) {
  return Number(b.generating) - Number(a.generating) || b.rate - a.rate || b.last - a.last ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}

export function agentRows(now: number, agents: Map<string, Agent>, rates: Map<string, number>, samples: Map<string, Sample[]>) {
  const nodes = new Map<string, Node>()
  for (const agent of agents.values()) {
    if (now - agent.lastLineMs > 600_000) continue
    // Include stale ancestors. All members of a parent cycle become roots.
    const path = new Set<string>()
    let a: Agent | undefined = agent
    while (a && !nodes.has(a.id)) {
      const { id, source, project, model, parentId, lastLineMs }: Agent = a
      const phase = now - lastLineMs > 300_000 ? 'idle' : a.phase
      const sample = samples.get(id) ?? []
      const score = performanceScore(a, sample, now)
      const rate = rates.get(id) ?? (phase === 'generating' ? null : 0)
      const row: AgentRow = {
        id, source, project, model, phase, parentId: parentId && agents.has(parentId) ? parentId : null,
        rate, effort: a.effort ?? '', score, provisional: score !== null && sample.length < 10,
      }
      const rank = { generating: phase === 'generating', rate: rate ?? 0, last: lastLineMs, id }
      nodes.set(id, { row, children: [], rank, group: { ...rank } })
      path.add(id)
      a = parentId ? agents.get(parentId) : undefined
    }
    if (a && path.has(a.id)) {
      let inCycle = false
      for (const id of path) {
        if (id === a.id) inCycle = true
        if (inCycle) nodes.get(id)!.row.parentId = null
      }
    }
  }

  const roots: Node[] = []
  for (const n of nodes.values()) {
    if (n.row.parentId) nodes.get(n.row.parentId)!.children.push(n)
    else roots.push(n)
  }
  function rankTree(n: Node) {
    n.children.sort((a, b) => compare(a.rank, b.rank))
    for (const child of n.children) {
      rankTree(child)
      n.group.generating ||= child.group.generating
      n.group.rate += child.group.rate
      n.group.last = Math.max(n.group.last, child.group.last)
    }
  }
  const rows: AgentRow[] = []
  function visit(n: Node) {
    rows.push(n.row)
    n.children.forEach(visit)
  }
  roots.forEach(rankTree)
  roots.sort((a, b) => compare(a.group, b.group)).forEach(visit)
  return rows
}
