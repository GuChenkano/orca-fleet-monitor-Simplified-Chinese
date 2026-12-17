// Synthetic readings for both preview panels. No real logs or host calls.
export function sampleSpeed(flags) {
  const now = new Date(2026, 10, 12, 12, 1, 6).getTime()
  const today = {
    date: '2026-11-12', source: 'codex', input: 25_400_000, output: 129_364,
    requests: 182, measuredMs: 3_796_000, measuredOutput: 129_064,
    peak: 112, peakAt: now - 34_000, usd: 18.39, unpriced: 0, average: 34
  }
  const wave = [[16, 39], [19, 0], [23, 0], [24, 43], [48, 43], [49, 0], [56, 0],
    [57, 37], [70, 37], [72, 17], [74, 39], [76, 64], [78, 64], [80, 37], [83, 58],
    [85, 38], [87, 99], [91, 99], [93, 37], [97, 37], [99, 61], [101, 52], [103, 58],
    [105, 38], [107, 65], [109, 39], [111, 58], [113, 42], [115, 37], [117, 0], [119, 26]]
  const series = Array.from({ length: 300 }, (_, i) => i < 180 ? 15 + Math.cos(i / 12) * 9 :
    wave.find(([end]) => end >= i - 180)[1])
  const view = {
    now, enabled: !flags.has('off'), loading: false, warnings: [], rate: 26, estimatedShare: 1,
    generating: 1, tools: 0, series, estimated: series.map((v, i) => i >= 298 ? v : 0),
    today, sources: [{ ...today, rate: 26 }],
    agents: ['atlas', 'atlas', 'fleet-publication-channel'].map((project, i) => ({
      id: String(i), source: 'codex', project, model: 'gpt-6.3-astra', effort: i === 1 ? 'ultra' : 'max',
      phase: i ? 'idle' : 'generating', score: [704, 796, 657][i], rate: i ? null : 26, provisional: i === 1
    })),
    quotas: [{ source: 'codex', account: '示例', minutes: 10080, percent: 31,
      resetsAt: now + 432_000_000, observedAt: now - 30_000, spentUsd: 138, capUsd: 507 }],
    hosts: [{ id: 'local', name: '本机', online: true, ageMs: 0 }], selected: 'all',
    net: { rx: 39900, tx: 87200, history: Array.from({ length: 60 }, (_, i) =>
      i > 13 && i < 18 ? 300_000 + (2 - Math.abs(i - 15.5)) * 80_000 : 20_000 + 2800 * Math.sin(i)) },
    settings: { minutes: 2, redline: 400, showScore: true, showNet: true, showQuota: true, showCost: true }
  }
  if (flags.has('hosts')) view.hosts.push(
    { id: 'lab', name: '实验室构建主机', online: true, ageMs: 34000 },
    { id: 'qa', name: '测试机', online: false, ageMs: 3600000 })
  if (flags.has('many')) {
    view.tools = 1
    view.agents.push(...Array.from({ length: 8 }, (_, i) => ({
      ...view.agents[0], id: `sub-${i}`, parentId: '0', host: 'lab', score: null, rate: null,
      source: 'claudeCode', effort: 'ultracode', model: '示例模型', phase: i ? 'idle' : 'tools'
    })))
    view.quotas.push({ ...view.quotas[0], minutes: 300, percent: 95.2, spentUsd: 12.3,
      capUsd: 15, resetsAt: now + 5500000 })
  }
  if (flags.has('empty')) Object.assign(view, {
    rate: 0, generating: 0, estimatedShare: 0, agents: [], sources: [], quotas: [], net: null,
    series: Array(300).fill(0), estimated: Array(300).fill(0),
    today: { output: 0, input: 0, requests: 0, average: null, peak: 0, peakAt: null, usd: null, unpriced: 0 }
  })
  return view
}
