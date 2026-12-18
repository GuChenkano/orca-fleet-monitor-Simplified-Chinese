import { setLanguage } from '../panel/i18n.mjs'
setLanguage('zh-CN')
// End-to-end metrics with an in-memory scanner. No user home or paired host.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { appendFile, mkdir, mkdtemp, readdir, rmdir, unlink, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import zlib from 'node:zlib'
import { createEngine } from '../src/speed/engine.ts'
import { SpeedRuntime } from '../src/speed/runtime.ts'
import { createScanner } from '../src/speed/sources.ts'
import { locations } from '../src/speed/sources/discovery.ts'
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

async function temporaryHome(t) {
  const home = await mkdtemp(join(tmpdir(), 'fleet-metrics-'))
  t.after(async () => {
    for (const folder of await readdir(home)) {
      const path = folder === '.codex' ? join(home, folder, 'sessions') : join(home, folder)
      for (const file of await readdir(path)) await unlink(join(path, file))
      await rmdir(path)
      if (folder === '.codex') await rmdir(join(home, folder))
    }
    await rmdir(home)
  })
  return home
}

test('real engine → history and panel preserve source peaks, price coverage and same-day cold replay', async t => {
  const home = await temporaryHome(t)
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

test('real scanner drains a large archive serially and replay never counts a copy beyond the 65536-key window', async t => {
  const home = await temporaryHome(t)
  const dir = join(home, '.codex/sessions')
  await mkdir(dir, { recursive: true })
  const timestamp = new Date(now - 86_400_000).toISOString()
  const line = i => JSON.stringify({ type: 'token_usage_record', timestamp,
    payload: { thread_id: 'old', response_id: 'item-' + i, usage: { input_tokens: 5, output_tokens: 1 } }
  }) + '\n'
  const count = 65_537
  const file = join(dir, 'a.jsonl')
  const copy = join(dir, 'b.jsonl')
  await writeFile(file, Array.from({ length: count }, (_, i) => line(i)).join(''))
  await writeFile(copy, line(0))
  const settings = { ...enabled, speedSources: 'codex' }
  for (const run of [0, 1]) {
    if (run) await appendFile(copy, line(count))
    let scans = 0
    let signal
    const monitor = new SpeedRuntime({ home, directory: () => home, createEngine, createScanner() {
      const scanner = createScanner()
      return { scan: options => {
        scans++
        signal = options.signal
        return scanner.scan(options)
      } }
    } }, () => now)
    await monitor.configure(settings)
    assert.equal(scans, 1)
    assert.ok(monitor.snapshot('local', entries, now).warnings.includes('正在分批读取历史会话'))
    if (run) assert.equal(monitor.history('local', undefined, entries).days[0].requests, count)
    while (scans < 32 && monitor.snapshot('local', entries, now).warnings.length) {
      const previous = scans
      await Promise.all([monitor.tick(), monitor.tick()])
      assert.equal(scans, previous + 1)
    }
    assert.ok(scans > 2 && scans < 32)
    assert.deepEqual(monitor.snapshot('local', entries, now).warnings, [])
    const [day] = monitor.history('local', undefined, entries).days
    await monitor.stop()
    assert.equal(signal.aborted, true)
    const before = scans
    await monitor.tick()
    assert.equal(scans, before)
    assert.equal(day.requests, count + run)
    assert.equal(day.output, count + run)
    assert.equal(day.usd, null)
    assert.equal(day.unpriced, count + run)
  }
})

test('unlinked quotas remain separate across hosts even for the same source and window', async () => {
  const settings = { ...enabled, speedAccount: '', speedHistory: false, speedShare: true, speedPaired: true }
  const first = runtime('', [[a]], [{ ...quota, account: '' }])
  const second = runtime('', [[b]], [{ ...quota, account: '', percent: 44 }])
  await first.configure(settings)
  await second.configure(settings)
  first.receive('peer', [{ line: second.publish('remote', 1) }], now)
  assert.deepEqual(first.snapshot('all', entries, now).quotas.map(q => [q.account, q.percent]),
    [['桌面', 15], ['测试机', 44]])
  await first.stop()
  await second.stop()
})

test('真实日志扫描：空目录缺测，有效来源无增量为空闲，来源删除后立即断流，恢复不连旧线', async t => {
  const home = await temporaryHome(t)
  const dir = join(home, '.codex/sessions')
  const path = join(dir, 'current.jsonl')
  await mkdir(dir, { recursive: true })
  let time = now
  const monitor = new SpeedRuntime({ home, directory: () => home, createScanner, createEngine }, () => time)
  t.after(() => monitor.stop())
  const metric = () => monitor.overview(entries).machines[0]
  const log = id => writeFile(path, JSON.stringify({ type: 'token_usage_record', timestamp: new Date(time).toISOString(),
    payload: { response_id: id, usage: { output_tokens: 90 } } }) + '\n')
  await monitor.configure({ ...enabled, speedHistory: false, speedSources: 'codex' })
  assert.equal(metric().state, 'unavailable')
  time += 10_000
  await log('first')
  await monitor.tick()
  assert.equal(metric().state, 'ready')
  time += 6000
  await monitor.tick()
  assert.deepEqual([metric().rate, metric().requests], [0, 0])
  time += 1000
  await unlink(path)
  await monitor.tick()
  assert.equal(metric().state, 'unavailable')
  time += 10_000
  await log('second')
  await monitor.tick()
  assert.deepEqual(metric().history.t, [time])
  time += 121_000
  await monitor.tick()
  assert.equal(metric().state, 'ready', '未变化的文件移出快速轮询后仍可读')
  await unlink(path)
  time += 11_000
  await monitor.tick()
  assert.equal(metric().state, 'unavailable', '下一轮发现后，旧缓存游标不能作为来源仍然存在的证据')
})

test('a simulated running WSL home uses repeated scans past 160 files and is cancelled on opt-out', async t => {
  const home = await temporaryHome(t)
  const dir = join(home, '.codex/sessions')
  await mkdir(dir, { recursive: true })
  const timestamp = new Date(now).toISOString()
  for (let i = 0; i < 161; i++) {
    const item = { type: 'token_usage_record', timestamp,
      payload: { response_id: 'wsl-' + i, usage: { output_tokens: 3 } } }
    await writeFile(join(dir, i + '.jsonl'), JSON.stringify(item) + '\n')
  }
  let time = now
  let probes = 0
  let signal
  const monitor = new SpeedRuntime({
    home: join(home, 'empty'), directory: () => home, createScanner, createEngine,
    wslHomes: async current => { signal = current; probes++; return [home] }
  }, () => time)
  const settings = { ...enabled, speedHistory: false, speedSources: 'codex' }
  await monitor.configure(settings)
  assert.equal(probes, 0)
  await monitor.configure({ ...settings, speedWsl: true })
  const view = () => monitor.snapshot('local', entries, time)
  assert.equal(view().today.requests, 160)
  assert.ok(view().warnings.length)
  time += 5000
  await monitor.tick()
  assert.equal(view().today.requests, 161)
  assert.deepEqual(view().warnings, [])
  await monitor.configure(settings)
  assert.equal(signal.aborted, true)
  assert.equal(probes, 2)
  assert.equal(view().today.requests, 0)
  await monitor.stop()
})

test('disabling between two cold batches closes the suspended file without another scan', async t => {
  const home = await temporaryHome(t)
  const dir = join(home, '.codex/sessions')
  await mkdir(dir, { recursive: true })
  const timestamp = new Date(now).toISOString()
  const text = Array.from({ length: 6400 }, (_, i) => JSON.stringify({ type: 'token_usage_record', timestamp,
    payload: { response_id: String(i), usage: { output_tokens: 1 } } }) + '\n').join('')
  await writeFile(join(dir, 'partial.jsonl'), text)
  const opened = t.mock.method(fs, 'createReadStream')
  syncBuiltinESMExports()
  try {
    const monitor = new SpeedRuntime({ home, directory: () => home, createScanner, createEngine }, () => now)
    await monitor.configure({ ...enabled, speedHistory: false, speedSources: 'codex' })
    const stream = opened.mock.calls[0].result
    assert.equal(stream.destroyed, false)
    await monitor.configure({ speedEnabled: false })
    assert.equal(stream.destroyed, true)
    assert.equal(opened.mock.calls.length, 1)
  } finally {
    opened.mock.restore()
    syncBuiltinESMExports()
  }
})

test('Linux configuration roots are retained when Windows constructs WSL database paths', async () => {
  if (process.platform !== 'win32') return
  // These three adapters only construct paths in locations(), without probing the filesystem.
  const home = '\\\\wsl.localhost\\Fictional\\home\\test'
  const { dirs, files } = await locations({ home, now, sources: ['devin', 'qoder', 'openbitfun'] })
  assert.ok(files.some(f => f.path === join(home, '.local/share/devin/cli/sessions.db')))
  assert.ok(files.some(f => f.path === join(home, '.config/Qoder/SharedClientCache/cache/db/local.db')))
  assert.equal(dirs[0].path, join(home, '.config/openbitfun/data/token_usage/records'))
})

test('missing native SQLite and Zstd only skip the affected stores', async t => {
  const home = await temporaryHome(t)
  const dir = join(home, '.codex/sessions')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'opencode.db'), 'unused')
  await writeFile(join(dir, 'archived.jsonl.zst'), 'unused')
  await writeFile(join(dir, 'plain.jsonl'), JSON.stringify({ timestamp: new Date(now).toISOString(),
    type: 'token_usage_record', payload: { response_id: 'plain', usage: { output_tokens: 40 } } }) + '\n')
  const builtin = process.getBuiltinModule
  const descriptor = Object.getOwnPropertyDescriptor(zlib, 'createZstdDecompress')
  t.mock.method(process, 'getBuiltinModule', key => key === 'node:sqlite' ? undefined : builtin(key))
  Object.defineProperty(zlib, 'createZstdDecompress', { value: undefined })
  syncBuiltinESMExports()
  try {
    const batch = await createScanner().scan({ home, now, sources: ['codex', 'opencode'], roots: { opencode: [dir] } })
    assert.deepEqual(batch.responses.map(r => r.output), [40])
    assert.ok(batch.warnings.includes('speed.warning.sqlite'))
    assert.ok(batch.warnings.includes('speed.warning.zstd'))
  } finally {
    Object.defineProperty(zlib, 'createZstdDecompress', descriptor)
    syncBuiltinESMExports()
  }
})
