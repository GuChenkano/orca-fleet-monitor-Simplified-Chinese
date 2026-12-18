// 只用隔离的合成会话、模拟配对和安装路径，不接触终端或真实配置。
import assert from 'node:assert/strict'
import { test } from 'orca/testing'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DirectPages, summary } from '../src/speed/collector.ts'
import { digest } from '../src/speed/data.ts'
import { createEngine } from '../src/speed/engine.ts'
import { grantPath, pairingKey } from '../src/speed/identity.ts'
import { decodeSpeed, encodeSpeed, rememberMeasurements, SPEED_PREFIX, type Measurement } from '../src/speed/pair.ts'
import { collectorLines, RemoteCollectors } from '../src/speed/remote.ts'
import { SpeedRuntime } from '../src/speed/runtime.ts'
import { createScanner } from '../src/speed/sources.ts'
import type { MachineEntry } from '../src/poller.ts'

const now = new Date(2026, 0, 7, 12).valueOf()
const run = '1234567812345678'
const id = '11111111-1111-4111-8111-111111111111'
const runtimeId = '22222222-2222-4222-8222-222222222222'
const pair = { id, runtimeId, pairedDeviceId: '33333333-3333-4333-8333-333333333333', pairingRevision: 5 }
const key = pairingKey(pair)!
const target = { id, runtimeId, key, remoteNow: now, online: true }
const entries = [{ state: { kind: 'remote', id, name: '模拟机', online: true } }] as MachineEntry[]
const row = (time: number, type: string, payload: unknown) => JSON.stringify({ timestamp: new Date(time).toISOString(), type, payload }) + '\n'
function record(i: number, output = 30) {
  const end = now - i * 100
  const usage = { input_tokens: 20, output_tokens: output }
  const modern = row(end, 'token_usage_record', { response_id: 'response-' + i, usage })
  const old = row(end, 'event_msg', { type: 'token_count', info: { last_token_usage: usage } })
  return row(end - 1500, 'event_msg', { type: 'task_started' }) + modern + old + modern
}
async function put(path: string, data: string) {
  await fs.mkdir(dirname(path), { recursive: true })
  await fs.writeFile(path, data)
}
async function isolated(check: (base: string) => Promise<void>) {
  const base = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'fleet-scope-')))
  try { await check(base) } finally { await fs.rm(base, { recursive: true, force: true }) }
}

test('正式安装跨内容哈希共享撤销和失败重试，隔离其他用户、发布者、配置、配对及开发树', () => isolated(async home => {
  const speed = new SpeedRuntime({ home, createEngine, createScanner, directory: () => assert.fail() }, () => now)
  await speed.configure({ speedEnabled: true, speedHistory: false, speedShowNet: false })
  const file = (version: string, publisher = 'owner', config = 'profile') => join(home, config, 'plugins', publisher + '.fleet-monitor', version, 'src', 'worker.ts')
  const a = file('a'.repeat(64)), b = file('b'.repeat(64))
  const path = grantPath(home, a)
  assert.equal(path, grantPath(home, b))
  assert.equal(path, grantPath(home, file('current')))
  assert.notEqual(path, grantPath(home, file('a'.repeat(64), 'other')))
  assert.notEqual(path, grantPath(home, file('b'.repeat(64), 'owner', 'other')))
  assert.notEqual(path, grantPath(join(home, 'other'), a))
  assert.notEqual(grantPath(home, file('dev-a')), grantPath(home, file('dev-b')))
  assert.notEqual(path, grantPath(home, file('dev-a')))
  const load = (worker: string) => new RemoteCollectors(grantPath(home, worker), () => assert.fail(), speed, () => now, async () => [])
  const change = (c: RemoteCollectors, action: string) => c.change([target], { id, key, action })
  await put(join(dirname(path), 'paired-' + digest(a) + '.json'), JSON.stringify([key]))
  const first = load(a)
  assert.equal(first.access(target).granted, false)
  assert.equal(change(first, 'grant'), true)
  await first.stop()
  const second = load(b)
  assert.equal(second.access(target).granted, true)
  assert.equal(second.access({ ...target, key: pairingKey({ ...pair, pairingRevision: 6 })! }).granted, false)
  assert.equal(change(second, 'grant'), true)
  await fs.mkdir(path + '.tmp')
  assert.equal(change(second, 'revoke'), false)
  assert.equal(second.enabled(key), false)
  assert.equal(second.access(target).state, 'revokePending')
  await fs.rmdir(path + '.tmp')
  assert.equal(change(second, 'revoke'), true)
  await second.stop()
  assert.equal(load(a).access(target).granted, false)
  assert.equal(load(b).access(target).granted, false)
  await speed.stop()
}))

test('跨页直采、轮换、追加、重启、重现及停存：按响应去重，历史不补实时速率，分享不带直采页', () => isolated(async base => {
  const home = join(base, 'profile'), path = join(home, '.codex/sessions/rollout.jsonl')
  const series = (n: number, offset = 0) => Array.from({ length: n }, (_, i) => record(offset + i)).join('')
  let time = now
  for (const persist of [true, false]) {
    const speed = new SpeedRuntime({ home: join(base, 'host'), createEngine, createScanner,
      directory: () => persist ? join(base, 'history') : assert.fail() }, () => time)
    const restart = async () => {
      await speed.stop()
      await speed.configure({ speedEnabled: true, speedHistory: persist, speedShowNet: false })
      speed.authorize(id, key)
    }
    const saved = () => speed.history(id, 'codex', entries).days.map(r => [r.requests, r.output])
    const view = () => speed.snapshot(id, entries, time)
    const send = async (body: string) => {
      speed.disconnect(id)
      await put(path, body)
      const batch = await createScanner().scan({ home, now: time, defaultPathsOnly: true, sources: ['codex'] })
      const engine = createEngine(), pages = new DirectPages(), measurements = new Map<string, Measurement>()
      pages.add(engine.ingest(batch))
      rememberMeasurements(measurements, batch.responses, time)
      const frame = summary(engine.frame(time))
      const seen = new Set<string>()
      for (let seq = 1; seq <= 10; seq++) {
        const { line } = encodeSpeed({ run, seq, now: time, frame, account: '', measurements, history: engine.history(), cursor: 0 })
        assert.doesNotMatch(line, /parts/)
        const text = pages.encode(line, frame)
        const lines = collectorLines(`FM${run}:${text};`, run)
        assert.equal(lines.length, 1)
        assert.doesNotMatch(lines[0].line, /response-|rollout|profile|session_meta/)
        const packet = decodeSpeed(lines[0].line, run)!
        for (const item of packet.parts ?? []) seen.add(item[2])
        if (seq === 1) {
          const wire = JSON.parse(lines[0].line.slice(SPEED_PREFIX.length))
          for (const part of [[...wire.parts[0], '正文'], ['2026-01-07', 'codex', 'response-id', 1, 1, 1, 1, null]]) {
            assert.equal(decodeSpeed(SPEED_PREFIX + JSON.stringify({ ...wire, parts: [part] }), run), null)
          }
        }
        assert.equal(speed.receive(id, lines, time, { key, run }), true)
        assert.equal(speed.receive(id, lines, time, { key, run }), false)
        if (seen.size === batch.responses.length) break
      }
      assert.equal(seen.size, batch.responses.length)
      return frame
    }
    time = now
    try {
      await restart()
      await send(series(400))
      assert.ok(view().rate > 0)
      assert.deepEqual(saved(), [[400, 12000]])
      time += 60_000
      await send(series(275, 125))
      assert.equal(view().rate, 0)
      assert.deepEqual(saved(), [[400, 12000]])
      assert.equal(view().today.output, 12000)
      if (persist) await restart()
      assert.deepEqual(saved(), [[400, 12000]])
      const extra = record(600, 73)
      await send(series(275, 125) + extra + extra)
      assert.deepEqual(saved(), [[401, 12073]])
      assert.equal(view().today.output, 12073)
      await send(series(400) + extra)
      assert.deepEqual(saved(), [[401, 12073]])
      speed.authorize(id)
      assert.equal(view().sampled, false)
      await restart()
      assert.deepEqual(saved(), persist ? [[401, 12073]] : [])
    } finally { await speed.stop() }
  }
}))
