// node tools/speed-sources-cli.mjs <cli-lab>
// Compare the sanitized Windows and public samples without launching either CLI.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createScanner } from '../src/speed/sources.ts'

if (!process.argv[2]) throw new Error('Pass the sanitized cli-lab directory')
const root = resolve(process.argv[2])
const fields = ['model', 'provider', 'startMs', 'firstMs', 'endMs', 'input', 'cachedInput',
  'cacheWriteInput', 'cacheWrite1hInput', 'output', 'reasoning', 'fast', 'final']
const normalized = row => fields.map(k => row[k] ?? null)

for (const dir of ['live', '']) {
  const expected = JSON.parse(await readFile(join(root, dir, 'expected.json'), 'utf8'))
  for (const sample of [expected, expected.legacy].filter(Boolean)) {
    const scanner = createScanner()
    const options = { home: join(root, dir, sample.home), now: expected.now, sources: ['codex', 'claudeCode'] }
    const { agents, responses, quotas, warnings } = await scanner.scan(options)
    assert.deepEqual(warnings, [])
    assert.equal(agents.length, sample.files.length)
    assert.equal(responses.length, sample.files.flatMap(f => f.responses).length)
    assert.equal(new Set(responses.map(r => r.key)).size, responses.length)
    assert.deepEqual(quotas, (sample.quotas ?? []).map(q => ({ ...q, account: '' })))
    const totals = { requests: 0, input: 0, output: 0, measuredOutput: 0, measuredMs: 0 }
    for (const file of sample.files) {
      const agent = agents.find(a => a.source === file.source && a.project === file.project)
      assert.ok(agent, file.path)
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
        totals[k] += sum[k]
      }
    }
    if (sample.totals) for (const k in totals) assert.equal(totals[k], sample.totals[k], k)
    assert.deepEqual((await scanner.scan(options)).responses, [])
    console.log(join(dir, sample.home), expected.now, totals)
  }
}
