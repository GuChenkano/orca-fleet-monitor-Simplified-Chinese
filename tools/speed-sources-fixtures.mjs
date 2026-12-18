// node tools/speed-sources-fixtures.mjs <agent-speed/spec/fixtures>
// Reads only the public synthetic data, never runs the reference implementation.
// Fixture schema: agent-speed 19dc20f, MIT, © 2026 zoefix.
import { copyFile, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { sourceInfo } from '../panel/speed/metrics.mjs'
import { speedSettings } from '../src/speed/runtime.ts'
import { createScanner } from '../src/speed/sources.ts'

if (!process.argv[2]) throw new Error('Pass the public spec/fixtures directory')
const root = resolve(process.argv[2])
const expected = async name => JSON.parse(await readFile(join(root, name + '-expected.json'), 'utf8'))
const parser = await expected('parser')
const harness = await expected('harness')
const devin = (await expected('devin')).scenarios.two
const qoder = (await expected('qoder')).scenarios.two
const bitfun = await expected('openbitfun')
const bit = bitfun.scenarios.history
process.env.TZ = parser.hermes.timeZone

const home = await mkdtemp(join(tmpdir(), 'speed-public-'))
const roots = {
  codex: ['codex/sessions'], claudeCode: ['claude/projects'], deepseek: ['dsh/sessions'], gemini: ['gemini/tmp'],
  omp: ['omp/agent/sessions', 'omp/profiles/work/agent/sessions'], pi: ['pi/agent/sessions', 'pi/custom-sessions'],
  workbuddy: ['workbuddy/.workbuddy/projects'], workbuddyAi: ['workbuddy/.workbuddy-ai/projects'],
  codebuddyCode: ['codebuddy/projects'], qoderCli: ['qoder-cli/projects'], commandCode: ['commandcode/projects'],
  opencode: ['opencode'], antigravity: ['antigravity/antigravity-cli', 'antigravity/antigravity', 'antigravity/antigravity-ide'],
  droid: ['droid/.factory/sessions'], hermes: [parser.hermes.home], openclaw: ['openclaw/.openclaw', 'openclaw/.openclaw-work'],
  devin: devin.databases, qoder: qoder.databases, zcode: [harness.zcode.database, harness.zcodeWithoutVariant.database],
  kimi: [harness.kimi.root], grokBuild: [harness.grok.root], openbitfun: [...bit.ledgers, ...bit.homes],
}
for (const source in roots) roots[source] = roots[source].map(p => join(home, p))
const wanted = []
function collect(values, source) {
  for (const agent of Object.values(values)) {
    for (const row of agent.responses ?? []) wanted.push({ ...row, source: source || agent.source })
  }
}
collect(parser.files)
collect(parser.opencode.agents)
collect(parser.antigravity.databases)
for (const db of Object.values(parser.openclaw.databases)) collect(db)
for (const set of Object.values(parser.hermes.sets)) collect(set.agents)
collect(harness.kimi.files, 'kimi')
collect(harness.grok.files, 'grokBuild')
collect(harness.zcode.sessions, 'zcode')
collect(harness.zcodeWithoutVariant.sessions, 'zcode')
collect(devin.agents, 'devin')
collect(qoder.agents, 'qoder')
collect(bit.agents, 'openbitfun')

try {
  const times = { ...parser.mtimes, ...parser.hermes.mtimes, ...bitfun.mtimes }
  const files = new Set([...Object.keys(times), ...parser.order, parser.opencode.database,
    ...parser.antigravity.order, ...parser.openclaw.dbOrder, ...parser.hermes.order,
    ...devin.databases, ...qoder.databases, harness.zcode.database, harness.zcodeWithoutVariant.database,
    ...harness.kimi.files.map(x => x.path), ...harness.grok.files.flatMap(x => [x.path, dirname(x.path) + '/summary.json'])])
  let mtime = Date.UTC(2026, 11, 1)
  for (const name of files) {
    const path = resolve(home, name)
    if (!path.startsWith(home + (process.platform === 'win32' ? '\\' : '/'))) throw new Error('Invalid fixture path')
    await mkdir(dirname(path), { recursive: true })
    await copyFile(join(root, name), path)
    const seconds = (times[name] ?? mtime++) / 1000
    await utimes(path, seconds, seconds)
  }
  const scanner = createScanner()
  const actual = new Map()
  const warnings = new Set()
  const primaries = Object.values(parser.files).filter(x => ['claudeCode', 'claudeDesktop', 'codex'].includes(x.source))
  const start = Math.min(...primaries.map(x => x.lastLineMs))
  let agents = []
  for (let n = 0; n < 30; n++) {
    const result = await scanner.scan({ home, roots, now: start + n * 1000 })
    agents = result.agents
    for (const r of result.responses) actual.set(r.key, r)
    for (const warning of result.warnings) warnings.add(warning)
    if (n >= 2 && !result.responses.length && !result.warnings.includes('speed.warning.batching')) break
  }
  const fields = ['startMs', 'endMs', 'firstMs', 'input', 'output', 'cachedInput', 'cacheWriteInput',
    'cacheWrite1hInput', 'reasoning', 'model', 'provider', 'final', 'fast', 'requestCount']
  const signature = r => JSON.stringify(fields.map(k => (r[k] === '' ? null : r[k]) ?? (k === 'requestCount' ? 1 : null)))
  const rows = [...actual.values()]
  let failures = 0
  const sources = new Set([...wanted, ...rows].map(r => r.source))
  const settings = speedSettings({ speedSources: [...sources].join(', ') })
  if (sources.size !== 23 || settings.scan.invalid || settings.scan.sources.length !== sources.size) {
    throw new Error('Unexpected scanner / settings source list')
  }
  for (const source of sources) {
    if (sourceInfo(source).color === sourceInfo('').color) throw new Error('Unknown panel source ' + source)
    const refs = wanted.filter(r => r.source === source)
    const found = rows.filter(r => r.source === source)
    const count = found.length
    const missing = []
    for (const ref of refs) {
      const i = found.findIndex(row => signature(row) === signature(ref))
      if (i === -1) missing.push(ref)
      else found.splice(i, 1)
    }
    console.log(source, refs.length - missing.length + '/' + refs.length, 'matching,', count, 'parsed')
    failures += missing.length + found.length
    for (const r of missing.slice(0, 6)) console.log('  expected', r.key, signature(r))
    for (const r of found.slice(0, 6)) console.log('  actual  ', signature(r))
  }
  const resolveAgent = ref => ref && agents.find(a => a.source === ref.source && a.lastLineMs === ref.lastLineMs)
  for (const ref of primaries) {
    const agent = resolveAgent(ref)
    const actions = (ref.actions || []).filter(x => x.resultMs != null)
      .map(x => ({ callMs: x.callMs, resultMs: x.resultMs, failed: !!x.failed }))
    const parent = resolveAgent(parser.files[ref.parentFile])
    const check = { project: ref.project || '', model: ref.model || '', effort: ref.effort?.mode || '',
      phase: ref.phase, inFlightStartMs: ref.inFlightStartMs, parentId: parent?.id }
    if (ref.actions) check.actions = actions
    for (const [k, value] of Object.entries(check)) {
      const got = agent?.[k] ?? (k === 'actions' ? [] : k === 'parentId' ? undefined : null)
      if (!agent || JSON.stringify(got) !== JSON.stringify(value)) {
        console.error(ref.source, ref.lastLineMs, k, 'expected', value, 'got', got)
        failures++
      }
    }
  }
  console.log('Compared', wanted.length, 'responses and', primaries.length, 'Codex / Claude agent snapshots')
  const quota = JSON.parse(await readFile(join(root, 'quota-cases.json'), 'utf8'))
  const quotaRoot = join(home, 'quota', '.codex', 'sessions')
  await mkdir(quotaRoot, { recursive: true })
  for (const c of quota.codex) {
    const lines = c.lines.map(x => JSON.stringify({ ...x.line, ordinal: x.copied ? 1 : 2 }))
    lines.unshift(JSON.stringify({ type: 'session_meta', timestamp: '1970-01-01T00:00:00Z',
      payload: { id: 'test', subagent_history_start_ordinal: 2 } }))
    await writeFile(join(quotaRoot, 'test.jsonl'), lines.join('\n') + '\n')
    const batch = await createScanner().scan({ home: join(home, 'quota'), now: quota.now, sources: ['codex'] })
    const got = batch.quotas.map(q => [q.minutes, q.percent, q.resetsAt, q.observedAt])
    const expected = (c.expected?.windows || []).map(w => [w.minutes, w.usedPercent, w.resetsAtMs, c.expected.observedMs])
    if (JSON.stringify(got) !== JSON.stringify(expected)) {
      console.error(c.name, 'expected', expected, 'got', got)
      failures++
    }
  }
  console.log('Compared', quota.codex.length, 'Codex quota snapshots')
  console.log('Warnings (includes deliberately malformed fixtures)', [...warnings])
  if (failures) process.exitCode = 1
} finally {
  await rm(home, { recursive: true, force: true })
}
