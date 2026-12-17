// node tools/speed-engine-check.mjs <Agent Speed spec directory>
// Runs our implementation against the public JSON vectors only. Reference: zoefix/agent-speed@19dc20fa (MIT).
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createEngine } from '../src/speed/engine.ts'
import { liveReadings, newestFirst, timed } from '../src/speed/engine/live.ts'
import { createPricing, pricing } from '../src/speed/engine/pricing.ts'
import { prices } from '../src/speed/engine/prices.ts'
import { estimateCap, interval, minute, resolution, spendIndex, vote, weight } from '../src/speed/engine/estimate.ts'

const spec = process.argv[2]
const read = (name) => JSON.parse(readFileSync(join(spec, 'fixtures', name + '.json'), 'utf8'))
const near = (actual, expected, message, tolerance = 1e-6) => {
  if (expected === null) assert.equal(actual, null, message)
  else assert.ok(typeof actual === 'number' && Math.abs(actual - expected) <= tolerance, message + ' got ' + actual + ', expected ' + expected)
}
const bare = { project: '', cachedInput: 0, reasoning: 0 }
const batch = (responses = [], agents = [], quotas = []) => ({ responses, agents, quotas, warnings: [] })

const engines = read('engine-cases').cases
let queries = 0, costs = 0, subsets = 0
for (const c of engines) {
  // Align the fixture's explicit "todayStartMs" with a real local midnight.
  const delta = c.todayStartMs ? new Date(2026, 10, 12).getTime() - c.todayStartMs : 0
  const agents = c.agents.map((a) => ({
    project: '', ...a, lastLineMs: a.lastLineMs + delta,
    inFlightStartMs: a.inFlightStartMs === null ? null : a.inFlightStartMs + delta,
  }))
  const readings = c.responses.map((r) => ({
    ...bare, ...r, endMs: r.endMs + delta, startMs: r.startMs === null ? null : r.startMs + delta,
  }))
  const engine = createEngine()
  // The daily cost vector supplies synthetic model names and explicit costs. For its 200 output
  // tokens at $20/M and its local response, use matching entries of the actual bundled price table.
  const dayCosts = c.queries.some((q) => 'todayCostMicroUsd' in q)
  engine.ingest(batch(readings.map((r) => {
    if (!dayCosts || r.costMicroUsd == null) return r
    return r.costMicroUsd === 0 ? { ...r, provider: 'local' } : { ...r, model: 'claude-opus-5-5' }
  }), agents))
  for (const q of c.queries) {
    const now = q.nowMs + delta
    const frame = engine.frame(now)
    queries++
    near(frame.rate, q.liveOutput, c.name)
    near(frame.estimatedShare, q.estimatedShare, c.name)
    if (q.agentsOrder) assert.deepEqual(frame.agents.map((a) => a.id), q.agentsOrder)
    for (const [id, parent] of Object.entries(q.agentParents ?? {})) assert.equal(frame.agents.find((a) => a.id === id).parentId, parent)
    for (const [field, expected] of Object.entries({
      requests: q.todayRequests, output: q.todayOutput, input: q.todayInput, average: q.averageToday,
      peak: q.peakTodayOutput, unpriced: q.todayUnpricedRequests,
    })) if (expected !== undefined) near(frame.today[field], expected, c.name + ' ' + field)
    if (dayCosts) assert.equal(frame.today.usd * 1e6, q.todayCostMicroUsd)
    for (const [ms, expected] of Object.entries(q.historyMeasuredOutput ?? {})) {
      const i = 299 - Math.floor(now / 1000) + Math.floor((Number(ms) + delta) / 1000)
      near(frame.series[i] - frame.estimated[i], expected, c.name + ' history ' + ms)
    }
    // The contract exports only live output. Exercise the same live calculation directly for
    // total token throughput and pre-priced live USD vectors (including unknown costs).
    for (const part of [q, ...(q.subsets ?? [])]) {
      const keep = (item) => !part.sources || part.sources.includes(item.source)
      const live = liveReadings(now, readings.filter(keep).map((r) => timed(r, r.costMicroUsd ?? null)).sort(newestFirst),
        new Map(agents.filter(keep).map((a) => [a.id, a])))
      near(live.rate, part.liveOutput, c.name)
      if (part.liveTotal !== undefined) near(live.totalRate, part.liveTotal, c.name + ' total')
      if (part.liveCost !== undefined) {
        near(live.liveCost, part.liveCost, c.name + ' live cost')
        costs++
      }
      if (part.liveCostKnownShare !== undefined) near(live.liveCostKnownShare, part.liveCostKnownShare, c.name + ' known')
      if (part.sources) {
        subsets++
        near(frame.sources.filter(keep).reduce((s, a) => s + a.rate, 0), part.liveOutput, c.name)
        const peak = part.sources.length === 1 ? frame.sources.find(keep)?.peak ?? 0 : frame.today.peak
        if (part.peakTodayOutput !== undefined) near(peak, part.peakTodayOutput, c.name + ' peak')
      }
    }
  }
}
console.log('engine-cases:', engines.length, 'cases,', queries, 'queries,', subsets, 'subsets,', costs, 'live costs')

// History fixtures group by UTC. This affects only the Node process running the checks.
process.env.TZ = 'UTC'
const parsed = read('parser-expected')
const history = read('history-expected')
const files = [
  ...Object.values(parsed.files), ...Object.values(parsed.opencode.agents),
  ...Object.values(parsed.antigravity.databases), ...Object.values(parsed.openclaw.databases).flatMap(Object.values),
  ...Object.values(parsed.hermes.sets).flatMap((s) => Object.values(s.agents)),
]
const replay = files.flatMap((file, i) => (file.responses ?? []).map((r) =>
  ({ ...r, model: r.model ?? '', project: '', agentId: String(i), source: file.source })))
// METRICS 4.16 also counts Droid fixture I's sidecar, a session with spend but no assistant calls.
const session = parsed.order.find((name) => name.endsWith('/c9d8ebfa-8de6-4c92-9f56-0b1c2d3e4f58.jsonl'))
const { model, tokenUsage } = read(session.replace(/\.jsonl$/, '.settings'))
replay.push({ ...bare, key: 'session', source: 'droid', agentId: 'I', model, startMs: null,
  endMs: parsed.files[session].lastLineMs, final: true, input: tokenUsage.inputTokens, output: tokenUsage.outputTokens })
const replayed = createEngine()
replayed.ingest(batch(replay))
const days = replayed.history()
assert.equal(days.length, history.days.length)
for (const expected of history.days) {
  const day = days.find((d) => d.date === expected.date && d.source === expected.source)
  for (const field of ['input', 'output', 'requests', 'measuredOutput', 'measuredMs']) {
    assert.equal(day[field], expected[field], day.source + ' ' + day.date + ' ' + field)
  }
}
console.log('history-expected:', replay.length, 'replayed records,', days.length, 'daily rows, five usage and timing fields each')

const perf = read('perf-score-cases').agents
let scores = 0
for (const c of perf) {
  for (const q of c.queries) {
    const agents = c.agents.map((a) => ({
      ...a, project: '', model: '', inFlightStartMs: null,
      actions: (c.actions[a.id] ?? []).slice(-64).filter((action) => action.resultMs != null),
    }))
    // Score vectors include agents past the list cutoff. A recent child keeps them in the tree.
    for (const a of c.agents) if (q.nowMs - a.lastLineMs > 600_000) {
      agents.push({ ...a, id: 'child-' + a.id, parentId: a.id, phase: 'idle', lastLineMs: q.nowMs })
    }
    const engine = createEngine()
    engine.ingest(batch(c.responses.map((r) => ({ ...bare, ...r })), agents))
    const frame = engine.frame(q.nowMs)
    for (const [id, expected] of Object.entries(q.expect)) {
      const row = frame.agents.find((a) => a.id === id)
      near(row.score, expected.score, c.name, 1e-9 * Math.max(1, expected.score))
      assert.equal(row.provisional, expected.provisional, c.name)
      assert.equal(row.score === null ? 'none' : row.phase === 'idle' ? 'resting' : 'live', expected.form, c.name)
      scores++
    }
  }
}
console.log('perf-score-cases:', perf.length, 'agent cases,', scores, 'score/form/provisional comparisons')

const price = read('price-cases')
const tables = new Map(Object.entries(price.tables).map(([name, file]) => [name, createPricing(read(file.slice(0, -5)))]))
const original = read('../assets/prices-schema-2')
assert.equal(prices.version, original.version)
assert.equal(prices.models.length, original.models.length)
let names = 0
for (const entry of original.models) {
  for (const name of [entry.id, ...(entry.aliases ?? [])]) {
    const resolved = pricing.resolve(name)
    assert.equal(typeof resolved === 'string' ? resolved : resolved.model.id, entry.free ? 'free' : entry.id, name)
    names++
  }
}
for (const c of [...price.resolve, ...original.tests]) {
  const resolved = (tables.get(c.table) ?? pricing).resolve(c.model ?? '', c.provider)
  const name = typeof resolved === 'string' ? resolved : [resolved.model.id, resolved.mode].filter(Boolean).join(' ')
  assert.equal(name, c.expect, String(c.model))
}
for (const c of [...price.cost, ...price.bundled.cost]) {
  const endMs = Date.parse(c.at ?? '2026-10-20T03:00Z')
  const amount = (tables.get(c.table) ?? pricing).costMicroUsd({ ...c.tokens, model: c.model, provider: c.provider, fast: c.fast, endMs })
  assert.equal(amount, c.expect.costMicroUsd, c.name)
  if (!c.table) {
    const engine = createEngine()
    engine.ingest(batch([{ ...bare, ...c.tokens, key: 'key', agentId: 'a', source: 'codex', model: c.model, fast: c.fast,
      startMs: endMs - 1000, endMs, final: true }]))
    assert.equal(engine.frame(endMs).today.usd, c.expect.costMicroUsd / 1e6, c.name)
  }
}
console.log('price-cases:', names, 'model IDs/aliases,', price.resolve.length, 'resolutions,', price.cost.length, 'fixture and', price.bundled.cost.length,
  'bundled micro-USD costs;', original.tests.length, 'bundled table tests')

const quota = read('quota-cases')
for (const c of quota.codex) {
  // Translate the raw rollout samples to the scanner/engine boundary. Parsing and removal of
  // copied history are scanner responsibilities, not claims of coverage for this test.
  const windows = []
  let now = 0
  for (const { line, copied } of c.lines) {
    const limits = line.payload.rate_limits
    if (copied || (limits.limit_id && limits.limit_id !== 'codex')) continue
    const observedAt = Date.parse(line.timestamp)
    now = Math.max(now, observedAt)
    for (const w of [limits.primary, limits.secondary]) {
      if (!w) continue
      const resetsAt = w.resets_at != null ? w.resets_at * 1000 :
        w.resets_in_seconds != null ? observedAt + w.resets_in_seconds * 1000 : null
      windows.push({ source: 'codex', account: 'demo', minutes: w.window_minutes, percent: w.used_percent, resetsAt, observedAt })
    }
  }
  const engine = createEngine()
  engine.ingest(batch([], [], windows))
  assert.deepEqual(engine.frame(now).quotas, (c.expected?.windows ?? []).map((w) => ({
    source: 'codex', account: 'demo', minutes: w.minutes, percent: w.usedPercent,
    resetsAt: w.resetsAtMs, observedAt: c.expected.observedMs,
  })), c.name)
}
const unnamed = quota.shown.snapshot.windows.filter((w) => w.name === null)
const shown = createEngine()
shown.ingest(batch([], [], unnamed.map((w) => ({
  source: 'x', account: 'demo', minutes: w.minutes, percent: w.usedPercent, resetsAt: w.resetsAtMs, observedAt: quota.now,
}))))
assert.deepEqual(shown.frame(quota.now).quotas.map((q) => [q.percent, q.resetsAt]),
  quota.shown.expected.slice(0, unnamed.length).map((w) => [w.bar, w.resetsAtMs]))
console.log('quota-cases:', quota.codex.length, 'Codex cases at normalized boundary,', unnamed.length, 'unnamed shown windows')

const estimates = read('quota-estimate-cases')
for (const c of estimates.resolution) assert.equal(resolution(c.p), c.expected)
for (const c of estimates.weights) near(weight(c.dp, c.ageDays * 86_400_000, c.minutes), c.expected, 'weight')
const segments = estimates.segments.filter((c) => c.observations[0].kind !== 'modelWeek')
for (const c of segments) {
  const rows = new Map()
  for (const { at, cost } of c.rows) {
    const t = Math.floor(at / minute) * minute
    const row = rows.get(t) ?? { cost: 0, requests: 0, unpriced: 0 }
    row.requests++
    if (cost === null) row.unpriced++
    else row.cost += cost
    rows.set(t, row)
  }
  const points = c.observations.map(({ t, tLo, p, R }) => ({ p, t, tLo, reset: R }))
  const got = interval(points, c.observations[0].minutes, spendIndex(rows), Infinity)
  for (const field of ['lo', 'hi', 'dp']) near(isFinite(got[field]) ? got[field] : null, c.expected.instance[field], c.name, 0.001)
}
for (const c of estimates.vote) {
  const got = vote(c.items.map(([lo, hi, w, reset]) => ({ lo, hi: hi ?? Infinity, w, reset })))
  near(got.lo, c.expected.low, c.name)
  near(isFinite(got.hi) ? got.hi : null, c.expected.high, c.name)
  near(got.inside, c.expected.inside, c.name)
  near(got.loss, c.expected.loss, c.name)
  assert.equal(got.windows, c.expected.insideWindows, c.name)
  assert.equal(got.confidence, c.expected.confidence, c.name)
}
for (const c of estimates.estimate) {
  const got = estimateCap(c.items.map((x) => ({ ...x, reset: x.window, hi: x.hi ?? Infinity, t: -x.ageDays * 86_400_000 })), 10080, 0)
  near(got.cap, c.expected.cap, c.name)
  assert.equal(got.confidence, c.expected.confidence, c.name)
}
console.log('quota-estimate-cases:', estimates.resolution.length, 'resolutions,', estimates.weights.length, 'weights,',
  segments.length, 'instance bounds,', estimates.vote.length, 'votes,', estimates.estimate.length, 'cap/confidence comparisons')
