// Read an explicitly supplied, isolated CLI lab. Never invoke a client or scan a user profile.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { createEngine } from '../src/speed/engine.ts'
import { createScanner } from '../src/speed/sources.ts'

const root = process.argv[2]
if (!root) throw new Error('Pass a sanitized CLI lab directory containing expected.json')
const expected = JSON.parse(await readFile(join(root, 'expected.json'), 'utf8'))
const now = expected.now
for (const sample of [expected, expected.legacy].filter(Boolean)) {
  assert.ok(['home', 'legacy-home'].includes(sample.home))
  const home = resolve(root, sample.home)
  assert.notEqual(home.toLowerCase(), resolve(homedir()).toLowerCase())
  const scanner = createScanner()
  const options = { home, now, sources: ['codex', 'claudeCode'] }
  const batch = await scanner.scan(options)
  assert.deepEqual(batch.warnings, [])
  assert.equal((await scanner.scan(options)).responses.length, 0)
  const engine = createEngine()
  engine.ingest(batch)
  const view = engine.frame(now)
  function totals(row, wanted) {
    for (const key of ['requests', 'input', 'output', 'measuredOutput', 'measuredMs']) {
      assert.equal(row[key], wanted[key], row.source + ' ' + key)
    }
    assert.equal(Math.round(row.usd * 1e6), wanted.costMicroUsd)
    assert.equal(row.unpriced, 0)
  }
  for (const file of sample.files) {
    const agent = batch.agents.find(r => r.source === file.source && r.project === file.project)
    assert.ok(agent, 'missing ' + file.source)
    for (const key of ['model', 'phase', 'lastLineMs']) assert.equal(agent[key], file[key], file.source + ' ' + key)
    assert.equal(view.agents.find(a => a.id === agent.id).score, null)
    const responses = batch.responses.filter(r => r.agentId === agent.id)
    assert.equal(responses.length, file.responses.length)
    for (const item of file.responses) {
      const actual = responses.find(r => r.endMs === item.endMs)
      assert.ok(actual, 'missing response from ' + file.source)
      for (const key of ['model', 'startMs', 'firstMs', 'input', 'cachedInput', 'cacheWriteInput', 'cacheWrite1hInput',
        'output', 'reasoning', 'fast', 'final', 'provider']) {
        if (key in item) assert.equal(actual[key] ?? null, item[key], file.source + ' ' + key)
      }
    }
    totals(view.sources.find(r => r.source === file.source), file.totals ?? file)
  }
  totals(view.today, sample.totals ?? sample.files[0].totals)
  for (const [key, value] of Object.entries(sample.nowFrame ?? {})) {
    assert.ok(Math.abs((view[key] ?? view.today[key]) - value) < 1e-9, key)
  }
  assert.deepEqual(view.quotas.map(({ source, minutes, percent, observedAt, resetsAt }) =>
    ({ source, minutes, percent, observedAt, resetsAt })), sample.quotas ?? [])
  console.log(sample.home, view.today, { rate: view.rate, quotas: view.quotas.map(q => [q.minutes, q.percent]) })
}
