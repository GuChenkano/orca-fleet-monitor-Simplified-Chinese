// A machine marked lost keeps its last reading in words; those words follow a change of language,
// however it stopped (src/poller.ts LOST_MEMORY).
import { assert, test } from 'orca/testing'
import { setLanguage } from '../panel/i18n.mjs'
import type { CommandResult } from '../src/cli.ts'
import { encodeBeacon } from '../src/beacon.ts'
import { FleetPoller } from '../src/poller.ts'
import { readSettings } from '../src/settings.ts'
import { diagnosticsFor, envelope, FakeTime, flush, localSample, macMemory, machineOf, okResult, timeoutResult } from './helpers.ts'

const GIB = 2 ** 30
const START = 1_800_000_000_000
const KEY = 'example-owner.fleet-monitor'
const warning = macMemory({ used: 15.1 * GIB, app: 9.6 * GIB, pressure: 'warning', availablePercent: 12, swapUsed: 6.2 * GIB, swapTotal: 7 * GIB })

function fleet(options: { hang: () => boolean; writingUntil: () => number }) {
  const time = new FakeTime(START)
  const lost: any[] = []
  const logs = () => {
    const since = START - 10 * 60_000
    const total = Math.floor((Math.min(time.now(), options.writingUntil()) - since) / 5_000)
    const lines = []
    for (let q = Math.max(1, total - 199); q <= total; q += 1) {
      const t = since + q * 5_000
      lines.push({ ts: t + 2, level: 'info', line: encodeBeacon(localSample({ t, platform: 'darwin', macMemory: warning }), { run: 'run-a', seq: q, intervalMs: 5_000 })! })
    }
    return envelope({ pluginKey: KEY, lines, cursor: 'c:1' })
  }
  const answer = (args: string[]) => {
    const machine = machineOf(args)
    if (args[0] === 'environment') return okResult(envelope({ environments: [{ id: 'env-mini', name: 'Mac mini', runtimeId: 'rt-mini' }] }, { runtimeId: 'rt-local' }))
    if (args[0] === 'host') return okResult(envelope({ hosts: [] }))
    if (args[0] === 'diagnostics') return okResult(machine === 'local' ? diagnosticsFor({ collectedAt: time.now(), runtimeId: 'rt-local', memorySource: 'memory-pressure' }) : diagnosticsFor({ collectedAt: time.now(), runtimeId: 'rt-mini', memoryPercent: 40, memorySource: 'memory-pressure' }))
    if (args[0] === 'plugin' && args[1] === 'list') return okResult(envelope({ plugins: machine !== 'local' ? [{ pluginKey: KEY, status: 'running', isDev: false }] : [] }))
    if (args[0] === 'plugin' && args[1] === 'logs') return okResult(logs())
    return okResult(envelope(null))
  }
  const run = (args: readonly string[]) =>
    new Promise<CommandResult>((resolve) => {
      const list = [...args]
      if (machineOf(list) === 'env-mini' && options.hang()) time.setTimeout(() => resolve(timeoutResult()), 15_000)
      else time.setTimeout(() => resolve({ ...answer(list), durationMs: 350 }), 350)
    })
  const sampleNow = () => localSample({ t: time.now(), platform: 'darwin', macMemory: null })
  let sample = sampleNow()
  const settings = readSettings({})
  const poller = new FleetPoller({ run, now: time.now, localSample: () => sample, localName: () => 'desk', localPlatform: 'darwin', pluginId: 'fleet-monitor', onMemoryLost: (e: any) => lost.push(e) }, settings)
  time.setInterval(() => poller.tick(), 1_000)
  time.setInterval(() => { sample = sampleNow(); poller.onLocalSample() }, 5_000)
  poller.tick()
  const advance = async (ms: number) => { for (let done = 0; done < ms; done += 50) { time.advance(50); await flush(2) } }
  return { time, lost, poller, settings, advance, machine: () => poller.entries().find((e: any) => e.state.id === 'env-mini')!.state }
}


for (const scenario of ['stale only', 'stale then unanswered', 'unanswered only']) {
  test(`a lost reading's summary is said again in the new language: ${scenario}`, async () => {
    setLanguage('en')
    try {
      let hang = false
      let writing = Number.POSITIVE_INFINITY
      const sim = fleet({ hang: () => hang, writingUntil: () => writing })
      await sim.advance(3 * 60_000)
      if (scenario !== 'unanswered only') {
        writing = sim.time.now()
        await sim.advance(60_000)
      }
      if (scenario !== 'stale only') {
        hang = true
        await sim.advance(5 * 60_000)
      }
      const before = sim.machine()
      assert.ok(before.lost, 'the machine is marked lost')
      assert.match(before.lost!.summary, /memory pressure warning/)
      if (scenario === 'stale then unanswered') assert.equal(before.lost!.how, 'unanswered')
      setLanguage('de')
      sim.poller.updateSettings(sim.settings)
      const after = sim.machine()
      assert.match(after.lost!.summary, /Speicherdruck/)
      assert.ok(!/memory pressure/.test(JSON.stringify(after.health.reasons)), JSON.stringify(after.health.reasons))
      sim.poller.stop()
    } finally {
      setLanguage('en')
    }
  })
}
