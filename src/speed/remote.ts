import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { inflateRawSync } from 'node:zlib'
import type { CommandRunner } from '../cli.ts'
import { parseEnvelope, parseEnvironments, record, type EnvironmentEntry } from '../parse.ts'
import { fingerprint } from './data.ts'
import { type Pairing, PAIRING_CHECK_MS, uuid } from './identity.ts'
import { DIRECT_MAX_CHARS, SPEED_TTL } from './pair.ts'
import { collectorProgram } from './program.ts'
import type { SpeedRuntime } from './runtime.ts'
import type { RemoteAccess } from './types.ts'

// 命令只对已验证的配对 ID 和本次创建的终端句柄执行。任何输出都不进入日志、错误提示或设置。
const unavailable = new Error('配对通道不可用')
const unsupported = new Error('需要无头 Windows Orca、可用工作区和 Node.js 24')
const POLL_MS = 5_000
const RENEW_MS = 10_000
type Verify = (target: Pairing) => Promise<void>

/** 只解析本批次的有界压缩数据，不接受终端里碰巧出现的日志、命令回显或其他批次。 */
export function collectorLines(text: string, run: string): { line: string }[] {
  if (!/^[a-f0-9]{16}$/.test(run) || text.length > 256_000) return []
  const lines = []
  for (const [, body] of text.matchAll(new RegExp(`FM${run}:([A-Za-z0-9+/=]{1,10000});`, 'g'))) {
    if (lines.length >= 20) break
    try {
      const line = inflateRawSync(Buffer.from(body, 'base64'), { maxOutputLength: DIRECT_MAX_CHARS }).toString('utf8')
      lines.push({ line })
    } catch { /* 丢弃损坏或超出上限的帧 */ }
  }
  return lines
}

// 一台设备只有一个临时终端。每五秒按游标批读秒级帧；断线后不再续租，远端最多 25 秒退出。
class Collector {
  private cli: CommandRunner
  private now: () => number
  private speed: SpeedRuntime
  private run = randomBytes(8).toString('hex')
  private handle = ''
  private cursor = 0
  private renew = 0
  private last = 0
  private cancelled = false
  private partial = ''
  private pending: Promise<void> | null = null
  target: Pairing
  due = 0
  state: RemoteAccess['state'] = 'starting'

  constructor(target: Pairing, cli: CommandRunner, speed: SpeedRuntime, now: () => number) {
    this.target = target
    this.cli = cli
    this.speed = speed
    this.now = now
  }

  private async call(args: string[]) {
    if (this.cancelled) throw unavailable
    const result = await this.cli([...args, '--environment', this.target.id, '--json'], { timeoutMs: 8000 })
    const reply = parseEnvelope(result.stdout)
    if (result.code !== 0 || result.timedOut || result.truncated || !reply.ok || reply.meta?.runtimeId !== this.target.runtimeId) throw unavailable
    return record(reply.result)
  }

  private async read(): Promise<string> {
    const args = ['terminal', 'read', '--terminal', this.handle, '--limit', '1000']
    if (this.cursor) args.push('--cursor', String(this.cursor))
    const terminal = record((await this.call(args)).terminal)
    if (terminal.status === 'exited' && !this.last) throw unsupported
    if (terminal?.handle !== this.handle || terminal.status !== 'running' || typeof terminal.nextCursor !== 'string' || !/^\d{1,15}$/.test(terminal.nextCursor) ||
        Number(terminal.nextCursor) < this.cursor || !Array.isArray(terminal.tail) || terminal.tail.length > 1000 ||
        !terminal.tail.every((v: unknown) => typeof v === 'string')) throw unavailable
    this.cursor = Number(terminal.nextCursor)
    return (terminal.tail as string[]).join('').replace(/\s/g, '')
  }

  private async send(text: string): Promise<void> {
    const send = record((await this.call(['terminal', 'send', '--terminal', this.handle, '--text', text])).send)
    if (send?.handle !== this.handle || send.accepted !== true || send.bytesWritten !== text.length) throw unavailable
  }

  private async start(verify: Verify): Promise<void> {
    const { runtimeId } = this.target
    await verify(this.target)
    const status = await this.call(['status'])
    const runtime = record(status.runtime)
    if (runtime?.runtimeId !== runtimeId || runtime.state !== 'ready' || runtime.connectionState !== 'connected') throw unavailable
    if (record(runtime.remoteUpdateSupport).installMode !== 'unsupported-headless-serve' || record(status.app).running !== false) throw unsupported
    const { worktrees } = await this.call(['worktree', 'list'])
    const tree = Array.isArray(worktrees) && worktrees.find(w => w?.hostId === 'local' && w.isMainWorktree === true && w.isArchived === false &&
      typeof w.path === 'string' && /^[a-z]:\\/i.test(w.path) && typeof w.instanceId === 'string' && uuid.test(w.instanceId) &&
      w.identity?.key === 'wt2:local:' + w.instanceId)
    if (!tree) throw unsupported
    const program = collectorProgram(this.run)
    const terminal = record((await this.call(['terminal', 'create', '--worktree', 'identity:' + tree.identity.key,
      '--shell', 'cmd.exe', '--title', 'Fleet · Agent Speed', '--command', program.command])).terminal)
    if (typeof terminal?.handle !== 'string' || !terminal.handle.startsWith('term_') || !uuid.test(terminal.handle.slice(5))) throw unavailable
    this.handle = terminal.handle
    let greeting = ''
    for (let i = 0; i < 3 && !greeting.includes('FMREADY' + this.run); i++) greeting += await this.read()
    if (!greeting.includes('FMREADY' + this.run)) throw unavailable
    for (const chunk of program.chunks) await this.send(chunk)
    this.last = this.now()
    this.renew = this.last + RENEW_MS
  }

  private async poll(verify: Verify): Promise<void> {
    const offset = this.target.remoteNow - this.now()
    const text = this.partial + await this.read()
    if (this.cancelled) return
    // 读取可能跨过续租点。先验证，再接纳本批帧；校验期间的撤销、断线和身份变更优先。
    const renew = this.now() >= this.renew
    if (renew) await verify(this.target)
    if (this.cancelled) return
    const end = text.lastIndexOf(';') + 1
    this.partial = text.slice(end).slice(-10_100)
    const lines = collectorLines(text.slice(0, end), this.run)
    const now = this.now()
    if (lines.length && this.speed.receive(this.target.id, lines, now + offset, { key: this.target.key, run: this.run })) {
      this.last = now
      this.state = 'connected'
    } else if (this.now() - this.last > SPEED_TTL) throw unavailable
    if (renew) {
      await this.send('.')
      this.renew = this.now() + RENEW_MS
    }
  }

  private async close(): Promise<void> {
    if (!this.handle) return
    const handle = this.handle
    this.handle = ''
    await this.cli(['terminal', 'close', '--terminal', handle, '--environment', this.target.id, '--json'], { timeoutMs: 3000 })
  }

  tick(verify: Verify): void {
    if (this.pending || this.now() < this.due) return
    const open = !this.handle
    this.due = this.now() + POLL_MS
    if (open) this.state = 'starting'
    this.pending = (open ? this.start(verify) : this.poll(verify)).catch(async error => {
      if (this.cancelled) return
      this.speed.disconnect(this.target.id)
      this.state = error === unsupported ? 'unsupported' : 'retry'
      this.due = error === unsupported ? Infinity : this.now() + 30_000
      await this.close()
      this.cursor = 0
      this.last = 0
      this.partial = ''
      this.run = randomBytes(8).toString('hex')
    }).finally(() => { this.pending = null })
  }

  async stop(): Promise<void> {
    this.cancelled = true
    this.speed.disconnect(this.target.id)
    await this.pending
    await this.close()
  }
}

/** 本机仅存配对指纹。没有授权时不运行探针、不发送命令；撤销先清实时数据，再回收本次终端。 */
export class RemoteCollectors {
  private grants = new Set<string>()
  private pendingRevokes = new Set<string>()
  private list: () => Promise<EnvironmentEntry[]>
  private attached = new Map<string, string>()
  private active = new Map<string, Collector>()
  private closing = new Map<string, Promise<void>>()
  private file: string
  private cli: CommandRunner
  private speed: SpeedRuntime
  private now: () => number

  constructor(file: string, cli: CommandRunner, speed: SpeedRuntime, now: () => number, list?: () => Promise<EnvironmentEntry[]>) {
    this.list = list ?? (async () => {
      const env = await cli(['environment', 'list', '--json'], { timeoutMs: PAIRING_CHECK_MS })
      return env.code === 0 && !env.timedOut && !env.truncated ? parseEnvironments(parseEnvelope(env.stdout)) : []
    })
    this.file = file
    this.cli = cli
    this.speed = speed
    this.now = now
    try {
      const keys = JSON.parse(readFileSync(file, 'utf8'))
      if (Array.isArray(keys) && keys.every(k => typeof k === 'string' && fingerprint.test(k))) this.grants = new Set(keys)
    } catch { /* 首次运行或授权文件损坏：默认不采集 */ }
  }

  enabled(key?: string): boolean {
    return this.speed.settings.enabled && (key === undefined ? this.grants.size > 0 : this.grants.has(key))
  }

  access(target: Pairing): RemoteAccess {
    if (this.pendingRevokes.has(target.key)) return { key: target.key, granted: true, state: 'revokePending' }
    const granted = this.grants.has(target.key)
    const state = !granted ? 'off' : !this.enabled() || !target.online ? 'paused' : this.active.get(target.id)?.state ?? 'starting'
    return { key: target.key, granted, state }
  }

  change(targets: Pairing[], input: unknown): boolean {
    const p = input as { id?: string; key?: string; action?: string }
    if (!p || Object.keys(p).sort().join(' ') !== 'action id key') return false
    const target = targets.find(t => t.id === p.id && t.key === p.key)
    if (!target) return false
    const { id, key } = target
    if (this.pendingRevokes.has(key) && p.action !== 'revoke') return false
    if (p.action === 'reconnect' && this.grants.has(key)) this.remove(id)
    else {
      const next = new Set(this.grants)
      if (p.action === 'grant' && target.online && this.speed.settings.enabled) next.add(key)
      else if (p.action === 'revoke') next.delete(key)
      else return false
      try {
        mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
        writeFileSync(this.file + '.tmp', JSON.stringify([...next]), { mode: 0o600 })
        renameSync(this.file + '.tmp', this.file)
      } catch {
        // 文件不可写时不能谎称撤销已持久化，但本次运行必须立即停止。
        if (p.action === 'revoke' && (this.grants.has(key) || this.pendingRevokes.has(key))) {
          this.pendingRevokes.add(key)
          this.grants = next
          this.tick(targets)
        }
        return false
      }
      this.grants = next
      // 每次原子替换都写完整集合，之前暂未保存的撤销也已一并落盘。
      this.pendingRevokes.clear()
    }
    this.tick(targets)
    return true
  }

  private remove(id: string): void {
    const session = this.active.get(id)
    if (!session) return
    this.active.delete(id)
    this.closing.set(id, session.stop().finally(() => { this.closing.delete(id) }))
  }

  tick(targets: Pairing[]): void {
    // 同轮各设备的读取返回时刻可能不同，只共享本轮新发起的配对查询，不跨轮缓存。
    let check: Promise<EnvironmentEntry[]> | undefined
    let started = 0
    const verify: Verify = async ({ id, key, runtimeId }) => {
      if (!check) {
        started = this.now()
        check = this.list()
      }
      const list = await check
      if (this.now() - started > PAIRING_CHECK_MS || !list.some(e => e.id === id && e.pairing === key && e.runtimeId === runtimeId)) throw unavailable
    }
    for (const [id, key] of this.attached) {
      if (this.enabled(key) && targets.some(t => t.id === id && t.key === key)) continue
      this.remove(id)
      this.attached.delete(id)
      this.speed.authorize(id)
    }
    for (const target of targets) {
      const { id, key } = target
      if (!this.enabled(key)) continue
      this.attached.set(id, key)
      this.speed.authorize(id, key)
      if (!target.online) { this.remove(id); continue }
      if (this.closing.has(id)) continue
      let session = this.active.get(id)
      if (!session) this.active.set(id, session = new Collector(target, this.cli, this.speed, this.now))
      session.target = target
      session.tick(verify)
    }
  }

  async stop(): Promise<void> {
    this.tick([])
    await Promise.all(this.closing.values())
  }
}
