import { readFileSync } from 'node:fs'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import { BEACON_MAX_CHARS, BEACON_PREFIX } from '../src/beacon.ts'
import type { LocalSample } from '../src/model.ts'
import { startFleetMonitor, type FleetMonitor } from '../src/monitor.ts'
import { localDay, sumDays } from '../src/speed/data.ts'
import { encodeSpeed, SPEED_PREFIX } from '../src/speed/pair.ts'
import type { Frame } from '../src/speed/types.ts'
import { diagnosticsFor, envelope, FakeCli, FakeTime, flush, isLogs, localSample, machineOf, okResult } from './helpers.ts'

function frame(now: number): Frame {
  const today = sumDays([], localDay(now), 'all')
  return { rate: 12, estimatedShare: 1, generating: 1, tools: 0, series: Array(300).fill(12),
    estimated: Array(300).fill(12), agents: [], sources: [], today, quotas: [] }
}

async function mount(settings: Record<string, JsonValue> = {}) {
  const time = new FakeTime()
  const host = mockHost({ settings: { speedHistory: false, backgroundMonitoring: false, ...settings } })
  let api!: OrcaWorkerApi
  let monitor!: FleetMonitor
  let sample: LocalSample | null = null
  let scans = 0
  let match = false
  const cli = new FakeCli(time, args => {
    const machine = machineOf(args)
    if (args[0] === 'environment') return okResult(envelope({ environments: [{ id: 'env-a', runtimeId: 'r1', name: '合成设备' }] }))
    if (args[0] === 'diagnostics') return okResult(diagnosticsFor({ collectedAt: time.now(), runtimeId: machine }))
    if (args[1] === 'list') return okResult(envelope({ plugins: [{ pluginKey: 'local.fleet-monitor', status: 'running' }] }))
    if (isLogs('env-a')(args)) {
      const now = time.now()
      const { line } = encodeSpeed({ run: 'remote', seq: now, now, account: '', frame: frame(now),
        measurements: new Map(), cursor: 0, history: [] })
      return okResult(envelope({ pluginKey: match ? args[2] : 'wrong.fleet-monitor', lines: [{ line, ts: now }] }))
    }
    return okResult(envelope(null))
  })
  const mounted = await mountWorker({
    default: async orca => {
      api = orca
      monitor = await startFleetMonitor(orca, {
        now: time.now, wall: time.now, setInterval: time.setInterval, clearInterval: time.clearInterval,
        setTimeout: time.setTimeout, clearTimeout: time.clearTimeout,
        sampler: {
          sample: () => sample = localSample({ t: time.now(), system: { gpu: null, disk: null, battery: null,
            net: { iface: 'eth0', rxBytesPerSec: 55, txBytesPerSec: 22 } } }),
          latest: () => sample
        },
        resolveCli: () => ({ path: '/invented/orca', source: 'bundled', tried: [], error: null }),
        createRunner: () => ({ run: cli.run, stop: () => {} }),
        localName: () => '桌面', runId: () => 'local',
        speed: {
          home: 'fake-home', directory: () => assert.fail('must not touch disk'),
          createScanner: () => ({ scan: async () => {
            scans++
            return { responses: [], agents: [], quotas: [], warnings: [] }
          } }),
          createEngine: () => ({ ingest() {}, frame, history: () => [] })
        }
      })
    },
    deactivate: async () => monitor.stop()
  }, { host })
  await flush()
  return { time, mounted, cli, api, monitor, scans: () => scans, allowKey: () => { match = true } }
}

test('1.5.2 keeps Fleet capabilities and entry, with explicit native opt-ins for Agent Speed', () => {
  const manifest = JSON.parse(readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8'))
  assert.equal(manifest.version, '1.5.2')
  assert.equal(manifest.id, 'fleet-monitor')
  assert.deepEqual(manifest.contributes.panels.map((p: { id: string; entry: string }) => [p.id, p.entry]),
    [['fleet', 'panel/index.html'], ['agent-speed', 'panel/speed/index.html']])
  assert.deepEqual(manifest.capabilities, [{ kind: 'settings:own' }, { kind: 'notifications:show' }])
  const defaults = Object.fromEntries(manifest.contributes.settings.map((s: { key: string; default: unknown }) => [s.key, s.default]))
  assert.equal(defaults.beacon, true)
  for (const key of ['speedEnabled', 'speedShare', 'speedPaired', 'speedWsl']) assert.equal(defaults[key], false)
})

test('native enable only starts collection, independently toggles sharing, and leaves Fleet running on disable', async () => {
  const t = await mount()
  const { time, mounted, api } = t
  time.advance(5000)
  assert.equal(t.scans(), 0)
  assert.equal((await mounted.request('speed.snapshot', { host: 'all' })).enabled, false)
  assert.equal(t.cli.calls.length, 0)
  assert.ok(mounted.logs.every(line => !line.startsWith(SPEED_PREFIX)))
  assert.deepEqual(await mounted.request('speed.enable', {}, { panel: 'agent-speed' }), { enabled: true })
  await flush()
  assert.ok(t.scans() >= 1)
  const view = await mounted.request('speed.snapshot', { host: 'local' })
  assert.equal(view.net?.rx, 55)
  assert.equal(view.net?.history.at(-1), 77)
  assert.equal(view.settings.redline, 2000)
  assert.deepEqual(await mounted.request('speed.history', { host: 'all' }), { days: [] })
  time.advance(5000)
  assert.ok(mounted.logs.every(line => !line.startsWith(SPEED_PREFIX)))
  await api.settings.set('speedShare', true)
  await flush()
  time.advance(5000)
  assert.equal(mounted.logs.filter(line => line.startsWith(SPEED_PREFIX)).length, 1)
  assert.ok(mounted.logs.filter(line => line.startsWith(BEACON_PREFIX)).every(line => line.length <= BEACON_MAX_CHARS && !line.includes('estimated')))
  await api.settings.set('beacon', false)
  await flush()
  time.advance(5000)
  assert.equal(mounted.logs.filter(line => line.startsWith(SPEED_PREFIX)).length, 2)
  await api.settings.set('speedEnabled', false)
  await api.settings.set('beacon', true)
  await flush()
  const scans = t.scans()
  time.advance(10_000)
  assert.equal(t.scans(), scans)
  assert.equal(mounted.logs.filter(line => line.startsWith(SPEED_PREFIX)).length, 2)
  assert.equal(mounted.logs.filter(line => line.startsWith(BEACON_PREFIX)).length, 5)
  assert.equal((await mounted.request('fleet.snapshot')).machines[0]!.id, 'local')
  await mounted.deactivate()
  assert.equal(time.pending, 0)
})

test('startup collection and paired reads use only the matching Fleet log, including a speed-only publisher', async () => {
  const t = await mount({ speedEnabled: true, speedPaired: true, fastIntervalSeconds: 40 })
  assert.ok(t.scans() > 0)
  await t.mounted.request('speed.snapshot', { host: 'all' })
  await t.monitor.poller.whenIdle()
  const rejected = await t.mounted.request('speed.snapshot', { host: 'env-a' })
  assert.equal(rejected.hosts[1]?.online, false)
  assert.equal(rejected.rate, 0)
  t.allowKey()
  t.time.advance(5000)
  await t.monitor.poller.whenIdle()
  const accepted = await t.mounted.request('speed.snapshot', { host: 'env-a' })
  assert.equal(accepted.hosts[1]?.online, true)
  assert.equal(accepted.rate, 12)
  assert.equal(accepted.series.length, 300)
  assert.equal(t.cli.count(isLogs('env-a')), 2)
  assert.ok(t.mounted.logs.every(line => !line.startsWith(SPEED_PREFIX)))
  await t.mounted.deactivate()
  assert.equal(t.time.pending, 0)
})
