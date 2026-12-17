// A stand-in for the `window.orca` an Orca panel frame gets, answering the panel's requests with
// the invented sample fleet. Only what the Fleet Monitor panel uses is here.
import { sampleSnapshot } from './sample-fleet.mjs'
import { sampleSpeed } from './speed-sample.mjs'

/**
 * state: live | empty | connecting | loading (never answers) | error (worker unreachable)
 * live: true posts a changing update every 2 s, as the worker does while a panel is open.
 */
export function createFakeOrca({ state = 'live', live = false, now = () => Date.now(), external = true, version = null } = {}) {
  const handlers = new Map()
  let seq = 1
  let snapshot = null
  const requests = []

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
