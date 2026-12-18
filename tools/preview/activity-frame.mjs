// Boots the real panel (panel/view.mjs) on the invented 1.2 sample (activity-sample.mjs) and puts
// it in one of the 1.2 states, the way a person would get there: open a machine, click Activity,
// type a search, pick a sort, open a row.
//
// Query: state=<one of STATES>, or machine=<id> [tab=activity] [install=open]; theme=light|dark;
// fahrenheit=1 for the Temperatures in Fahrenheit setting; lang=en|zh-CN (the panel's language)
import { applyHealthContrast } from '../../panel/contrast.mjs'
import { createFleetBinding } from '../../panel/fleet-binding.mjs'
import { setLanguage } from '../../panel/i18n.mjs'
import { mountFleetView } from '../../panel/view.mjs'
import { sampleActivitySnapshot, sampleProcesses } from './activity-sample.mjs'
import { STATES } from './activity-states.mjs'
import { sampleSpeed } from './speed-sample.mjs'

const params = new URLSearchParams(location.search)
document.documentElement.lang = setLanguage(params.get('lang') ?? 'en')
const theme = params.get('theme') === 'dark' ? 'dark' : 'light'
document.documentElement.classList.add(theme)
applyHealthContrast()

// A named state, or the old frame's way of asking: machine=<id> (its detail), tab=activity,
// install=open (a basic machine's install row), and nothing for the overview.
const state = STATES[params.get('state') ?? ''] ?? {
  machine: params.get('machine') ?? null,
  tab: params.get('tab') === 'activity' ? 'activity' : undefined,
  install: params.get('install') === 'open'
}
// One clock for the page, so a process's start time (and so its row) is the same in every list.
const base = Date.now()
const snapshot = { ...sampleActivitySnapshot(base, state.scene ?? ''), fahrenheit: params.get('fahrenheit') === '1' }
if (params.has('pc')) {
  const pc = snapshot.machines[0]
  const gb = 2 ** 30
  Object.assign(pc, {
    id: 'local', name: '开发电脑', load: null,
    host: { ...pc.host, platform: 'win32', cpuModel: 'AMD Ryzen 7', cores: 16 },
    cpu: { ...pc.cpu, groups: null },
    memory: { total: 31.2 * gb, used: 12 * gb, available: 19.2 * gb, percent: 38, source: 'orca', reliable: true },
    workspaces: { byCpu: [{ id: 'example', name: 'demo', repo: 'example', cpu: 2, memory: .26 * gb, sessions: 1 }], byMemory: [] },
    system: { net: pc.system.net, winMemory: { available: 19.2 * gb, committed: 14.2 * gb,
      commitLimit: 39.2 * gb, cached: 14.8 * gb, pagedPool: .59 * gb, nonPagedPool: .67 * gb } }
  })
  pc.history.mem = pc.history.mem.map((_, i) => 36 + Math.sin(i / 20) * 2)
}
const speed = sampleSpeed(params)
/** A stand-in for the frame's `window.orca`, answering as the worker does; the real binding
 *  (fleet-binding.mjs) runs over it, so the preview goes through toFleet and watchProcesses. */
const orca = {
  api: Object.freeze({ major: 1, minor: 6 }),
  host: { has: () => false },
  plugin: {
    request(name, input) {
      if (name === 'speed.snapshot') {
        const host = input.host
        const peer = { id: host, name: host, online: !params.has('stale'), ageMs: 0 }
        return Promise.resolve({ ...speed, selected: params.has('unpaired') ? 'local' : host, hosts: [peer] })
      }
      if (name === 'speed.open') {
        location.href = '../speed-panel-preview.html' + (params.has('off') ? '?off' : '')
        return Promise.resolve({ opened: true })
      }
      if (name === 'fleet.snapshot') return Promise.resolve({ ...snapshot, seq: 1 })
      if (name === 'fleet.heartbeat') return Promise.resolve({ ok: true, mode: 'fast', seq: 1 })
      if (name === 'fleet.processes') return state.loading ? new Promise(() => {}) : Promise.resolve(sampleProcesses(input?.id, base))
      return Promise.reject(Object.assign(new Error(`no handler for ${name}`), { code: 'unknown_method' }))
    },
    on: () => ({ dispose() {} })
  }
}
const binding = createFleetBinding(orca)
const panel = mountFleetView(document.getElementById('app'), { binding })
await binding.ready

const frame = () => new Promise((resolve) => requestAnimationFrame(() => resolve()))
async function act() {
  if (state.machine) panel.show(state.machine)
  if (state.tab) panel.showTab(state.tab)
  if (state.install) document.querySelector('[data-action="install"]')?.click()
  await frame()
  if (state.search) {
    const input = document.querySelector('[data-input="search"]')
    input.value = state.search
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }
  if (state.sort) {
    const select = document.querySelector('[data-input="sort"]')
    select.value = state.sort
    select.dispatchEvent(new Event('change', { bubbles: true }))
  }
  // The first list arrives a moment after the tab opens.
  if (state.tab && !state.loading) for (let i = 0; i < 50 && !document.querySelector('.fm-proc-row, .fm-proc-empty'); i += 1) await frame()
  if (state.open !== undefined) document.querySelectorAll('.fm-proc-row')[state.open]?.click()
  // Nothing keeps focus or hover in a picture.
  document.activeElement?.blur?.()
  await frame()
  await frame()
  document.documentElement.setAttribute('data-preview-ready', '')
}
void act()
