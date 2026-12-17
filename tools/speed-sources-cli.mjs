// node tools/speed-sources-cli.mjs <cli-lab> [extracted-plugin-directory]
// Compare the sanitized Windows and public samples without launching either CLI.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

if (!process.argv[2]) throw new Error('Pass the sanitized cli-lab directory')
const root = resolve(process.argv[2])
const plugin = process.argv[3] ? pathToFileURL(resolve(process.argv[3]) + '/') : new URL('../', import.meta.url)
const { createScanner } = await import(new URL('src/speed/sources.ts', plugin))
const { createEngine } = await import(new URL('src/speed/engine.ts', plugin))
const fields = ['model', 'provider', 'startMs', 'firstMs', 'endMs', 'input', 'cachedInput',
  'cacheWriteInput', 'cacheWrite1hInput', 'output', 'reasoning', 'fast', 'final']
const normalized = row => fields.map(k => row[k] ?? null)

for (const dir of ['live', '']) {
  const expected = JSON.parse(await readFile(join(root, dir, 'expected.json'), 'utf8'))
  for (const sample of [expected, expected.legacy].filter(Boolean)) {
    assert.ok(['home', 'legacy-home'].includes(sample.home))
    const scanner = createScanner()
    const options = { home: join(root, dir, sample.home), now: expected.now, sources: ['codex', 'claudeCode'] }
    assert.notEqual(options.home.toLowerCase(), homedir().toLowerCase())
    const batch = await scanner.scan(options)
    const { agents, responses, quotas, warnings } = batch
    const engine = createEngine()
    engine.ingest(batch)
    const view = engine.frame(expected.now)
    assert.deepEqual(warnings, [])
    assert.equal(agents.length, sample.files.length)
    assert.equal(responses.length, sample.files.flatMap(f => f.responses).length)
    assert.equal(new Set(responses.map(r => r.key)).size, responses.length)
    assert.deepEqual(quotas, (sample.quotas ?? []).map(q => ({ ...q, account: '' })))
    const totals = { requests: 0, input: 0, output: 0, measuredOutput: 0, measuredMs: 0 }
    for (const file of sample.files) {
      const agent = agents.find(a => a.source === file.source && a.project === file.project)
      assert.ok(agent, file.path)
      assert.equal(view.agents.find(a => a.id === agent.id).score, null)
      const source = view.sources.find(s => s.source === file.source)
      assert.equal(source.usd, (file.totals ?? file).costMicroUsd / 1e6)
      for (const k of ['model', 'lastLineMs', 'phase']) assert.equal(agent[k], file[k], file.path + ' ' + k)
      const rows = responses.filter(r => r.agentId === agent.id).sort((a, b) => a.endMs - b.endMs)
      assert.deepEqual(rows.map(normalized), file.responses.map(normalized), file.path)
      const sum = { requests: 0, input: 0, output: 0, measuredOutput: 0, measuredMs: 0 }
      for (const row of rows) {
        sum.requests += row.requestCount ?? 1
        sum.input += row.input
        sum.output += row.output
        if (row.startMs != null) {
          sum.measuredOutput += row.output
          sum.measuredMs += row.endMs - row.startMs
        }
      }
      for (const k in sum) {
        assert.equal(sum[k], (file.totals ?? file)[k], file.path + ' ' + k)
        assert.equal(source[k], sum[k])
        totals[k] += sum[k]
      }
    }
    for (const k in totals) {
      if (sample.totals) assert.equal(totals[k], sample.totals[k], k)
      assert.equal(view.today[k], totals[k])
    }
    for (const [key, value] of Object.entries(sample.nowFrame ?? {})) {
      assert.ok(Math.abs((view[key] ?? view.today[key]) - value) < 1e-9, key)
    }
    assert.equal(view.today.unpriced, 0)
    assert.equal(view.quotas.length, quotas.length)
    for (const [index, q] of view.quotas.entries()) {
      assert.equal(q.percent, quotas[index].percent)
      assert.equal(q.minutes, quotas[index].minutes)
      assert.equal(q.spentUsd, view.sources.find(s => s.source === q.source).usd)
      assert.equal(q.capUsd, undefined)
    }
    assert.deepEqual((await scanner.scan(options)).responses, [])
    console.log(join(dir, sample.home), expected.now, { ...totals, rate: view.rate, average: view.today.average,
      usd: view.today.usd, quotas: view.quotas.map(q => [q.minutes, q.percent, q.spentUsd]) })
  }
}
