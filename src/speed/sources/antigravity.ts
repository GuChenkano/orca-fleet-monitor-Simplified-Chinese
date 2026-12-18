// Antigravity's public metric fields, agent-speed METRICS §4.8 (MIT, © 2026 zoefix).
// Only small metadata blobs are selected. In particular, never select steps.step_payload.
import type { DatabaseSync } from 'node:sqlite'
import { basename } from 'node:path'
import { project, Session, tag, tokens } from './session.ts'

type Field = number | Uint8Array
type Proto = Map<number, Field[]>

function variable(bytes: Uint8Array, i: number) {
  let value = 0
  for (let shift = 0; shift < 70 && i < bytes.length; shift += 7) {
    const b = bytes[i++]
    value += (b & 127) * 2 ** shift
    if (!(b & 128)) return { value, i }
  }
  throw new Error('Invalid varint')
}

function decode(bytes?: Field): Proto {
  const fields: Proto = new Map()
  if (!(bytes instanceof Uint8Array)) return fields
  for (let i = 0; i < bytes.length;) {
    const key = variable(bytes, i)
    i = key.i
    const id = key.value >>> 3
    const type = key.value & 7
    if (!id || ![0, 1, 2, 5].includes(type)) throw new Error('Invalid field')
    if (type === 0 || type === 2) {
      const item = variable(bytes, i)
      i = item.i
      const value = type === 0 ? item.value : bytes.subarray(i, i + item.value)
      if (type === 2) i += item.value
      if (!fields.has(id)) fields.set(id, [])
      fields.get(id)!.push(value)
    } else i += type === 1 ? 8 : 4
    if (i > bytes.length) throw new Error('Truncated field')
  }
  return fields
}

const last = (p: Proto, id: number) => p.get(id)?.at(-1)
const num = (p: Proto, id: number) => typeof last(p, id) === 'number' ? last(p, id) as number : 0
function text(p: Proto, id: number) {
  const b = last(p, id)
  return b instanceof Uint8Array ? Buffer.from(b).toString() : ''
}
function time(p: Proto, id: number) {
  const stamp = decode(last(p, id))
  const sec = num(stamp, 1)
  const nanos = num(stamp, 2)
  return sec && sec < 2 ** 63 ? sec * 1000 + (nanos < 1e9 ? Math.trunc(nanos / 1e6) : 0) : null
}

export class Antigravity extends Session {
  cursor = -1
  paging = false
  models = new Map<number, string>()
  executors: { idx: number; done: boolean; model: string; effort: string }[] = []
  created: number | null = null

  page(db: DatabaseSync) {
    const id = basename(this.owner, '.db').toLowerCase()
    const has = (name: string) => db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name)
    if (!this.paging) {
      if (has('trajectory_metadata_blob')) {
        const row = db.prepare('SELECT data FROM trajectory_metadata_blob WHERE length(data)<=1048576 ORDER BY rowid LIMIT 1').get()
        if (row?.data instanceof Uint8Array) {
          const p = decode(row.data)
          this.created = time(p, 2)
          if (this.created) this.touch(this.created)
          this.identify(id, text(p, 5).toLowerCase())
          const uri = text(p, 7) || text(decode(p.get(1)?.[0]), 1)
          this.agent.project = project(decodeURIComponent(uri))
        }
      }
      if (has('gen_metadata')) {
        const rows = db.prepare('SELECT data FROM gen_metadata WHERE length(data)<=1048576 ORDER BY idx,rowid')
        for (const row of rows.iterate()) {
          if (!(row.data instanceof Uint8Array)) continue
          try {
            const gen = decode(row.data)
            const model = decode(last(gen, 1))
            const name = tag(text(model, 19)) || tag(text(model, 21))
            for (const field of gen.get(2) ?? []) {
              if (typeof field === 'number') {
                if (!this.models.has(field)) this.models.set(field, name)
              } else for (let i = 0; i < field.length;) {
                const entry = variable(field, i)
                if (!this.models.has(entry.value)) this.models.set(entry.value, name)
                i = entry.i
              }
            }
          } catch { this.ledger.warnings.add('speed.warning.modelMetadata') }
        }
      }
      if (has('executor_metadata')) {
        this.executors = []
        for (const row of db.prepare('SELECT data FROM executor_metadata WHERE length(data)<=1048576 ORDER BY idx').iterate()) {
          if (!(row.data instanceof Uint8Array)) continue
          const ex = decode(row.data)
          const config = decode(last(decode(last(ex, 10)), 1))
          this.executors.push({ idx: num(ex, 3) | 0, done: !!num(ex, 1), model: tag(text(config, 28)),
            effort: ['', 'low', 'medium', 'high'][num(decode(last(config, 56)), 19)] || '' })
        }
        this.executors.sort((a, b) => a.idx - b.idx)
      }
    }
    const steps = db.prepare('SELECT idx,step_type,status,CASE WHEN length(metadata)<=1048576 THEN metadata END data ' +
      'FROM steps WHERE idx>? ORDER BY idx,rowid LIMIT 512')
    let n = 0
    for (const row of steps.iterate(this.paging ? this.cursor : Math.max(-1, this.cursor - 64))) {
      n++
      const idx = Number(row.idx)
      this.cursor = idx
      if (!(row.data instanceof Uint8Array)) continue
      try {
        const step = decode(row.data)
        const u = decode(last(step, 9))
        const [input, out, cache, reasoning, reply] = [2, 3, 5, 9, 10].map(k => num(u, k))
        if (Math.max(input, out, cache, reasoning, reply) > 10_000_000) continue
        const times = [1, 6, 7, 8, 22, 32].map(k => time(step, k))
        const [created, , finished, completed, chunk] = times
        if (this.created && created && created < this.created - 2000) continue
        const latest = Math.max(...times.map(t => t ?? 0))
        if (latest) this.touch(latest)
        const exec = this.executors.find(x => x.idx >= idx)
        const open = [1, 2, 8, 9, 11].includes(Number(row.status))
        const failed = [6, 7, 12].includes(Number(row.status))
        if (this.executors.some(x => x.done && x.idx >= idx)) this.phase('idle')
        else if (row.step_type === 15 && open || row.step_type === 14 && !failed) this.phase('generating', created)
        else if (row.step_type !== 14 && row.step_type !== 15 && open) this.phase('tools')
        else if (row.step_type !== 15 && row.status === 3) this.phase('generating', completed ?? created)
        else this.phase('idle')
        if (row.step_type !== 15 || open || !latest || !(input || out || cache || reasoning || reply)) continue
        const c = this.claim(text(u, 11) || text(u, 7) || id + ':' + idx)
        if (!c) continue
        const model = this.models.get(idx) || exec?.model || ''
        this.agent.model = model || this.agent.model
        this.agent.effort = model.match(/-(low|medium|high|xhigh)$/)?.[1] || exec?.effort
        const end = finished ?? chunk ?? completed
        this.emit(c, end ?? latest, { ...tokens(input + cache, out || reasoning + reply, cache, 0, reasoning),
          model, startMs: end && !failed ? created : null })
      } catch { this.ledger.warnings.add('speed.warning.sessionMetadata') }
    }
    this.ledger.observe(this.agent)
    this.paging = n === 512
    return !this.paging
  }
}
