export type Phase = 'generating' | 'tools' | 'idle'
export type Action = { callMs: number; resultMs: number; failed: boolean }
export type Reading = {
  key: string; agentId: string; source: string; project: string; model: string
  startMs: number | null; endMs: number; firstMs?: number | null
  input: number; output: number; cachedInput: number; reasoning: number
  cacheWriteInput?: number; cacheWrite1hInput?: number; requestCount?: number
  final: boolean; fast?: boolean; provider?: string; account?: string
}
export type Agent = {
  id: string; source: string; project: string; model: string; phase: Phase
  lastLineMs: number; inFlightStartMs: number | null; parentId?: string | null
  effort?: string; actions?: Action[]; account?: string
}
export type Quota = {
  source: string; account: string; minutes: number; percent: number
  resetsAt: number | null; observedAt: number; spentUsd?: number; capUsd?: number
}
export type Batch = { responses: Reading[]; agents: Agent[]; quotas: Quota[]; warnings: string[] }
export type ScanOptions = {
  home: string; now: number; roots?: Record<string, string[]>; sources?: string[]
  account?: string; signal?: AbortSignal
}
export type Daily = {
  date: string; source: string; input: number; output: number; requests: number
  measuredOutput: number; measuredMs: number; peak: number; peakAt: number | null
  usd: number | null; unpriced: number
}
export type Totals = Daily & { average: number | null }
export type AgentRow = {
  id: string; source: string; project: string; model: string; effort: string
  phase: Phase; rate: number | null; score: number | null; provisional: boolean
  host?: string; parentId?: string | null
}
export type Frame = {
  rate: number; estimatedShare: number; generating: number; tools: number
  series: number[]; estimated: number[]; agents: AgentRow[]
  sources: (Totals & { rate: number })[]; today: Totals; quotas: Quota[]
}
export type Net = { rx: number | null; tx: number | null; history: number[] }
export type SpeedView = Frame & {
  now: number; enabled: boolean; loading: boolean; warnings: string[]
  hosts: { id: string; name: string; online: boolean; ageMs: number }[]
  selected: string; net: Net | null; settings: {
    minutes: number; redline: number; showCost: boolean; showScore: boolean
    showQuota: boolean; showNet: boolean
  }
}
