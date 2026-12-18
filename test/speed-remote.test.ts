import { mkdir, mkdtemp, readFile, rmdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateRawSync } from 'node:zlib'
import assert from 'node:assert/strict'
import { mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { startFleetMonitor, type FleetMonitor } from '../src/monitor.ts'
import { summary } from '../src/speed/collector.ts'
import { localDay, sumDays } from '../src/speed/data.ts'
import { pairingKey } from '../src/speed/identity.ts'
import { decodeSpeed, encodeSpeed, SPEED_PREFIX, SPEED_TTL } from '../src/speed/pair.ts'
import { collectorProgram } from '../src/speed/program.ts'
import { collectorLines, RemoteCollectors } from '../src/speed/remote.ts'
import { SpeedRuntime } from '../src/speed/runtime.ts'
import type { Frame } from '../src/speed/types.ts'
import { diagnosticsFor, envelope, errorResult, FakeCli, FakeTime, flush, localSample, machineOf, okResult } from './helpers.ts'

const id = '11111111-1111-4111-8111-111111111111'
const runtimeId = '22222222-2222-4222-8222-222222222222'
const pairedDeviceId = '33333333-3333-4333-8333-333333333333'
const env = { id, runtimeId, pairedDeviceId, pairingRevision: 3, name: '模拟机 & 不允许执行' }
const key = pairingKey(env)!
const handle = 'term_44444444-4444-4444-8444-444444444444'
const run = '1234567890abcdef'

function sample(now: number, rate: number): Frame {
  const row = { ...sumDays([], localDay(now), 'codex'), rate, requests: 3, output: 123 }
  return { rate, estimatedShare: 0, generating: 1, tools: 0, series: Array(300).fill(rate), estimated: Array(300).fill(0),
    agents: [], sources: [row], quotas: [], today: sumDays([row], row.date, 'all') }
}
function packet(now: number, nonce: string, frame: Frame | null) {
  return encodeSpeed({ run: nonce, seq: now, now, account: '', frame, measurements: new Map(), cursor: 0, history: frame?.sources ?? [] }).line
}
function wrap(nonce: string, line: string) {
  return `FM${nonce}:${deflateRawSync(line).toString('base64')};`
}
const deps = {
  home: '模拟主目录', directory: () => assert.fail(),
  createScanner: () => ({ scan: async () => ({ readable: true, responses: [], warnings: [], agents: [], quotas: [] }) }),
  createEngine: () => ({ ingest() {}, history: () => [], frame: (at: number) => sample(at, 20) })
}

test('临时终端只发固定统计字段，拒绝混入文本、额外键、其他批次、畸形计数和解压超限', () => {
  const now = Date.now()
  const raw = sample(now, 30)
  raw.agents.push({ id: '会话标识', project: '私人项目', source: 'codex', model: '敏感模型', effort: '高', phase: 'generating', rate: 1, score: null, provisional: true })
  raw.quotas.push({ source: 'codex', account: 'sk-密钥', minutes: 60, percent: 80, observedAt: now, resetsAt: null })
  const line = packet(now, run, summary(raw))
  assert.doesNotMatch(line, /私人项目|会话标识|敏感模型|sk-|密钥/)
  assert.equal(decodeSpeed(line, run)?.frame?.rate, 30)
  assert.equal(decodeSpeed(packet(now, run, raw), run), null)
  const wire = JSON.parse(line.slice(SPEED_PREFIX.length))
  for (const bad of [{ text: '正文' }, { gen: 1.5 }, { agents: [{}] }, { days: ['日志'] }, { r: 'wrong' }, { missing: true }, { rate: -1 }]) {
    assert.equal(decodeSpeed(SPEED_PREFIX + JSON.stringify({ ...wire, ...bad }), run), null)
  }
  assert.deepEqual(collectorLines(line + wrap('ffffffffffffffff', line) + wrap(run, 'X'.repeat(20_000)) + wrap(run, line), run), [{ line }])
  assert.throws(() => collectorProgram('x & calc'))
  assert.equal(pairingKey({ ...env, name: '新名称' }), key)
  for (const change of [{ id: 'local' }, { id: '--environment' }, { pairingRevision: 4 }, { pairedDeviceId: id }, { runtimeId: id }]) {
    assert.notEqual(pairingKey({ ...env, ...change }), key)
  }
})

test('单机授权贯通真实 worker、面板请求、匿名配对帧和两项原生底栏，空闲、过期、撤销均退出合计', async () => {
  const time = new FakeTime()
  const home = await mkdtemp(join(tmpdir(), 'fleet-pair-'))
  const grantFile = join(home, 'grants.json')
  let nonce = '', cursor = 0, silent = false, dropped = false, rate = 30
  let revision = 3, critical = false, lost = false
  const cli = new FakeCli(time, args => {
    const ok = (result: unknown) => okResult(envelope(result, { runtimeId }), 0)
    if (args[0] === 'environment') return ok({ environments: [{ ...env, pairingRevision: revision }, { ...env, id: pairedDeviceId, runtimeId: id }] })
    if (args[0] === 'diagnostics') {
      if (lost && machineOf(args) === id) return errorResult('offline', '诊断失联')
      return okResult(diagnosticsFor({ collectedAt: time.now(), memoryPercent: critical && machineOf(args) === id ? 99 : 50,
        runtimeId: machineOf(args) === id ? runtimeId : machineOf(args) }), 0)
    }
    if (args[0] === 'status') return ok({ app: { running: false }, runtime: { state: 'ready', runtimeId, connectionState: 'connected', remoteUpdateSupport: { installMode: 'unsupported-headless-serve' } } })
    if (args[0] === 'worktree') return ok({ worktrees: [{ hostId: 'local', isMainWorktree: true, isArchived: false, path: 'D:\\work', instanceId: id, identity: { key: `wt2:local:${id}` } }] })
    if (args[0] !== 'terminal') return errorResult('unavailable', '模拟无插件')
    if (args[1] === 'create') {
      nonce = /'READY'\+'([a-f0-9]{16})'/.exec(args[args.indexOf('--command') + 1]!)![1]!
      cursor = 0
      return ok({ terminal: { handle } })
    }
    if (args[1] === 'read') {
      if (dropped) return errorResult('lost', '不应显示的原文')
      const tail = cursor === 0 ? ['FMREADY' + nonce] : silent ? [] : [wrap(nonce, packet(time.now(), nonce, sample(time.now(), rate)))]
      return ok({ terminal: { handle, status: 'running', nextCursor: String(++cursor), tail } })
    }
    if (args[1] === 'send') return ok({ send: { accepted: true, handle, bytesWritten: args[args.indexOf('--text') + 1]!.length } })
    return ok({ close: { handle } })
  })
  const host = mockHost({ settings: { speedEnabled: true, speedPaired: false, speedShare: false, speedHistory: false, speedShowNet: false, backgroundMonitoring: false, memoryAlerts: true, slowIntervalSeconds: 3600 } })
  let monitor!: FleetMonitor, api!: OrcaWorkerApi
  const mounted = await mountWorker({
    default: async orca => {
      api = orca
      monitor = await startFleetMonitor(orca, {
        now: time.now, wall: time.now, setInterval: time.setInterval, clearInterval: time.clearInterval,
        setTimeout: time.setTimeout, clearTimeout: time.clearTimeout,
        sampler: { sample: () => localSample({ t: time.now() }), latest: () => critical
          ? localSample({ t: time.now(), memory: { total: 16 * 2 ** 30, free: 0 } }) : null },
        resolveCli: () => ({ path: '/fake', source: 'bundled', tried: [], error: null }),
        createRunner: () => ({ run: cli.run, stop() {} }), localName: () => '本机', runId: () => 'local', speed: { ...deps, grantFile }
      })
    }, deactivate: () => monitor.stop()
  }, { host })
  const tick = async (ms = 1000) => { for (let n = 0; n < ms; n += 1000) { time.advance(1000); await flush() } }
  const change = (action: 'grant' | 'revoke' | 'reconnect') => mounted.request('speed.remote', { id, key, action }, { panel: 'fleet' })
  const snapshot = (host = 'all') => mounted.request('speed.snapshot', { host })
  const latest = (id: string) => (host.callsOf('statusBar.update') as { id: string; text: string; icon: string }[]).filter(row => row.id === id).at(-1)!
  const terminals = () => cli.calls.filter(c => c.args[0] === 'terminal')
  try {
    await mounted.request('fleet.snapshot')
    await monitor.poller.whenIdle()
    await tick()
    const access = (await mounted.request('speed.overview')).machines.find(m => m.id === id)!.access!
    assert.deepEqual(access, { key, granted: false, state: 'off' })
    assert.deepEqual(await mounted.request('speed.remote', { id, key: '错误身份', action: 'grant' }), { ok: false })
    assert.deepEqual(await mounted.request('speed.remote', { id, key, action: 'grant' }, { panel: 'agent-speed' }), { ok: false })
    assert.equal(terminals().length, 0)
    assert.equal((await change('grant')).ok, true)
    await flush()
    assert.deepEqual(JSON.parse(await readFile(grantFile, 'utf8')), [key])
    await tick(6000)
    const all = await snapshot()
    assert.equal(all.rate, 50)
    assert.equal(all.series.at(-2), 50)
    assert.equal(all.generating, 2)
    assert.equal((await snapshot('local')).rate, 20)
    assert.equal((await snapshot(id)).rate, 30)
    assert.equal((await mounted.request('speed.history', { host: id })).days[0]?.output, 123)
    const metrics = (await mounted.request('speed.overview')).machines
    assert.deepEqual(metrics.map(m => m.rate), [20, 30, null])
    assert.deepEqual(metrics.map(m => m.history?.rate.at(-1)), [20, 30, undefined])
    assert.equal(latest('agent-speed').text, '50 tok/s')
    assert.equal(latest('agent-speed').icon, 'zap')
    assert.doesNotMatch(latest('fleet').text, /tok\/s/)
    assert.equal(latest('fleet').icon, 'gauge')
    await tick(17000)
    assert.equal(monitor.poller.mode(), 'slow')
    assert.equal(latest('agent-speed').text, '50 tok/s')
    assert.equal(terminals().filter(c => c.args[1] === 'create').length, 1)
    assert.ok(terminals().every(c => machineOf(c.args) === id && !c.args.join(' ').includes(env.name)))
    assert.ok(mounted.logs.every(l => !l.includes(SPEED_PREFIX)))
    critical = true
    monitor.poller.retry(id); await flush()
    assert.equal(monitor.poller.entries().find(e => e.state.id === id)?.state.health.memory, 'critical')
    lost = true
    monitor.poller.retry(id); await flush()
    assert.ok(monitor.poller.entries().find(e => e.state.id === id)?.state.lost)
    assert.equal(host.callsOf('notifications.show').length, 0, '后台暂停时，直采诊断和失联都不发远端通知')
    await monitor.sampleNow(); await flush()
    assert.equal(host.callsOf('notifications.show').length, 1, '本机内存告警不受影响')
    lost = false
    await tick()
    monitor.poller.heartbeat(true); monitor.poller.retry(id); await flush()
    assert.equal(host.callsOf('notifications.show').length, 1, '独立速度页心跳不能解除暂停')
    await tick()
    monitor.poller.heartbeat(); monitor.poller.retry(id); await flush()
    assert.equal(host.callsOf('notifications.show').length, 2, '打开 Fleet 后远端告警恢复')
    critical = false
    monitor.poller.retry(id); await flush()
    silent = true
    await tick(SPEED_TTL + 1000)
    assert.equal(latest('agent-speed').text, '20 tok/s')
    assert.equal((await snapshot()).rate, 20)
    silent = false
    rate = 15
    await change('reconnect'); await flush(); await tick(7000)
    assert.equal(latest('agent-speed').text, '35 tok/s')
    dropped = true
    await tick(6000)
    assert.equal(latest('agent-speed').text, '20 tok/s')
    dropped = false
    rate = 30
    await tick(36000)
    assert.equal(latest('agent-speed').text, '50 tok/s')
    await mkdir(grantFile + '.tmp')
    assert.equal((await change('revoke')).ok, false)
    await flush()
    assert.equal((await snapshot()).rate, 20, '即便撤销写盘失败，也必须马上清掉远端贡献')
    assert.equal(latest('agent-speed').text, '20 tok/s')
    assert.equal(terminals().at(-1)?.args[1], 'close')
    const pending = (await mounted.request('speed.overview')).machines.find(m => m.id === id)!.access!
    assert.deepEqual(pending, { key, granted: true, state: 'revokePending' })
    assert.equal((await change('grant')).ok, false)
    assert.equal((await change('reconnect')).ok, false)
    const restarted = () => new RemoteCollectors(grantFile, cli.run, new SpeedRuntime(deps, time.now), time.now)
      .access({ id, runtimeId, key, online: true, remoteNow: time.now() }).granted
    assert.equal(restarted(), true, '写盘失败后仍有重启风险')
    await rmdir(grantFile + '.tmp')
    assert.equal((await change('revoke')).ok, true)
    assert.equal(restarted(), false)
    await tick()
    assert.equal(latest('agent-speed').text, '20 tok/s')
    assert.equal((await snapshot()).rate, 20)
    assert.deepEqual(JSON.parse(await readFile(grantFile, 'utf8')), [])
    assert.equal(terminals().at(-1)?.args[1], 'close')
    assert.equal((await api.settings.get()).speedPaired, false)
    assert.equal((await api.settings.get()).speedShare, false)
    await change('grant'); await flush(); await tick(6000)
    assert.equal((await snapshot()).rate, 50)
    const before = terminals().length
    revision++
    await tick(11000)
    assert.equal((await snapshot()).rate, 20)
    assert.equal(latest('agent-speed').text, '20 tok/s')
    assert.deepEqual(terminals().slice(before).filter(c => c.args[1] !== 'read').map(c => c.args[1]), ['close'])
    const replacement = (await mounted.request('speed.overview')).machines.find(m => m.id === id)!.access!
    assert.equal(replacement.granted, false)
    assert.notEqual(replacement.key, key)
    assert.equal((await change('grant')).ok, false)
    await mounted.request('fleet.heartbeat'); await monitor.poller.whenIdle()
    assert.equal((await mounted.request('speed.remote', { id, key: replacement.key, action: 'grant' }, { panel: 'fleet' })).ok, true)
    await flush()
    assert.equal(terminals().at(-1)?.args[1], 'send')
    await api.settings.set('speedEnabled', false); await flush()
    assert.equal(terminals().at(-1)?.args[1], 'close')
  } finally {
    await mounted.deactivate()
    await rmdir(grantFile + '.tmp').catch(() => {})
    await unlink(grantFile).catch(() => {})
    await rmdir(home)
  }
})

test('旧分享与单机通道互斥：同一设备的今日统计、历史、趋势和速率都只取一份', async () => {
  const now = Date.now()
  const speed = new SpeedRuntime(deps, () => now)
  await speed.configure({ speedEnabled: true, speedPaired: true, speedHistory: false, speedShowNet: false })
  speed.authorize(id, key)
  const entries = [{ state: { kind: 'remote', online: true, id, name: '模拟机' } }] as Parameters<typeof speed.overview>[0]
  speed.receive(id, [{ line: packet(now, run, sample(now, 30)) }], now, { key, run })
  speed.receive(id, [{ line: packet(now + 1, 'legacy', sample(now, 100)) }], now + 1)
  assert.equal(speed.snapshot('all', entries, now).rate, 30)
  assert.equal(speed.snapshot('all', entries, now).today.output, 123)
  assert.equal(speed.history('all', undefined, entries).days[0]?.output, 123)
  speed.receive(id, [{ line: packet(now + 2, run, null) }], now + 2, { key, run })
  assert.equal(speed.overview(entries).machines[0]?.state, 'unavailable')
  speed.authorize(id)
  speed.receive(id, [{ line: packet(now + 3, run, sample(now, 30)) }], now + 3, { key, run })
  assert.equal(speed.overview(entries).machines[0]?.rate, null)
  await speed.stop()
})

test('授权保存后仅匹配原配对；启动时重新核对身份，不向变更过的设备执行命令', async () => {
  const home = await mkdtemp(join(tmpdir(), 'fleet-grants-'))
  const file = join(home, 'grants.json')
  const now = Date.now()
  const speed = new SpeedRuntime(deps, () => now)
  await speed.configure({ speedEnabled: true, speedHistory: false })
  const target = { id, runtimeId, key, online: true, remoteNow: now }
  const calls: string[] = []
  const cli = async (args: readonly string[]) => {
    calls.push(args[0]!)
    return okResult(envelope({ environments: [{ ...env, pairingRevision: 4 }] }))
  }
  const first = new RemoteCollectors(file, cli, speed, Date.now)
  const grant = { id, key, action: 'grant' }
  assert.equal(first.change([target], { ...grant, command: '其他命令' }), false)
  assert.equal(first.change([target], grant), true)
  await flush()
  await first.stop()
  const second = new RemoteCollectors(file, cli, speed, Date.now)
  assert.equal(second.access(target).granted, true)
  second.tick([{ ...target, key: pairingKey({ ...env, pairingRevision: 4 })! }])
  assert.deepEqual(calls, ['environment'])
  await second.stop(); await speed.stop(); await unlink(file); await rmdir(home)
})

test('两台设备共用本轮身份校验，校验失败、过期和撤销后的迟到结果均不得续租或回填', async () => {
  const home = await mkdtemp(join(tmpdir(), 'fleet-lease-'))
  const file = join(home, 'grants.json')
  const time = new FakeTime()
  const speed = new SpeedRuntime(deps, time.now)
  await speed.configure({ speedEnabled: true, speedHistory: false, speedShowNet: false })
  const machines = [env, { ...env, id: pairedDeviceId, runtimeId: id, pairedDeviceId: runtimeId }]
  const targets = () => machines.map(e => ({ ...e, key: pairingKey(e)!, online: true, remoteNow: time.now() }))
  const entries = machines.map(e => ({ state: { id: e.id, name: '模拟', kind: 'remote', online: true } })) as Parameters<typeof speed.overview>[0]
  await writeFile(file, JSON.stringify(targets().map(t => t.key)))
  const handles = new Map<string, { nonce: string; cursor: number }>()
  let lists = 0, renewals = 0, fail = false
  let pending: Promise<void> | undefined
  const cli = new FakeCli(time, async a => {
    if (a[0] === 'environment') {
      lists++
      await pending
      return fail ? errorResult('bad', '无法校验') : okResult(envelope({ environments: machines }))
    }
    const target = machines.find(m => m.id === machineOf(a))!
    const ok = (result: unknown) => okResult(envelope(result, { runtimeId: target.runtimeId }))
    if (a[0] === 'status') return ok({ app: { running: false }, runtime: { state: 'ready', runtimeId: target.runtimeId,
      connectionState: 'connected', remoteUpdateSupport: { installMode: 'unsupported-headless-serve' } } })
    if (a[0] === 'worktree') return ok({ worktrees: [{ hostId: 'local', isMainWorktree: true, isArchived: false,
      path: 'D:\\mock', instanceId: id, identity: { key: 'wt2:local:' + id } }] })
    const handle = 'term_' + target.id
    if (a[1] === 'create') {
      const nonce = /'READY'\+'([0-9a-f]{16})'/.exec(a[a.indexOf('--command') + 1]!)![1]!
      handles.set(handle, { nonce, cursor: 0 })
      return ok({ terminal: { handle } })
    }
    if (a[1] === 'read') {
      const state = handles.get(handle)!
      const tail = state.cursor === 0 ? ['FMREADY' + state.nonce] : [wrap(state.nonce, packet(time.now(), state.nonce, sample(time.now(), 30)))]
      return ok({ terminal: { handle, tail, status: 'running', nextCursor: String(++state.cursor) } })
    }
    if (a[1] === 'send') {
      const text = a[a.indexOf('--text') + 1]!
      if (text === '.') renewals++
      return ok({ send: { accepted: true, handle, bytesWritten: text.length } })
    }
    handles.delete(handle)
    return ok({})
  })
  const collectors = new RemoteCollectors(file, cli.run, speed, time.now)
  const tick = async (ms: number) => { time.advance(ms); collectors.tick(targets()); await flush() }
  const rates = () => speed.overview(entries).machines.map(m => m.rate)
  let release!: () => void
  try {
    await tick(0); await tick(5000)
    assert.deepEqual(rates(), [30, 30])
    assert.equal(lists, 1)
    await tick(5000)
    assert.deepEqual([lists, renewals], [2, 2])
    fail = true
    await tick(10_000)
    assert.deepEqual([lists, renewals, handles.size], [3, 2, 0])
    assert.deepEqual(rates(), [null, null])
    fail = false
    await tick(30_000); await tick(5000)
    assert.deepEqual(rates(), [30, 30])
    pending = new Promise(resolve => { release = resolve })
    await tick(5000)
    assert.equal(lists, 5)
    assert.equal(collectors.change(targets(), { id, key, action: 'revoke' }), true)
    assert.deepEqual(rates(), [null, 30])
    time.advance(5001)
    release(); await flush()
    assert.deepEqual([renewals, handles.size], [2, 0])
    assert.deepEqual(rates(), [null, null])
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), [targets()[1]!.key])
  } finally {
    release?.(); await collectors.stop(); await speed.stop(); await unlink(file); await rmdir(home)
  }
})
