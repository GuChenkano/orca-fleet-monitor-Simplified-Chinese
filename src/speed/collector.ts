// 仅在已授权的远端临时终端内运行。与本机共用增量读取和计量代码，不加载插件，不落盘。
import { homedir } from 'node:os'
import { deflateRawSync } from 'node:zlib'
import { setTimeout as wait } from 'node:timers/promises'
import { createScanner } from './sources.ts'
import { createEngine } from './engine.ts'
import { datePattern, digest, localDay } from './data.ts'
import type { Sample } from './engine/live.ts'
import { DIRECT_MAX_CHARS, encodeSpeed, rememberMeasurements, type DirectPart, type Measurement } from './pair.ts'
import type { Daily, Frame } from './types.ts'

/** 不回传项目、模型、Agent 行、账号、额度、告警文本或原始事件。 */
export function summary(frame: Frame): Frame {
  return { ...frame, agents: [], quotas: [] }
}

/** 只为直采按日合并轮换前后的已完成响应。无逐条时间、原始标识、项目、模型或正文。 */
export class DirectPages {
  private records = new Map<string, DirectPart>()
  private cursor = this.records.values()
  private recent = new Map<string, DirectPart>()
  private rest: DirectPart[] = []
  private idle = 0

  add(samples: Sample[]): void {
    for (const r of samples) {
      if (!r.final) continue
      const date = localDay(r.endMs)
      if (!datePattern.test(date)) continue
      const id = digest('day:' + r.key)
      const row: DirectPart = [date, r.source, id, r.input, r.output, r.requestCount ?? 1, r.duration, r.microUsd]
      this.records.set(id, row)
      // 先给新响应留位，避免长历史轮转时延后刚完成的计量。
      if (this.recent.size >= 32) this.recent.delete(this.recent.keys().next().value!)
      this.recent.set(id, row)
      this.idle = 0
    }
  }

  encode(line: string, frame: Frame | null): string {
    const zip = (text: string) => deflateRawSync(text).toString('base64')
    if (!frame || frame.replaying || !this.records.size) return zip(line)
    if (this.idle && !this.rest.length) { this.idle--; return zip(line) }
    const eligible = (row: DirectPart) => row[0] <= frame.today.date && !frame.pendingSources?.includes(row[1])
    const rows = new Map(this.recent)
    this.recent.clear()
    for (const row of this.rest) rows.set(row[2], row)
    this.rest = []
    // 每轮发完暂歇，之后轮转补偿丢帧。未完成的来源不妨碍其他来源发送。
    for (let i = 0; i < 192 && rows.size < 192; i++) {
      const entry = this.cursor.next()
      if (entry.done) {
        this.cursor = this.records.values()
        if (!frame.pendingSources) this.idle = 15
        break
      }
      if (eligible(entry.value)) rows.set(entry.value[2], entry.value)
    }
    const page = Array.from(rows.values()).filter(eligible)
    while (page.length) {
      const text = line.slice(0, -1) + ',"parts":' + JSON.stringify(page) + '}'
      if (page.length <= 192 && text.length <= DIRECT_MAX_CHARS) {
        const encoded = zip(text)
        if (encoded.length <= 9600) return encoded
      }
      this.rest.unshift(...page.splice(Math.floor(page.length / 2)))
    }
    return zip(line)
  }
}

export async function collect(run: string): Promise<void> {
  const home = homedir()
  if (!/^[a-z]:\\/i.test(home)) throw new Error('只允许本机用户目录')
  const scanner = createScanner()
  const engine = createEngine()
  const pages = new DirectPages()
  const measurements = new Map<string, Measurement>()
  let history: Daily[] = []
  let cursor = 0
  let historyDirty = false
  for (let seq = 1; ; seq++) {
    const started = Date.now()
    let frame: Frame | null = null
    try {
      const batch = await scanner.scan({ home, now: started, defaultPathsOnly: true })
      const at = Date.now()
      // 隔离异常未来日期，既不让错误请求参与估算，也不让其常驻去重表。
      const tomorrow = new Date(at).setHours(24, 0, 0, 0)
      batch.responses = batch.responses.filter(r => r.endMs < tomorrow)
      batch.agents = batch.agents.filter(a => a.lastLineMs < tomorrow)
      pages.add(engine.ingest(batch))
      rememberMeasurements(measurements, batch.responses, at)
      if (batch.readable) frame = summary(engine.frame(at))
      historyDirty ||= batch.responses.length > 0
      if (!batch.replaying && historyDirty) {
        history = engine.history()
        historyDirty = false
      }
    } catch { /* 缺测帧，无异常文本输出 */ }
    const packet = encodeSpeed({ run, seq, now: Date.now(), account: '', frame, measurements, history, cursor })
    cursor = packet.cursor
    // 显式短行绕开 Windows 伪终端的折行；只发压缩后的统计帧。
    const data = pages.encode(packet.line, frame)
    process.stdout.write(`\r\nFM${run}:${data.match(/.{1,60}/g)!.join('\r\n')};\r\n`)
    await wait(Math.max(250, 1000 - (Date.now() - started)))
  }
}
