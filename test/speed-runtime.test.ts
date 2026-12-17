// Synthetic batches and peers only. No default scanner, live WSL or Orca CLI.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { HistoryRing } from '../src/history.ts'
import type { MachineEntry } from '../src/poller.ts'
import { dayKey, localDay, sumDays } from '../src/speed/data.ts'
import { decodeSpeed, encodeSpeed, SPEED_MAX_CHARS, SPEED_PREFIX, SPEED_TTL } from '../src/speed/pair.ts'
import { SpeedRuntime, speedSettings } from '../src/speed/runtime.ts'
import type { Batch, Daily, Frame, Reading, ScanOptions } from '../src/speed/types.ts'
import { runningWslHomes } from '../src/speed/wsl.ts'

const start = new Date(2026, 3, 8, 10, 30).getTime()
const local = { id: 'local', kind: 'local', name: '台式机', online: true } as const
const remote = { id: 'env-1', kind: 'remote', name: '小主机', online: true } as const
const options = { speedEnabled: true, speedHistory: false, speedAccount: '组A' }
const batch = (responses: Reading[] = []): Batch => ({ responses, agents: [], quotas: [], warnings: [] })

function reading(key: string, endMs: number, output = 30, source = 'codex'): Reading {
  return { key, endMs, output, source, agentId: 'private-id', project: 'private-project', model: 'model-1',
    startMs: endMs - 3000, input: output * 2, reasoning: 0, cachedInput: 0, final: true }
}

function entries(now: number): MachineEntry[] {
  return [local, remote].map((machine, i) => {
    const history = new HistoryRing()
    const rx = i + 10
    history.add({ t: now - 5000, rx: rx - 1, tx: 1, cpu: null, mem: 1 }, now)
    history.add({ t: now, rx, tx: 2, cpu: null, mem: 1 }, now)
    return { state: { ...machine, system: { net: { rxBytesPerSec: rx, txBytesPerSec: 2 } } }, history } as MachineEntry
  })
}

// A deterministic test double for the two injected engine methods and history.
// The first three completed seconds and rate are fixed for overlap tests.
function fakeEngine() {
  const seen = new Map<string, Reading>()
  let latest = batch()
  function history(): Daily[] {
    const days = new Map<string, Daily>()
    for (const r of seen.values()) {
      const row: Daily = { date: localDay(r.endMs), source: r.source, input: r.input, output: r.output,
        requests: 1, measuredOutput: r.output, measuredMs: 3000, usd: 0.1, unpriced: 0, peak: 10, peakAt: r.endMs }
      const old = days.get(dayKey(row))
      days.set(dayKey(row), old ? sumDays([old, row], row.date, row.source) : row)
    }
    return Array.from(days.values())
  }
  return {
    ingest(b: Batch) {
      latest = b
      for (const r of b.responses) seen.set(r.key, r)
    },
    frame(now: number): Frame {
      const date = localDay(now)
      const rows = history().filter(d => d.date === date)
      const today = sumDays(rows, date, 'all')
      const series = Array<number>(300).fill(0)
      if (rows.length) series.fill(10, 296, 299)
      return { today, sources: rows.map(d => ({ ...sumDays([d], date, d.source), rate: 10 })),
        series, estimated: Array(300).fill(0), rate: rows.length * 10, estimatedShare: 0, generating: 0, tools: 0,
        agents: latest.agents.map(a => ({ id: a.id, source: a.source, model: a.model, effort: 'high',
          project: a.project, phase: a.phase, rate: 10, score: 1070, provisional: false })),
        quotas: latest.quotas }
    },
    history
  }
}

function runtime(now: () => number, scan: (o: ScanOptions) => Promise<Batch>, dir?: string, wslHomes?: () => Promise<string[]>) {
  return new SpeedRuntime({
    home: dir ?? 'invented-home', directory: () => dir ?? assert.fail('persistence is off'),
    createEngine: fakeEngine, createScanner: () => ({ scan }), wslHomes
  }, now)
}

function packet(now: number, key: string, seq = 1) {
  const engine = fakeEngine()
  const b = batch([reading(key, now)])
  b.quotas = [{ source: 'codex', account: 'unused', observedAt: now, resetsAt: now + 3600_000, percent: 66, minutes: 300 }]
  b.agents = [{ id: 'raw/remote/agent', phase: 'tools', source: 'codex', project: '远端工程',
    model: 'test-model', inFlightStartMs: null, lastLineMs: now }]
  engine.ingest(b)
  const frame = engine.frame(now)
  frame.tools = 1
  return { frame, run: 'run2', seq, now, account: '组A', measurements: new Map(), history: engine.history(), cursor: 0 }
}

test('strict opt-in, source changes, display-only updates, and shutdown cancel a pending scan', async () => {
  let count = 0
  let current: ScanOptions | undefined
  let release!: (value: Batch) => void
  const pending = new Promise<Batch>(resolve => { release = resolve })
  const speed = runtime(() => start, async o => {
    current = o
    count++
    return count === 1 ? batch() : pending
  })
  assert.equal(speedSettings({ speedEnabled: 'yes', speedShare: 1 }).enabled, false)
  await speed.configure({ speedShare: true })
  assert.equal(count, 0)
  assert.equal(speed.publish('r', 1), null)
  assert.equal(speed.snapshot('all', entries(start), start).enabled, false)
  await speed.configure({ ...options, speedSources: 'codex， claudeCode' })
  assert.deepEqual(current!.sources, ['codex', 'claudeCode'])
  assert.equal(current!.account, '组A')
  assert.equal(speed.publish('r', 2), null)
  await speed.configure({ ...options, speedSources: 'codex， claudeCode', speedRedline: 800, speedShowNet: false })
  assert.equal(count, 1)
  const view = speed.snapshot('local', entries(start), start)
  assert.equal(view.settings.redline, 800)
  assert.equal(view.net, null)
  const running = speed.tick()
  await speed.tick()
  assert.equal(count, 2)
  const signal = current!.signal!
  await speed.configure({ speedEnabled: false, speedShare: true })
  assert.ok(signal.aborted)
  release(batch([reading('ignored', start)]))
  await running
  await speed.tick()
  assert.equal(count, 2)
  assert.deepEqual(speed.history('local', undefined, entries(start)).days, [])
})

test('atomic history survives rotation, partial replay, a revision, midnight and a second restart', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'fleet-speed-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const settings = { ...options, speedHistory: true, speedPaired: true }
  let now = start
  const next = new Date(2026, 3, 9, 0, 1).getTime()
  const first = reading('private-key', now)
  const old = reading('deleted-key', now, 20)
  let data = batch([first, old, reading('older', now - 2 * 86400_000, 7, 'claudeCode')])
  const make = () => runtime(() => now, async () => data, dir)
  let speed = make()
  await speed.configure(settings)
  data = batch([{ ...first, output: 35 }])
  await speed.tick()
  await speed.stop()
  speed = make()
  data = batch([first])
  await speed.configure(settings)
  assert.equal(speed.snapshot('local', entries(now), now).today.output, 55)
  const added = reading('new-key', now, 9)
  data = batch([added])
  await speed.tick()
  data = batch([{ ...added, output: 12 }, first])
  await speed.tick()
  assert.equal(speed.snapshot('local', entries(now), now).today.output, 67)
  now = next
  data = batch([reading('today', now, 42)])
  await speed.tick()
  const { line } = encodeSpeed(packet(now, 'friend'))
  speed.receive(remote.id, [{ line }], now)
  assert.equal(speed.snapshot('local', entries(now), now).today.output, 42)
  const days = speed.history('local', 'codex', entries(now)).days
  assert.deepEqual(days.map(d => [d.date, d.output, d.requests]), [[localDay(start), 67, 3], [localDay(next), 42, 1]])
  await speed.stop()
  speed = make()
  await speed.configure(settings)
  assert.deepEqual(speed.history('local', 'codex', entries(now)).days, days)
  assert.equal(speed.history('local', undefined, entries(now)).days.length, 3)
  assert.equal(speed.history(remote.id, undefined, entries(now)).days[0]?.output, 30)
  assert.equal(speed.history('all', undefined, entries(now)).days.at(-1)?.output, 72)
  await speed.stop()
  const root = join(dir, 'speed-v1')
  const files = await readdir(root)
  assert.equal(files.length, 3)
  for (const file of files) {
    assert.match(file, /^\d{4}-\d\d-\d\d.json$/)
    assert.doesNotMatch(await readFile(join(root, file), 'utf8'), /private|组A|model-1|deleted-key|env-1|远端工程/)
  }
})

test('paired machines use one copy of measured live intervals, latest aliases and actual Fleet network history', async () => {
  let now = start
  const localBatch = batch([reading('same-response', now)])
  localBatch.quotas.push({ source: 'codex', account: '', observedAt: now - 3000, resetsAt: null, percent: 15, minutes: 300 })
  const speed = runtime(() => now, async () => localBatch)
  await speed.configure({ ...options, speedShare: true, speedPaired: true })
  const other = runtime(() => now, async () => {
    const b = batch([reading('same-response', now)])
    b.agents.push({ id: 'hidden-agent-key', source: 'codex', project: '远端工程', model: 'test', phase: 'idle',
      inFlightStartMs: null, lastLineMs: now })
    b.quotas.push({ source: 'codex', account: 'raw-account', observedAt: now, resetsAt: null, percent: 66, minutes: 300 })
    return b
  })
  await other.configure({ ...options, speedShare: true })
  const line = other.publish('remote', 1)!
  assert.doesNotMatch(line, /hidden-agent-key|same-response|raw-account|组A/)
  const log = [{ line, ts: now }]
  speed.receive(remote.id, log, now)
  speed.receive(remote.id, log, now)
  const all = speed.snapshot('all', entries(now), now)
  assert.equal(all.rate, 10)
  assert.equal(all.sources[0]?.rate, 10)
  assert.equal(all.series[298], 10)
  assert.equal(all.today.output, 60, 'historical summaries keep per-host totals')
  assert.equal(all.today.average, 10)
  assert.deepEqual(all.quotas.map(q => q.percent), [66])
  assert.deepEqual(all.net, { rx: 21, tx: 4, history: [21, 25] })
  const single = speed.snapshot(remote.id, entries(now), now)
  assert.equal(single.rate, 10)
  assert.equal(single.agents[0]?.host, remote.name)
  assert.deepEqual(single.net, { rx: 11, tx: 2, history: [11, 13] })
  assert.doesNotMatch(speed.publish('local', 2)!, /远端工程|raw-account|hidden-agent-key/)
  now += SPEED_TTL + 1
  speed.receive(remote.id, log, now)
  const expired = speed.snapshot(remote.id, entries(now), now)
  assert.equal(expired.rate, 0)
  assert.equal(expired.hosts[1]?.online, false)
  assert.equal(speed.snapshot('all', entries(now), now).today.output, 30)
  assert.equal(speed.history('all', undefined, entries(now)).days.length, 1)
  const next = packet(now, 'other-response')
  next.account = '另一个别名'
  speed.receive(remote.id, [{ line: encodeSpeed(next).line }], now)
  const reconnected = speed.snapshot('all', entries(now), now)
  assert.equal(reconnected.quotas.length, 2)
  assert.equal(reconnected.rate, 20)
  const offline = entries(now)
  offline[1]!.state.online = false
  assert.equal(speed.snapshot('all', offline, now).rate, 10)
  await speed.configure(options)
  assert.equal(speed.snapshot('all', entries(now), now).hosts.length, 1)
  assert.equal(speed.history(remote.id, undefined, entries(now)).days.length, 0)
  await speed.stop()
  await other.stop()
})

test('paired wire projects only permitted fields, rejects injection and rotates older days within its bound', () => {
  const p = packet(start, 'secret')
  const agent = { ...p.frame.agents[0]!, project: 'C:\\Users\\unknown\\secret', model: 'sk-demo', effort: '<script>' }
  p.frame.agents = Array(90).fill({ ...agent, actions: ['raw-tool'], transcript: 'raw-transcript' })
  p.frame.series = Array(300).fill(12345.6789)
  p.frame.estimated = Array(300).fill(11111.33334)
  p.history = Array.from({ length: 150 }, (_, i) => ({ ...p.history[0]!, date: localDay(start - i * 86400_000) }))
  const { line, cursor } = encodeSpeed(p)
  assert.ok(line.length <= SPEED_MAX_CHARS)
  assert.doesNotMatch(line, /Users|secret|sk-demo|script|raw-tool|raw-transcript|raw\/remote|unused/)
  const decoded = decodeSpeed(line)!
  assert.equal(decoded.frame.agents[0]?.score, 1070)
  assert.ok(cursor > 0)
  const later = decodeSpeed(encodeSpeed({ ...p, cursor }).line)!
  assert.equal(later.days[0]!.date, p.history[cursor]!.date)
  assert.equal(decodeSpeed('FLEETMON1 {}'), null)
  assert.equal(decodeSpeed(SPEED_PREFIX + '['), null)
  assert.equal(decodeSpeed(line + 'x'.repeat(SPEED_MAX_CHARS)), null)
  const wire = JSON.parse(line.slice(SPEED_PREFIX.length))
  for (const edit of [{ rate: -1 }, { share: '1' }, { tools: 2e20 }, { days: [['../../danger']] },
    { series: Array(301).fill(0) }, { agents: [['bad']] }, { quotas: [['codex', '<b>', 3, 0, null, start, null, null]] }]) {
    assert.equal(decodeSpeed(SPEED_PREFIX + JSON.stringify({ ...wire, ...edit })), null)
  }
  wire.agents[0][2] = '<img onerror=x>'
  assert.equal(decodeSpeed(SPEED_PREFIX + JSON.stringify(wire)), null)
})

test('clock-corrected log replay seeds per-second curves, then a newer packet repairs estimates', async () => {
  let now = start
  const speed = runtime(() => now, async () => batch())
  await speed.configure({ ...options, speedPaired: true })
  const remoteNow = now + 3600_000
  const older = packet(remoteNow - 35_000, 'old')
  older.frame.series.fill(33)
  older.frame.estimated.fill(30)
  const latest = packet(remoteNow, 'new', 2)
  latest.frame.series = [8, 9, 10]
  latest.frame.estimated = [7, 8, 9]
  const prior = { line: encodeSpeed(older).line }
  speed.receive(remote.id, [prior], remoteNow)
  assert.equal(speed.history(remote.id, undefined, entries(now)).days.length, 0, 'a stale log alone is ignored')
  speed.receive(remote.id, [prior, { line: encodeSpeed(latest).line }], remoteNow)
  const view = speed.snapshot(remote.id, entries(now), now)
  assert.equal(view.series.length, 300)
  assert.equal(view.series[260], 33)
  assert.deepEqual(view.series.slice(-3), [8, 9, 10])
  assert.equal(view.quotas[0]?.observedAt, now)
  now += 5000
  const newer = packet(remoteNow + 5000, 'new', 3)
  newer.frame.series.fill(20)
  speed.receive(remote.id, [{ line: encodeSpeed(newer).line }], newer.now)
  const updated = speed.snapshot(remote.id, entries(now), now)
  assert.equal(updated.series[294], 20)
  assert.equal(updated.estimated[294], 0)
  assert.equal(speed.history(remote.id, undefined, entries(now)).days[0]!.output, 30)
  await speed.stop()
})

test('WSL discovery is opt-in and probes running distributions each time, never reusing a stopped home', async () => {
  const calls: string[][] = []
  const homes = await runningWslHomes(new AbortController().signal, async args => {
    calls.push(args)
    return args[0] === '--list' ? Buffer.from('\ufeffUbuntu-24.04\r\n../../bad\r\n--help\r\n', 'utf16le') : Buffer.from('/home/tester\n')
  })
  assert.deepEqual(homes, ['\\\\wsl.localhost\\Ubuntu-24.04\\home\\tester'])
  assert.deepEqual(calls, [['--list', '--running', '--quiet'], ['--distribution', 'Ubuntu-24.04', '--exec', '/usr/bin/printenv', 'HOME']])
  const read: string[] = []
  let now = start
  let probes = 0
  const speed = runtime(() => now, async o => { read.push(o.home); return batch() }, undefined, async () => ++probes === 1 ? homes : [])
  await speed.configure(options)
  assert.equal(probes, 0)
  await speed.configure({ ...options, speedWsl: true })
  now += 5000
  await speed.tick()
  assert.equal(probes, 2)
  assert.equal(read.filter(home => home === homes[0]).length, 1)
  await speed.stop()
})

test('scanner errors do not enter logs or snapshots verbatim', async () => {
  const speed = runtime(() => start, async () => { throw new Error('C:\\private\\SECRET') })
  await speed.configure(options)
  const view = speed.snapshot('all', entries(start), start)
  assert.match(view.warnings[0]!, /读取/)
  assert.doesNotMatch(JSON.stringify(view), /private|SECRET/)
  await speed.stop()
})

test('a malformed or unknown source never falls back to an unrestricted scan', async () => {
  const speed = runtime(() => start, async () => assert.fail('must not scan'))
  for (const speedSources of ['，,', '../private', 'constructor', 'codex, invented']) {
    await speed.configure({ ...options, speedSources, speedShare: true })
    assert.match(speed.snapshot('local', entries(start), start).warnings[0]!, /来源/)
    assert.equal(speed.publish('r', 1), null)
  }
  await speed.stop()
})

test('a damaged cache can be rebuilt and a revision can move a response past midnight', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'fleet-replay-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const root = join(dir, 'speed-v1')
  await mkdir(root)
  await writeFile(join(root, localDay(start) + '.json'), 'BROKEN_PRIVATE_DATA')
  const settings = { speedEnabled: true, speedSources: 'codex' }
  let now = start
  let data = batch([reading('revised', now)])
  const make = () => runtime(() => now, async () => data, dir)
  let speed = make()
  await speed.configure(settings)
  assert.match(speed.snapshot('local', entries(now), now).warnings[0]!, /重建/)
  await speed.stop()
  now += 86400_000
  data = batch([reading('revised', now, 48)])
  speed = make()
  await speed.configure(settings)
  assert.deepEqual(speed.history('local', undefined, entries(now)).days.map(d => [d.date, d.output]), [[localDay(now), 48]])
  await speed.stop()
  speed = make()
  data = batch()
  await speed.configure(settings)
  assert.equal(speed.history('local', 'all', entries(now)).days.length, 1)
  assert.equal(speed.snapshot('local', entries(now), now).today.output, 48)
  await speed.stop()
})
