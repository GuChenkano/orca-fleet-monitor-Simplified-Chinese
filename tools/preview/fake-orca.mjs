// A stand-in for the `window.orca` an Orca panel frame gets, answering the panel's requests with
// the invented sample fleet. Only what the Fleet Monitor panel uses is here.
import { sampleSnapshot } from './sample-fleet.mjs'
import { sampleSpeed } from './speed-sample.mjs'

/**
 * state: live | empty | connecting | loading (never answers) | error (worker unreachable)
 * live: true posts a changing update every 2 s, as the worker does while a panel is open.
 */
export function createFakeOrca({ state = 'live', live = false, now = () => Date.now(), external = true, version = null, orcaVersion = null } = {}) {
  const handlers = new Map()
  let seq = 1
  let snapshot = null
  const requests = []
  const started = now()
  const speedHistory = new Map()

  /** 合成预览数据：每台设备有自己的历史和随秒变化的并发，实际插件不使用这些值。 */
  function speedOverview() {
    const at = now()
    const step = live ? Math.floor((at - started) / 1000) : 0
    return { now: at, machines: sampleSnapshot(state, at).machines.map((m, index) => {
      const id = m.kind === 'local' ? 'local' : m.id
      const status = !m.online ? 'offline' : m.id === 'ci' ? 'unavailable' : 'ready'
      if (status !== 'ready') return { id, state: status, rate: null, requests: null, estimated: false, history: null }
      const phases = [2, 3, 1, 0, 0, 2, 4, 1, 3, 0, 1, 2]
      const active = phases[(step + index * 3) % phases.length]
      const rate = active === 0 ? 0 : Math.round((12 + index * 8 + Math.sin(step / 2) * 9) * active)
      let history = speedHistory.get(id)
      if (!history) {
        history = { since: started - 29 * 60_000, t: [], rate: [], requests: [] }
        for (let minute = 29; minute > 0; minute--) {
          const count = phases[(minute + index * 3) % phases.length]
          history.t.push(started - minute * 60_000)
          history.rate.push(count ? Math.round((15 + index * 8 + Math.sin(minute) * 9) * count) : 0)
          history.requests.push(count)
        }
        speedHistory.set(id, history)
      }
      if (at > (history.t.at(-1) ?? 0)) {
        // 合成预览也遵循每分钟至多两个点的约定，避免在同一桶内产生重复动画键。
        const columns = [history.t, history.rate, history.requests]
        if (Math.floor(history.t.at(-2) / 60_000) === Math.floor(at / 60_000)) {
          const remove = history.rate.at(-1) > history.rate.at(-2) ? -2 : -1
          for (const column of columns) column.splice(remove, 1)
        }
        history.t.push(at); history.rate.push(rate); history.requests.push(active)
        while (history.t[0] < at - 30 * 60_000) for (const column of columns) column.shift()
      }
      return { id, state: status, rate, requests: active, estimated: id === 'local' && rate > 0, history }
    }) }
  }

  function post(event, payload) {
    for (const handler of handlers.get(event) ?? []) handler(payload)
  }

  if (live && state !== 'loading' && state !== 'error') {
    setInterval(() => {
      if (!snapshot) return
      seq += 1
      const t = now()
      const machines = snapshot.machines.map(({ history, ...m }) => {
        if (!m.online || typeof m.cpu.percent !== 'number') return m
        const cpu = Math.min(100, Math.max(0, m.cpu.percent + (Math.random() - 0.5) * 6))
        return { ...m, lastSeenAt: t, cpu: { ...m.cpu, percent: cpu, perCore: m.cpu.perCore?.map((v) => Math.min(100, Math.max(0, v + (Math.random() - 0.5) * 8))) ?? null } }
      })
      const appended = {}
      for (const m of machines) {
        if (m.online && typeof m.cpu.percent === 'number') appended[m.id] = { t: [t], cpu: [Math.round(m.cpu.percent * 10) / 10], mem: [m.memory?.percent ?? null] }
      }
      snapshot = { ...snapshot, machines: snapshot.machines.map((m, i) => ({ ...machines[i], history: m.history })) }
      post('fleet.update', { ...snapshot, seq, generatedAt: t, recentMs: 30_000, machines, appended })
    }, 2_000)
  }

  const orca = {
    api: Object.freeze({ major: 1, minor: 6 }),
    locale: 'en',
    // As in the desktop app: `shell.openExternal` is offered (the browser client has none).
    host: { has: (name) => external && name === 'shell.openExternal' },
    shell: {
      openExternal(url) {
        requests.push({ name: 'shell.openExternal', input: { url } })
        return Promise.resolve({ opened: true })
      }
    },
    plugin: {
      request(name, input) {
        requests.push({ name, input })
        if (name === 'speed.overview') return Promise.resolve(speedOverview())
        if (name === 'speed.snapshot') return Promise.resolve({ ...sampleSpeed(new URLSearchParams()),
          selected: input.host, hosts: [{ id: input.host, online: true, ageMs: 0 }] })
        if (name === 'speed.open') {
          location.href = '../speed-panel-preview.html'
          return Promise.resolve({ opened: true })
        }
        if (name === 'fleet.snapshot') {
          if (state === 'loading') return new Promise(() => {})
          if (state === 'error') return Promise.reject(Object.assign(new Error('The plugin worker is not running'), { code: 'unavailable' }))
          snapshot = { ...sampleSnapshot(state, now()), seq }
          // Versions only when asked for (captures leave them out): this computer's at the foot of the
          // panel, the same on every paired machine but the Mac mini, which runs one too old to say.
          if (version) {
            snapshot = {
              ...snapshot,
              cli: { ...snapshot.cli, version },
              // A worker of 1.4 says null for a beacon that names no version (from before 1.4).
              machines: snapshot.machines.map((m) => (m.kind === 'remote' ? { ...m, beacon: { ...m.beacon, version: m.id === 'mini' ? null : version } } : m))
            }
          }
          // Orca's own version only when asked for too: every machine on it but the Mac mini, one
          // patch release behind, and ci-runner-02, whose Orca has not said yet.
          if (orcaVersion) {
            const older = orcaVersion.replace(/(\d+)$/, (patch) => String(Math.max(0, Number(patch) - 1)))
            snapshot = {
              ...snapshot,
              machines: snapshot.machines.map((m) => (m.id === 'ci' ? m : { ...m, orcaVersion: m.id === 'mini' ? older : orcaVersion }))
            }
          }
          return Promise.resolve(snapshot)
        }
        if (name === 'fleet.heartbeat') return Promise.resolve({ ok: true, mode: 'fast', seq })
        if (name === 'fleet.retry') return Promise.resolve({ ok: true })
        return Promise.reject(Object.assign(new Error(`no handler for ${name}`), { code: 'unknown_method' }))
      },
      on(event, handler) {
        if (!handlers.has(event)) handlers.set(event, new Set())
        handlers.get(event).add(handler)
        return { dispose: () => handlers.get(event)?.delete(handler) }
      }
    }
  }
  return { orca, requests }
}
