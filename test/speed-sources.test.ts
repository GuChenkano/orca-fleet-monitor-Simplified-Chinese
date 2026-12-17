// Synthetic transcripts only, always in isolated homes. No models, accounts or network.
import { assert, test } from 'orca/testing'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { mock } from 'node:test'
import { appendFile, copyFile, mkdir, mkdtemp, readdir, rename, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { zstdCompressSync } from 'node:zlib'
import { createScanner } from '../src/speed/sources.ts'
import type { Batch } from '../src/speed/types.ts'

const now = Date.now()
const stamp = (ms: number) => new Date(now + ms).toISOString()
const lines = (...items: unknown[]) => items.map(item => JSON.stringify(item) + '\n').join('')
const codex = (ms: number, type: string, payload: unknown, ordinal?: number) => ({ timestamp: stamp(ms), type, payload, ordinal })
const usage = (ms: number, id: string, output = 16) => codex(ms, 'token_usage_record', {
  response_id: id, usage: { input_tokens: 100, cached_input_tokens: 72, output_tokens: output, reasoning_output_tokens: 3 },
  thread_token_usage: { output_tokens: 400_000 },
})

async function sample(run: (home: string) => Promise<void>) {
  const home = await mkdtemp(join(tmpdir(), 'speed-sources-'))
  try { await run(home) } finally { await rm(home, { recursive: true, force: true }) }
}

async function put(path: string, contents: string | Buffer) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, contents)
}

// Abort on a real, in-flight directory or metadata lookup. A timer would race
// the filesystem and could pass without ever reaching the intended reader.
async function cancelAt(home: string, path: string, scan: (signal: AbortSignal) => Promise<Batch>) {
  const controller = new AbortController()
  const original = fs.lstat
  const later: string[] = []
  const spy = mock.method(fs, 'lstat', (name: string) => {
    const result = original(name)
    if (controller.signal.aborted && name.startsWith(home)) later.push(name)
    if (name === path) controller.abort()
    return result
  })
  syncBuiltinESMExports()
  try {
    const batch = await scan(controller.signal)
    assert.ok(controller.signal.aborted)
    assert.deepEqual(later, [])
    assert.deepEqual(batch, { responses: [], agents: [], quotas: [], warnings: [] })
  } finally {
    spy.mock.restore()
    syncBuiltinESMExports()
  }
}

test('cancel during discovery stops descending and re-enable immediately finds every session', () => sample(async home => {
  const root = join(home, '.codex/sessions')
  for (const id of ['a', 'b']) await put(join(root, id, 'log.jsonl'), lines(usage(-1000, id)))
  const scanner = createScanner()
  const opts = { home, now, sources: ['codex'] }
  await cancelAt(home, root, signal => scanner.scan({ ...opts, signal }))
  assert.equal((await scanner.scan(opts)).responses.length, 2)
  assert.equal((await scanner.scan(opts)).responses.length, 0)
}))

test('cancel within an OpenBitFun day preserves only undelivered requests on re-enable', () => sample(async home => {
  const root = join(home, 'projects/app/sessions')
  const file = join(home, 'records/2026-01-01.json')
  const records = ['prior', 'a', 'b', 'c'].map((id, i) => ({
    session_id: id, timestamp: stamp(-1000 + i), input_tokens: 12, output_tokens: i + 1,
  }))
  for (const { session_id } of records) {
    await put(join(root, session_id, 'metadata.json'), JSON.stringify({ sessionId: session_id, workspacePath: '/p/' + session_id }))
  }
  await put(file, JSON.stringify({ records: records.slice(0, 1) }))
  const scanner = createScanner()
  const opts = { home, now, sources: ['openbitfun'], roots: { openbitfun: [home] } }
  assert.deepEqual((await scanner.scan(opts)).responses.map(r => r.project), ['prior'])
  await put(file, JSON.stringify({ records }))
  await cancelAt(home, join(root, 'b/metadata.json'), signal => scanner.scan({ ...opts, signal }))
  assert.deepEqual((await scanner.scan(opts)).responses.map(r => r.project).sort(), ['a', 'b', 'c'])
  assert.equal((await scanner.scan(opts)).responses.length, 0)
}))

test('Codex quotas use the reading account or an empty alias for per-host grouping', () => sample(async home => {
  await put(join(home, '.codex/sessions/log.jsonl'), lines(usage(-1200, 'r'), codex(-1000, 'event_msg', {
    type: 'token_count', rate_limits: { primary: { used_percent: 12, window_minutes: 300 } },
  })))
  for (const account of [undefined, '', 'team']) {
    const batch = await createScanner().scan({ home, now, account, sources: ['codex'] })
    assert.equal(batch.quotas[0].account, account ?? '')
    assert.equal(batch.responses[0].account ?? '', batch.quotas[0].account)
    assert.equal(batch.agents[0].account ?? '', batch.quotas[0].account)
  }
}))

test('system and Orca Codex homes, paginated history, tools, mailbox timing, and newest quota snapshot', () => sample(async home => {
  const data = process.platform === 'win32' ? 'AppData/Roaming' : process.platform === 'darwin' ? 'Library/Application Support' : '.config'
  const parent = join(home, '.codex/sessions/2026/01/01/a.jsonl')
  const child = join(home, data, 'orca/codex-runtime-home/home/sessions/b.jsonl')
  const limits = (value: number) => ({ type: 'token_count', rate_limits: { limit_id: 'codex',
    primary: { used_percent: value, window_minutes: 299, resets_in_seconds: 50 },
    secondary: { used_percent: 4.5, window_minutes: 10080, resets_at: 1800000000 } } })
  await put(parent, lines(
    codex(-9000, 'session_meta', { id: 'root-private', cwd: 'C:\\secret\\alpha', model_provider: 'openai' }),
    codex(-8000, 'event_msg', { type: 'thread_settings_applied', thread_settings: { reasoning_effort: 'high' } }),
    codex(-7800, 'turn_context', { model: 'gpt-6.1-sol', effort: 'xhigh' }),
    codex(-7000, 'event_msg', { type: 'task_started' }),
    codex(-6600, 'response_item', { type: 'reasoning', encrypted_content: 'private' }),
    codex(-6000, 'response_item', { type: 'function_call', name: 'exec', call_id: 'c', arguments: 'secret' }),
    usage(-5900, 'api-1'), usage(-5880, 'api-1'),
    codex(-5700, 'event_msg', { ...limits(30), info: { last_token_usage: { output_tokens: 999 } } }),
    codex(-5600, 'response_item', { type: 'function_call_output', call_id: 'c',
      output: [{ type: 'input_text', text: '{"exit_code":2,"message":"secret"}' }] }),
    codex(-3000, 'event_msg', limits(45)),
    codex(-1000, 'event_msg', { type: 'task_complete' }),
  ))
  await put(child, lines(
    codex(-5000, 'session_meta', { id: 'worker-private', cwd: '/secret/beta', agent_path: '/root/worker',
      subagent_history_start_ordinal: 8, source: { subagent: { thread_spawn: { parent_thread_id: 'root-private' } } } }, 0),
    codex(-4900, 'session_meta', { id: 'parent', cwd: '/secret/copied' }, 1),
    { ...usage(-4800, 'inherited'), ordinal: 2 },
    codex(-200, 'event_msg', limits(98), 7), usage(-8000, 'inherited-old'),
    codex(-4400, 'turn_context', { model: 'gpt-6.1', collaboration_mode: { settings: { reasoning_effort: 'max' } } }, 8),
    codex(-4200, 'response_item', { type: 'agent_message', recipient: '/root/worker' }),
    codex(-4100, 'response_item', { type: 'agent_message', recipient: '/root/another' }),
    codex(-3300, 'response_item', { type: 'message', role: 'assistant' }),
    usage(-3200, 'api-2'), codex(-2000, 'event_msg', { type: 'token_count', rate_limits: { limit_id: 'other' } }),
  ))
  const scanner = createScanner()
  const opts = { home, now, account: 'team' }
  const result = await scanner.scan(opts)
  assert.equal(result.responses.length, 2)
  const main = result.agents.find(a => a.project === 'alpha')!
  const sub = result.agents.find(a => a.project === 'beta')!
  assert.equal(sub.parentId, main.id)
  assert.deepEqual([main.phase, main.effort, sub.phase, sub.effort], ['idle', 'xhigh', 'tools', 'max'])
  assert.deepEqual(main.actions, [{ callMs: now - 6000, resultMs: now - 5600, failed: true }])
  const r = result.responses.find(x => x.agentId === sub.id)!
  assert.deepEqual([r.startMs, r.firstMs, r.endMs, r.input, r.output, r.cachedInput, r.reasoning],
    [now - 4200, now - 3300, now - 3200, 100, 16, 72, 3])
  assert.deepEqual(result.quotas.map(q => [q.account, q.minutes, q.percent, q.resetsAt]),
    [['team', 300, 45, now + 47000], ['team', 10080, 4.5, 1800000000000]])
  assert.ok(!/private|secret|encrypted|api-1|api-2|inherited/.test(JSON.stringify(result)))
  const second = await scanner.scan(opts)
  assert.equal(second.responses.length, 0)
  assert.deepEqual(second.quotas, result.quotas)
  assert.equal((await scanner.scan({ ...opts, now: now + 600_001 })).agents.length, 0)
}))

test('Codex append, split UTF-8, bad line, truncation, replacement, compression, copies and restart', () => sample(async home => {
  const root = join(home, 'extra')
  const path = join(root, 'log.jsonl')
  const scanner = createScanner()
  const opts = { home, now, sources: ['codex'], roots: { codex: [root, root] } }
  const header = codex(-10000, 'session_meta', { id: 'a', cwd: '/hidden/test' })
  const body = lines(header, usage(-9000, 'r1'))
  const next = Buffer.from(lines(codex(-8000, 'turn_context', { cwd: '/hidden/项目', model: 'alpha' }), usage(-7000, 'r2')))
  const split = next.indexOf('项') + 1
  await put(path, Buffer.concat([Buffer.from(body), next.subarray(0, split)]))
  const first = await scanner.scan(opts)
  assert.equal(first.responses.length, 1)
  await appendFile(path, next.subarray(split, -1))
  assert.equal((await scanner.scan(opts)).responses.length, 0)
  await appendFile(path, '\ninvalid SECRET\n')
  const complete = await scanner.scan(opts)
  assert.equal(complete.responses[0].project, '项目')
  assert.ok(complete.warnings.length > 0 && !JSON.stringify(complete).includes('SECRET'))
  await writeFile(path, lines(header, usage(-6000, 'r3')))
  assert.equal((await scanner.scan(opts)).responses.length, 1)
  await rename(path, path + '.old')
  await put(path, body + lines(usage(-5000, 'r4')))
  const fourth = await scanner.scan(opts)
  assert.equal(fourth.responses.length, 1)
  await copyFile(path, join(root, 'copy.jsonl'))
  await put(join(root, 'archive.jsonl.zst'), Buffer.concat([zstdCompressSync(body.slice(0, -7)),
    zstdCompressSync(body.slice(-7) + lines(usage(-4000, 'r5')))]))
  const archive = await scanner.scan({ ...opts, now: now + 11000 })
  assert.equal(archive.responses.length, 1)
  const restart = await createScanner().scan(opts)
  assert.deepEqual(restart.responses.map(x => x.key).sort(), [first, fourth, archive].map(x => x.responses[0].key).sort())
  assert.equal(new Set(restart.responses.map(r => r.agentId)).size, 1)
}))

test('legacy Codex differences, duplicate totals and a reset, with independent thread keys', () => sample(async home => {
  const value = (input_tokens: number, output_tokens: number) => ({ input_tokens, output_tokens, total_tokens: input_tokens + output_tokens })
  const legacy = (t: number, a: number, b: number) => codex(t, 'event_msg', { type: 'token_count',
    info: { total_token_usage: value(a, b), last_token_usage: value(100, 8) } })
  for (const id of ['one', 'two']) await put(join(home, '.codex/sessions', id + '.jsonl'), lines(
    codex(-9000, 'session_meta', { id }), codex(-8500, 'event_msg', { type: 'user_message' }),
    legacy(-8000, 300, 50), legacy(-7900, 300, 50), legacy(-7000, 460, 79), legacy(-6000, 200, 8),
  ))
  const result = await createScanner().scan({ home, now })
  assert.deepEqual(result.responses.map(r => [r.input, r.output]), [[100, 8], [160, 29], [100, 8], [100, 8], [160, 29], [100, 8]])
  assert.equal(new Set(result.responses.map(x => x.key)).size, 6)
}))

test('Claude streaming revisions keep original request and first content, cache lifetime, tools, replay and child link', () => sample(async home => {
  const file = join(home, '.claude/projects/app/s.jsonl')
  const child = join(dirname(file), 's/subagents/agent-w.jsonl')
  const row = (type: string, ms: number, message: unknown, extra = {}) => ({ type, timestamp: stamp(ms), message,
    cwd: '/hidden/app', entrypoint: 'claude-desktop-3p', sessionId: 's', ...extra })
  const m = { id: 'r', model: 'claude-opus-5-5', usage: { input_tokens: 10, cache_creation_input_tokens: 50,
    cache_creation: { ephemeral_1h_input_tokens: 80 }, cache_read_input_tokens: 1000, output_tokens: 8, speed: 'fast' } }
  const first = row('assistant', -5000, m, { effort: 'medium' })
  await put(file, lines(row('user', -8000, { content: 'SECRET' }), row('api-request', -7900, {}), first))
  await put(child, lines(row('user', -4000, { content: 'SECRET' }), row('assistant', -3000, { ...m, id: 'w' }, { isSidechain: true })))
  const scanner = createScanner()
  const opts = { home, now, sources: ['claudeDesktop'] }
  const a = await scanner.scan(opts)
  assert.equal(a.agents.length, 2)
  assert.ok(a.responses.every(x => x.source === 'claudeDesktop' && !x.final))
  const parent = a.agents.find(x => !x.parentId)!
  assert.equal(a.agents.find(x => x.parentId)?.parentId, parent.id)
  const key = a.responses.find(r => r.agentId === parent.id)!.key
  await appendFile(file, lines(row('assistant', -2000, { ...m, stop_reason: 'tool_use',
    content: [{ type: 'tool_use', id: 'tool', name: 'Read', input: 'SECRET' }],
    usage: { output_tokens: 100, output_tokens_details: { thinking_tokens: 20 } } }, { effort: 'low', perTurnEffort: 'max' })))
  const b = await scanner.scan(opts)
  const r = b.responses[0]
  assert.equal(b.responses.length, 1)
  assert.deepEqual([r.key, r.input, r.cachedInput, r.cacheWriteInput, r.cacheWrite1hInput, r.output, r.reasoning, r.fast, r.final],
    [key, 1060, 1000, 50, 50, 100, 20, true, true])
  assert.deepEqual([r.startMs, r.firstMs, r.endMs], [now - 7900, now - 5000, now - 2000])
  assert.equal(b.agents.find(x => x.id === parent.id)?.effort, 'max')
  await appendFile(file, lines(row('user', -1000, { content: [{ type: 'tool_result', tool_use_id: 'tool', is_error: true }] }), first))
  const c = await scanner.scan(opts)
  const agent = c.agents.find(x => x.id === parent.id)!
  assert.equal(c.responses.length, 0)
  assert.equal(agent.inFlightStartMs, now - 1000)
  assert.deepEqual(agent.actions, [{ callMs: now - 2000, resultMs: now - 1000, failed: true }])
  assert.ok(!JSON.stringify([a, b, c]).includes('SECRET'))
  assert.equal((await createScanner().scan({ home, now, sources: ['claudeCode'] })).responses.length, 0)
}))

test('Claude Code skips synthetic messages, ignores history owned by a different file and clears interrupted turns', () => sample(async home => {
  const file = join(home, '.claude/projects/app/s.jsonl')
  const content = lines({ type: 'user', entrypoint: 'cli', timestamp: stamp(-2000) },
    { type: 'assistant', message: { id: 'r', model: 'Claude', usage: { output_tokens: 8 } }, timestamp: stamp(-1900) },
    { type: 'user', message: { content: '[Request interrupted by user]' }, timestamp: stamp(-1800) },
    { type: 'assistant', message: { id: 'synthetic', model: '<synthetic>' }, timestamp: stamp(-1700) })
  await put(file, content)
  await utimes(file, new Date(now - 5000), new Date(now - 5000))
  await put(join(dirname(file), 'fork.jsonl'), content)
  const scanner = createScanner()
  const result = await scanner.scan({ home, now, sources: [] })
  assert.equal(result.responses.length, 1)
  assert.ok(result.agents.every(a => a.phase === 'idle' && a.source === 'claudeCode'))
}))

test('DSH reads complete frames only, waits across a half-written frame and ignores fork history', () => sample(async home => {
  const path = join(home, '.dsh/sessions/demo/session.v4.jsonl.zstd')
  const data = { usage: { inputTokens: 5, cacheReadTokens: 10, outputTokens: 9 } }
  const start = zstdCompressSync(lines({ type: 'session', id: 'a', createdAt: now - 8000 },
    { type: 'assistant/message', time: now - 12000, data, seq: 1 }, { type: 'step/start', time: now - 4000 }))
  const reply = zstdCompressSync(lines({ type: 'event', event: { type: 'assistant/message', data, seq: 3, time: now - 1000 } }))
  await put(path, Buffer.concat([start, reply.subarray(0, -3)]))
  const scanner = createScanner()
  assert.equal((await scanner.scan({ home, now })).responses.length, 0)
  await appendFile(path, reply.subarray(-3))
  const result = await scanner.scan({ home, now })
  assert.deepEqual(result.responses.map(r => [r.startMs, r.input, r.output]), [[now - 4000, 15, 9]])
  assert.equal((await scanner.scan({ home, now })).responses.length, 0)
}))

test('OpenCode follows WAL updates, corrects streamed usage, and never creates companions on a closed database', () => sample(async home => {
  const path = join(home, '.local/share/opencode/opencode.db')
  await mkdir(dirname(path), { recursive: true })
  const db = new DatabaseSync(path)
  const scanner = createScanner()
  const opts = { home, now, sources: ['opencode'] }
  try {
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE session_v2 (id TEXT, parent_id TEXT, directory TEXT, time_created INTEGER);' +
      'CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, seq INTEGER, time_updated INTEGER, data TEXT)')
    db.prepare('INSERT INTO session_v2 VALUES (?,?,?,?)').run('s', null, '/hidden/alpha', now - 9000)
    const row = { model: { id: 'test', variant: 'high' }, time: { created: now - 5000 } }
    db.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?)').run('a', 's', 'assistant', 1, now - 5000, JSON.stringify(row))
    const first = await scanner.scan(opts)
    assert.equal(first.agents[0].phase, 'generating')
    assert.equal(first.responses.length, 0)
    const keys = []
    for (const output of [30, 50]) {
      const data = { ...row, time: { ...row.time, streamed: now - 1000 }, tokens: { input: 10, output, cache: { read: 30 }, reasoning: 4 } }
      db.prepare('UPDATE session_message SET data=?,time_updated=?').run(JSON.stringify(data), now + output)
      const batch = await scanner.scan(opts)
      assert.equal(batch.responses.length, 1)
      keys.push(batch.responses[0].key)
      assert.deepEqual([batch.responses[0].input, batch.responses[0].output], [40, output + 4])
    }
    assert.equal(keys[0], keys[1])
  } finally { db.close() }
  const before = await readdir(dirname(path))
  assert.equal((await createScanner().scan(opts)).responses.length, 1)
  assert.deepEqual(await readdir(dirname(path)), before)
}))

test('bounded cold scan resumes at a chunk boundary, skips credentials, and respects an aborted scan', () => sample(async home => {
  const path = join(home, '.codex/sessions/log.jsonl')
  await put(path, lines(usage(-1000, 'a')) + ('{"other":"' + 'a'.repeat(65536) + '"}\n').repeat(195) + lines(usage(-500, 'b')))
  await put(join(dirname(path), 'auth.jsonl'), lines(usage(-400, 'forbidden')))
  const scanner = createScanner()
  assert.equal((await scanner.scan({ home, now, signal: AbortSignal.abort() })).responses.length, 0)
  const first = await scanner.scan({ home, now })
  assert.equal(first.responses.length, 1)
  assert.ok(first.warnings.some(s => s.includes('分批')))
  assert.equal((await scanner.scan({ home, now, signal: AbortSignal.abort() })).responses.length, 0)
  const second = await scanner.scan({ home, now })
  assert.equal(second.responses.length, 1)
  assert.notEqual(first.responses[0].key, second.responses[0].key)
  assert.equal((await scanner.scan({ home, now })).responses.length, 0)
}))

test('selecting one of the shared Claude sources does not consume the other source', () => sample(async home => {
  const path = join(home, '.claude/projects/app')
  for (const [entrypoint, id] of [['cli', 'c'], ['claude-desktop-3p', 'd']]) {
    await put(join(path, id + '.jsonl'), lines(
      { type: 'user', entrypoint, timestamp: stamp(-2000) },
      { type: 'assistant', timestamp: stamp(-1000), message: { id, model: 'claude-sonnet', usage: { output_tokens: 18 } } },
    ))
  }
  const scanner = createScanner()
  const code = await scanner.scan({ home, now, sources: ['claudeCode'] })
  const desktop = await scanner.scan({ home, now, sources: ['claudeDesktop'] })
  assert.deepEqual(code.responses.map(r => r.source), ['claudeCode'])
  assert.deepEqual(desktop.responses.map(r => r.source), ['claudeDesktop'])
  assert.equal(desktop.agents[0].model, 'claude-sonnet')
  const both = await scanner.scan({ home, now: now + 305000 })
  assert.equal(both.responses.length, 0)
  assert.equal(both.agents.length, 2)
  assert.ok(both.agents.every(a => a.phase === 'idle' && a.inFlightStartMs === null))
}))

test('Droid allocates sidecar growth once even when counters arrive before the next call', () => sample(async home => {
  const path = join(home, '.factory/sessions/task')
  const call = (t: number, id: string) => lines(
    { type: 'message', timestamp: stamp(t - 1000), message: { role: 'user' } },
    { type: 'message', timestamp: stamp(t), id, message: { role: 'assistant', modelId: 'claude' } })
  const counters = (outputTokens: number) => put(path + '.settings.json', JSON.stringify({
    tokenUsage: { inputTokens: 20, cacheReadTokens: 30, outputTokens }, inclusiveTokenUsage: { outputTokens: 999 },
  }))
  await put(path + '.jsonl', lines({ type: 'session_start', cwd: '/hidden/alpha' }) + call(-3000, 'a'))
  await counters(50)
  const scanner = createScanner()
  const first = await scanner.scan({ home, now })
  assert.deepEqual(first.responses.map(r => [r.input, r.output]), [[50, 50]])
  await counters(125)
  assert.equal((await scanner.scan({ home, now })).responses.length, 0)
  await appendFile(path + '.jsonl', call(-1000, 'b'))
  const second = await scanner.scan({ home, now })
  assert.deepEqual(second.responses.map(r => [r.input, r.output]), [[0, 75]])
  await counters(1)
  assert.equal((await scanner.scan({ home, now })).responses.length, 0)
}))

test('Gemini snapshot revisions update one stable key and discard unrelated JSON', () => sample(async home => {
  const dir = join(home, '.gemini/tmp/slug')
  const file = join(dir, 'chats/session-a.json')
  const make = (output: number) => JSON.stringify({ sessionId: 'a', projectHash: 'p', messages: [
    { id: 'u', type: 'user', timestamp: stamp(-2500) },
    { id: 'm', type: 'gemini', model: 'gemini', timestamp: stamp(-1000),
      tokens: { input: 100, cached: 80, tool: 30, output, thoughts: 20 }, content: 'ok' },
  ] })
  await put(join(dir, '.project_root'), '/hidden/project')
  await put(join(dir, 'checkpoint.json'), make(9999).replace('"m"', '"ignored"'))
  await put(file, make(13))
  const scanner = createScanner()
  const first = await scanner.scan({ home, now })
  assert.deepEqual(first.responses.map(r => [r.project, r.input, r.output]), [['project', 130, 33]])
  await writeFile(file, '{')
  assert.equal((await scanner.scan({ home, now })).responses.length, 0)
  await writeFile(file, make(100))
  const second = await scanner.scan({ home, now })
  assert.equal(second.responses[0].key, first.responses[0].key)
  assert.deepEqual([second.responses[0].output, second.responses[0].startMs], [120, now - 2500])
  assert.equal(second.agents[0].phase, 'idle')
}))
