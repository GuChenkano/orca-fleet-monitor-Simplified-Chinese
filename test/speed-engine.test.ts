import { assert, test } from 'orca/testing'
import { createEngine } from '../src/speed/engine.ts'
import type { Agent, Batch, Quota, Reading } from '../src/speed/types.ts'

const now = new Date(2026, 10, 12, 12).getTime()
const minute = 60_000
const reading = (key: string, changes: Partial<Reading> = {}): Reading => ({
  key, agentId: 'a', source: 'codex', project: 'fleet', model: 'gpt-6.2-sol',
  startMs: now - 3000, endMs: now, input: 0, cachedInput: 0, output: 150, reasoning: 0, final: true,
  ...changes,
})
const agent = (id: string, changes: Partial<Agent> = {}): Agent => ({
  id, source: 'codex', project: 'fleet', model: 'gpt-6.2-sol', phase: 'idle',
  inFlightStartMs: null, lastLineMs: now, ...changes,
})
const batch = (responses: Reading[], agents: Agent[] = [], quotas: Quota[] = []): Batch =>
  ({ responses, agents, quotas, warnings: [] })

test('speed engine returns a blank fixed-length frame with unknown averages and prices', () => {
  const engine = createEngine()
  const f = engine.frame(now)
  assert.equal(f.series.length, 300)
  assert.deepEqual(f.estimated, Array(300).fill(0))
  assert.equal(f.rate, 0)
  assert.equal(f.today.average, null)
  assert.equal(f.today.usd, null)
  assert.equal(f.today.peakAt, null)
  assert.deepEqual(engine.history(), [])
})

test('streaming usage and in-flight time never overlap and the final usage rewrites the curve', () => {
  const engine = createEngine()
  const seed = reading('seed', { startMs: now - 5000, endMs: now - 3000, output: 100 })
  const pending = reading('message', { output: 8, final: false, endMs: now - 1000 })
  const a = agent('a', { phase: 'generating', inFlightStartMs: now - 3000, effort: 'xhigh' })
  engine.ingest(batch([seed, pending], [a]))
  const f = engine.frame(now)
  assert.equal(f.rate, 50)
  assert.equal(f.estimatedShare, 1)
  assert.equal(f.generating, 1)
  assert.deepEqual(f.estimated.slice(-6), [0, 0, 50, 50, 50, 0])
  assert.deepEqual(f.series.slice(-6), [50, 50, 50, 50, 50, 0])
  assert.equal(f.today.output, 108)
  assert.equal(f.agents[0].effort, 'xhigh')
  const final = reading('message', { output: 90 })
  engine.ingest(batch([final, final, { ...final, agentId: 'fork' }], [agent('a', { phase: 'tools' })]))
  const g = engine.frame(now)
  assert.equal(g.rate, 30)
  assert.equal(g.tools, 1)
  assert.equal(g.estimatedShare, 0)
  assert.deepEqual(g.series.slice(-5), [50, 30, 30, 30, 0])
  assert.equal(g.today.measuredMs, 5000)
  assert.equal(g.today.average, 38)
  assert.equal(g.today.requests, 2)
  assert.equal(g.today.usd, 0.0019)
  assert.equal(g.today.peak, 50)
  assert.equal(engine.frame(now + 3000).rate, 0)
})

test('partial seconds, 500 ms minimum and invalid timings preserve recorded totals', () => {
  const engine = createEngine()
  engine.ingest(batch([
    reading('instant', { startMs: now + 250, endMs: now + 250, output: 60 }),
    reading('unknown', { startMs: null }),
    reading('backwards', { startMs: now + 1 }),
    reading('slow', { startMs: now - 900_001 }),
  ]))
  const f = engine.frame(now + 250)
  assert.equal(f.rate, 20)
  assert.deepEqual(f.series.slice(-2), [30, 30])
  assert.equal(f.today.output, 510)
  assert.equal(f.today.measuredOutput, 60)
  assert.equal(f.today.average, 120)
  assert.equal(f.today.measuredMs, 500)
  assert.equal(engine.frame(now + 300_000).series.reduce((a, b) => a + b, 0), 0)
})

test('model reference precedes source fallback and disappears with the stale session', () => {
  const engine = createEngine()
  const a = agent('a', { phase: 'generating', inFlightStartMs: now - 3000 })
  engine.ingest(batch([
    reading('model', { source: 'pi', agentId: 'b', startMs: now - 800_000, endMs: now - 797_000 }),
    reading('source', { model: 'another', agentId: 'c', startMs: now - 7000, endMs: now - 4000, output: 300 }),
  ], [a]))
  assert.equal(engine.frame(now).rate, 50)
  engine.ingest(batch([], [{ ...a, model: 'new' }]))
  assert.equal(engine.frame(now).rate, 100)
  const stale = engine.frame(now + 300_001)
  assert.equal(stale.rate, 0)
  assert.equal(stale.agents[0].phase, 'idle')
  assert.equal(engine.frame(now + 600_001).agents.length, 0)
})

test('agent groups include stale parents, clear cycles, use ordinal tie breaking and hide raw actions', () => {
  const engine = createEngine()
  engine.ingest(batch([], [
    agent('stale', { lastLineMs: now - 700_000, phase: 'tools' }),
    agent('child', { parentId: 'stale', phase: 'generating', actions: [{ callMs: 1, resultMs: 2, failed: false }] }),
    agent('b', { parentId: 'a' }), agent('a', { parentId: 'b' }), agent('orphan', { parentId: 'gone' }),
    agent('expired', { lastLineMs: now - 700_000 }),
  ]))
  const f = engine.frame(now)
  assert.equal(f.tools, 0)
  assert.deepEqual(f.agents.map((a) => [a.id, a.parentId]), [
    ['stale', null], ['child', 'stale'], ['a', null], ['b', null], ['orphan', null],
  ])
  assert.equal('actions' in f.agents[1], false)
  assert.equal(f.agents[1].rate, null)
  assert.equal(f.agents[1].score, null)
})

test('the seven performance components use an interval union for overlapping tools', () => {
  const engine = createEngine()
  const actions = [0, 1, 2].map(() => ({ callMs: now - 2000, resultMs: now - 1600, failed: false }))
  const readings = [0, 1, 2].map((n) => reading(String(n), {
    startMs: now - 3000, endMs: now, firstMs: now - 2000, input: 1000, cachedInput: 950, reasoning: 60,
  }))
  engine.ingest(batch(readings, [agent('a', { actions, phase: 'tools' })]))
  const a = engine.frame(now).agents[0]
  // T, R, H and U are at reference. L=5x, N=20x (three calls in three active seconds), S=1/0.95.
  const expected = 1000 * Math.exp(0.20 * Math.log(5) + 0.15 * Math.log(20) + 0.05 * Math.log(1 / 0.95))
  assert.ok(a.score !== null && Math.abs(a.score - expected) < 1e-9)
  assert.equal(a.provisional, true)
  engine.ingest(batch([reading('2', { final: false })], [agent('a')]))
  assert.equal(engine.frame(now).agents[0].score, null)
})

test('peak is a concurrent three-second maximum, including corrections and a common historical peak', () => {
  const engine = createEngine()
  const a = reading('a', { startMs: now - 12_000, endMs: now - 9000, output: 900 })
  const b = { ...a, key: 'b', source: 'pi', agentId: 'b', output: 300 }
  const c = reading('c', { startMs: now - 23_000, endMs: now - 20_000, output: 600 })
  engine.ingest(batch([a, b, c]))
  const f = engine.frame(now)
  assert.equal(f.today.peak, 400)
  assert.equal(f.today.peakAt, now - 9000)
  assert.deepEqual(f.sources.map((s) => s.peak), [300, 100])
  assert.deepEqual(engine.history().map((s) => s.peak), [400, 400])
  engine.ingest(batch([{ ...a, output: 0 }]))
  const fixed = engine.frame(now)
  assert.equal(fixed.today.peak, 200)
  assert.equal(fixed.today.peakAt, now - 20_000)
  assert.deepEqual(engine.history().map((s) => s.peak), [200, 200])
})

test('usage belongs to the local end date, but measured peak starts at midnight and the curve spans both days', () => {
  const engine = createEngine()
  const midnight = new Date(2026, 10, 13).getTime()
  const old = reading('old', { startMs: midnight - 8000, endMs: midnight - 5000 })
  engine.ingest(batch([old]))
  assert.equal(engine.frame(midnight - 4000).today.peak, 50)
  const next = reading('new', { startMs: midnight - 1000, endMs: midnight + 1000, output: 100 })
  engine.ingest(batch([next]))
  const f = engine.frame(midnight + 4000)
  assert.equal(f.today.output, 100)
  assert.equal(f.today.measuredMs, 2000)
  assert.equal(f.today.peak, 50 / 3)
  assert.equal(f.today.peakAt, midnight + 1000)
  assert.deepEqual(f.series.slice(-6, -4), [50, 50])
  engine.ingest(batch([old]))
  assert.deepEqual(engine.history().map((s) => [s.date, s.output, s.peak]), [
    ['2026-11-12', 150, 50], ['2026-11-13', 100, 50 / 3],
  ])
  engine.ingest(batch([{ ...next, startMs: midnight - 4000, endMs: midnight - 500 }]))
  assert.equal(engine.frame(midnight + 5000).today.requests, 0)
  assert.deepEqual(engine.history().map((s) => [s.date, s.output]), [['2026-11-12', 250]])
})

test('priced, unpriced and free responses remain distinct and native batches count underlying requests', () => {
  const engine = createEngine()
  const unknown = reading('u', { model: 'custom:unlisted-7', requestCount: 4 })
  engine.ingest(batch([unknown]))
  assert.equal(engine.frame(now).today.usd, null)
  engine.ingest(batch([reading('free', { source: 'pi', model: 'llama', provider: 'ollama' })]))
  const f = engine.frame(now)
  assert.equal(f.today.usd, 0)
  assert.equal(f.today.unpriced, 4)
  assert.equal(f.today.requests, 5)
  assert.deepEqual(f.sources.map((s) => s.usd), [null, 0])
  engine.ingest(batch([{ ...unknown, model: 'gpt-6.2-sol', requestCount: 2 }]))
  const fixed = engine.frame(now)
  assert.equal(fixed.today.unpriced, 0)
  assert.equal(fixed.today.requests, 3)
  assert.equal(fixed.today.usd, 0.0015)
  assert.equal(engine.history()[0].usd, fixed.today.usd)
})

test('offline prices include cache lifetimes, exclusive thresholds, periods and missing fast rates', () => {
  const engine = createEngine()
  const claude = reading('claude', {
    source: 'claudeCode', model: 'anthropic/claude-opus-5.5-fast[1m]', input: 21002, cachedInput: 20_000,
    cacheWriteInput: 1000, cacheWrite1hInput: 600, output: 300,
  })
  engine.ingest(batch([claude]))
  assert.equal(engine.frame(now).today.usd, (2 * 8 + 20_000 * 0.4 + 400 * 10 + 600 * 16 + 300 * 40) / 1e6)
  engine.ingest(batch([{ ...claude, model: 'claude-sonnet-5-5', fast: true }]))
  assert.equal(engine.frame(now).today.usd, null)
  const large = reading('L', {
    model: 'gpt-6.1-terra', input: 272_000, cachedInput: 200_010, cacheWriteInput: 20_000, output: 4000,
  })
  engine.ingest(batch([large]))
  assert.equal(engine.frame(now).today.usd, 0.106991)
  engine.ingest(batch([{ ...large, input: 272_001, fast: true }]))
  assert.equal(engine.frame(now).today.usd, 0.407966)
  const change = Date.parse('2027-03-01T08:00Z')
  const tier = reading('tier', { model: 'gpt-6.2-sol-ultrafast', output: 1000, startMs: change - 3000, endMs: change - 1 })
  engine.ingest(batch([tier]))
  assert.equal(engine.frame(change - 1).today.usd, 0.03)
  engine.ingest(batch([{ ...tier, endMs: change }]))
  assert.equal(engine.frame(change).today.usd, 0.06)
})

test('quota snapshots merge by source, account and canonical window, then clear amounts at reset', () => {
  const engine = createEngine()
  const q: Quota = { source: 'codex', account: 'a', minutes: 300, percent: 30, observedAt: now, resetsAt: now + minute, capUsd: 20 }
  engine.ingest(batch([], [], [
    q, { ...q, source: 'claudeCode' }, { ...q, account: 'b', percent: 15 },
    { ...q, minutes: 10_079, percent: 52, resetsAt: null },
  ]))
  engine.ingest(batch([], [], [{ ...q, minutes: 299, percent: 5, observedAt: now - 100 }]))
  const f = engine.frame(now)
  assert.deepEqual(f.quotas.map((x) => [x.source, x.account, x.minutes, x.percent]), [
    ['claudeCode', 'a', 300, 30], ['codex', 'a', 300, 30], ['codex', 'a', 10_080, 52], ['codex', 'b', 300, 15],
  ])
  const reset = engine.frame(now + minute).quotas[1]
  assert.equal(reset.percent, 0)
  assert.equal(reset.resetsAt, null)
  assert.equal(reset.capUsd, undefined)
})

test('quota evidence excludes other aliases and routes, suppresses weak caps and revises the spend ledger', () => {
  const engine = createEngine()
  const q: Quota = {
    source: 'codex', account: 'a', minutes: 10_080, percent: 20, observedAt: now + 25 * minute, resetsAt: now + 10_080 * minute,
  }
  const rows = Array.from({ length: 20 }, (_, i) => reading(String(i), {
    account: 'a', provider: 'openai', output: 100_000, startMs: now + (i + 1) * minute, endMs: now + (i + 1) * minute + 5000,
  }))
  engine.ingest(batch([rows[0]], [], [q]))
  assert.equal(engine.frame(q.observedAt).quotas[0].capUsd, undefined)
  engine.ingest(batch([
    ...rows, { ...rows[0], key: 'other', account: 'b' }, { ...rows[1], key: 'custom', provider: 'custom' },
  ], [], [q]))
  const measured = engine.frame(q.observedAt).quotas[0]
  assert.equal(measured.spentUsd, 20)
  assert.ok(measured.capUsd && Math.abs(measured.capUsd - Math.sqrt((2000 / 21) * (2000 / 19))) < 1e-9)
  engine.ingest(batch([{ ...rows[1], model: 'opaque' }], [], [q]))
  const incomplete = engine.frame(q.observedAt).quotas[0]
  assert.equal(incomplete.spentUsd, undefined)
  assert.equal(incomplete.capUsd, undefined)
  assert.equal(incomplete.percent, 20)
})
