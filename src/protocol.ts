// The panel <-> worker contract, declared once so the worker type-checks against it.
// The html panel (panel/*.mjs) follows the same names by hand.
import type { FleetSnapshot, FleetUpdate, ProcessList } from './model.ts'
import type { Daily, SpeedOverview, SpeedView } from './speed/types.ts'

export {}

declare module 'orca' {
  // oxlint-disable-next-line typescript/consistent-type-definitions -- declaration merging needs an interface
  interface PluginRequests {
    /** The whole fleet with its history. Counts as a heartbeat. */
    'fleet.snapshot': { input: { locale?: string } | undefined; output: FleetSnapshot }
    /** "A panel is open": keeps fast polling on for about 15 s more. */
    'fleet.heartbeat': { input: { locale?: string } | undefined; output: { ok: true; mode: 'fast' | 'slow'; seq: number } }
    /** "Retry connection" on an offline machine: read it now rather than after its back-off. */
    'fleet.retry': { input: { id: string }; output: { ok: boolean } }
    /** "Star on GitHub", pressed: stars this plugin's repository with the person's own `gh`.
     *  `starred` is false wherever that could not be done (the panel then opens the page). */
    'fleet.star': { output: { starred: boolean } }
    /** One machine's processes: this computer's whole list (read while asked), or a paired Mac's
     *  newest top list. Counts as a heartbeat. */
    'fleet.processes': { input: { id: string }; output: ProcessList }
    'speed.remote': { input: { id: string; key: string; action: 'grant' | 'revoke' | 'reconnect' }; output: { ok: boolean } }
    'speed.open': { input: Record<string, never>; output: { opened: boolean } }
    'speed.overview': { output: SpeedOverview }
    'speed.snapshot': { input: { host: string; locale?: string }; output: SpeedView }
    'speed.history': { input: { host: string; source?: string }; output: { days: Daily[] } }
    'speed.enable': { input: Record<string, never>; output: { enabled: boolean } }
  }
  // oxlint-disable-next-line typescript/consistent-type-definitions -- declaration merging needs an interface
  interface PluginPanelEvents {
    /** Posted after a poll changes anything, at most about once a second. */
    'fleet.update': FleetUpdate
  }
}
