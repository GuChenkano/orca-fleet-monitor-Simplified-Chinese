// Local Hermes Agent logs, agent-speed METRICS §4.15 (MIT, © 2026 zoefix).
import { Session, tag, timestamp, tokens } from './session.ts'
import type { Ledger } from './session.ts'

const lineFormat = /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d,\d{3}) (INFO|WARNING|ERROR)(?: \[(.+?)\])? agent\.(turn_context|conversation_loop): (.*)$/s
const apiFormat = /^API call #(\d+): model=(.*?) provider=([^ ]*) in=(-?\d+|\?) out=(-?\d+|\?) total=(?:-?\d+|\?) latency=(-?\d+(?:\.\d+)?)s(?: cache=(-?\d+)\/-?\d+ \(-?\d+%\))?(?: write=(-?\d+))?(?: .*)?$/s

export function hermes(ledger: Ledger, sessions: Map<string, Session>, folder: string, line: string) {
  const match = lineFormat.exec(line)
  if (!match) return
  const [, stamp, level, id = '', logger, body] = match
  const start = level === 'INFO' && logger === 'turn_context' &&
    /^conversation turn: session=[^ ]* model=(.*?) provider=[^ ]* platform=[^ ]* history=-?\d+ msg=/s.exec(body)
  const api = level === 'INFO' && logger === 'conversation_loop' && apiFormat.exec(body)
  const end = logger === 'conversation_loop' && (level === 'ERROR'
    ? /^(?:\[.*?\] *)?(?:API call failed after |Non-retryable client error: )/.test(body)
    : /^(?:Turn ended: |Turn ended with pending tool result)/.test(body))
  if (!start && !api && !end) return
  const local = stamp.replace(' ', 'T').replace(',', '.')
  if (timestamp(local + 'Z') === null) return
  const t = Date.parse(local)
  const key = folder + '#' + id
  let session = sessions.get(key)
  if (!session) {
    session = new Session(ledger, 'hermes', key)
    sessions.set(key, session)
  }
  session.touch(t)
  if (start) {
    session.agent.model = tag(start[1]) || session.agent.model
    session.phase('generating', t)
  } else if (end) session.phase('idle')
  else if (api) {
    const [, n, model, provider, input, output, latency, read, write] = api
    const c = session.claim(id + ':' + n + ':' + stamp)
    if (!c || c.reading) return
    session.agent.model = tag(model) || session.agent.model
    if (session.agent.phase === 'generating') session.phase('generating', t)
    if (input !== '?' && output !== '?' && (+input > 0 || +output > 0)) {
      const [seconds, fraction = ''] = latency.split('.')
      const duration = Number(seconds + fraction.padEnd(3, '0').slice(0, 3))
      session.emit(c, t, { ...tokens(+input, +output, +(read || 0), +(write || 0)),
        provider: provider !== 'unknown' && tag(provider) || undefined, model: tag(model),
        startMs: latency.startsWith('-') ? null : t - duration })
    }
  }
  ledger.observe(session.agent)
}
