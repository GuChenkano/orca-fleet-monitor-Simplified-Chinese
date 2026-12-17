// End-to-end metrics with an in-memory scanner. No user home or paired host.
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rmdir, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createEngine } from '../src/speed/engine.ts'
import { SpeedRuntime } from '../src/speed/runtime.ts'
import { cost, dailyTotals } from '../panel/speed/metrics.mjs'
import { agentRows, historyRows, sourceRows } from '../panel/speed/rows.mjs'
import { installFakeDom } from './fake-dom.ts'

const now = new Date(2026, 10, 12, 12).getTime()
const enabled = { speedEnabled: true, speedShowNet: false, speedAccount: '组A', speedMinutes: 2 }
const entries = [
  { state: { id: 'local', kind: 'local', name: '桌面', online: true } },
  { state: { id: 'peer', kind: 'remote', name: '测试机', online: true } }
]
const a = {
  key: 'shared', agentId: 'a', source: 'codex', project: 'demo', model: 'gpt-6.2-sol',
  startMs: now - 9000, endMs: now - 6000, input: 0, cachedInput: 0, output: 150, reasoning: 0,
  account: '组A', final: true
}
const b = { ...a, key: 'second', agentId: 'b', source: 'pi', model: 'opaque-unlisted', output: 300 }
const quota = { source: 'codex', minutes: 300, account: '组A', percent: 15, resetsAt: now + 60_000, observedAt: now }

function runtime(home, batches, quotas = []) {
  return new SpeedRuntime({
    home, directory: () => home, createEngine,
    createScanner: () => ({ scan: async () => {
      const responses = batches.shift() ?? []
      const agents = responses.map(r => ({ id: r.agentId, model: r.model, source: r.source, project: r.project,
        phase: 'idle', inFlightStartMs: null, lastLineMs: now }))
      return { responses, agents, quotas: [...quotas], warnings: [] }
    } })
  }, () => now)
}

test('real engine → history and panel preserve source peaks, price coverage and same-day cold replay', async t => {
  const home = await mkdtemp(join(tmpdir(), 'fleet-metrics-'))
  t.after(async () => {
    const path = join(home, 'speed-v1')
    for (const file of await readdir(path)) await unlink(join(path, file))
    await rmdir(path)
    await rmdir(home)
  })
  const dom = installFakeDom()
  t.after(() => dom.restore())
  const yesterday = { ...a, key: 'old', startMs: a.startMs - 86_400_000, endMs: a.endMs - 86_400_000 }
  const monitor = runtime(home, [[a, yesterday], [b]], [quota])
  await monitor.configure(enabled)
  await monitor.tick()
  const view = monitor.snapshot('all', entries, now)
  assert.equal(view.settings.minutes, 2)
  assert.equal(view.today.requests, 2)
  assert.equal(view.today.peak, 150)
  assert.deepEqual(view.sources.map(r => r.peak).sort((x, y) => x - y), [50, 100])
  assert.equal(view.today.unpriced, 1)
  assert.equal(view.sources.find(s => s.source === 'pi').usd, null)
  assert.equal(cost(view.today), '≥US$0.0015')
  assert.equal(view.quotas[0].capUsd, undefined)
  const codex = sourceRows(view).find(row => row.textContent.includes('Codex'))
  assert.match(codex.childNodes[1].getAttribute('title'), /样本不足/)
  assert.doesNotMatch(codex.textContent, /≈/)
  const { days } = monitor.history('all', undefined, entries)
  assert.deepEqual(days.map(d => d.peak), [0, 150, 150])
  assert.equal(dailyTotals(days)[0].peak, 150)
  assert.match(historyRows(days, undefined, true)[0].textContent, /峰值150 tok\/s/)
  await monitor.stop()

  const restarted = runtime(home, [[b], [a, { ...a }, yesterday], [{ ...a, key: 'new' }]])
  await restarted.configure(enabled)
  assert.equal(restarted.snapshot('local', entries, now).today.requests, 2)
  await restarted.tick()
  assert.deepEqual(restarted.history('local', undefined, entries).days, days)
  await restarted.tick()
  assert.equal(restarted.snapshot('local', entries, now).today.output, 600)
  await restarted.stop()
})

test('two real engines deduplicate matched live intervals, keep per-host days and pick latest alias quota', async t => {
  const recent = r => ({ ...r, startMs: now - 3000, endMs: now })
  const local = runtime('', [[recent(a)]], [{ ...quota, observedAt: now - 1000 }])
  const peer = runtime('', [[recent(a), recent(b)]], [{ ...quota, percent: 28 }])
  const settings = { ...enabled, speedHistory: false, speedShare: true, speedPaired: true }
  await local.configure(settings)
  await peer.configure(settings)
  local.receive('peer', [{ line: peer.publish('remote', 1) }], now)
  const all = local.snapshot('all', entries, now)
  assert.equal(all.rate, 150)
  assert.equal(all.series.at(-2), 150)
  assert.equal(all.today.requests, 3)
  assert.equal(local.snapshot('local', entries, now).rate, 50)
  assert.equal(local.snapshot('peer', entries, now).today.requests, 2)
  assert.deepEqual(all.quotas.map(q => q.percent), [28])
  const dom = installFakeDom()
  t.after(() => dom.restore())
  assert.ok(agentRows(all, true).some(row => row.textContent.includes('测试机')))
  assert.ok(!local.publish('local', 1).includes('opaque-unlisted'))
  await local.configure({ ...settings, speedEnabled: false })
  assert.equal(local.publish('local', 2), null)
  assert.deepEqual(local.history('all', undefined, entries), { days: [] })
  await peer.stop()
})
