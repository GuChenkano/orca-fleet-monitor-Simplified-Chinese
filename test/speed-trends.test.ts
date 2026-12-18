import assert from 'node:assert/strict'
import { test } from 'node:test'
import { HISTORY_WINDOW_MS } from '../src/history.ts'
import { SPEED_TTL } from '../src/speed/pair.ts'
import { SpeedTrends } from '../src/speed/trends.ts'

const START = 1_800_000_000_000

test('趋势按设备隔离，保留真实非百分比读数与整数并发，重复快照不造点', () => {
  const trends = new SpeedTrends()
  trends.add('local', START, 250, 3)
  trends.add('remote', START, 900, 7)
  trends.add('local', START, 999, 99)
  trends.add('local', START + 1000, 0, 0)
  assert.deepEqual(trends.read('local', START + 1000), { since: START, t: [START, START + 1000], rate: [250, 0], requests: [3, 0] })
  assert.deepEqual(trends.read('remote', START + 1000).rate, [900])
  assert.deepEqual(trends.read('missing', START).t, [])
})

test('同分钟的速率和并发峰值分开保留各自时间，末点是真实空闲值', () => {
  const trends = new SpeedTrends()
  for (let i = 0; i < 60; i++) trends.add('local', START + i * 1000, i === 11 ? 73 : 0, i === 29 ? 5 : 0)
  const view = trends.read('local', START + 59_000)
  assert.deepEqual(view.rate, [73, 0])
  assert.deepEqual(view.requests, [5, 0])
  assert.deepEqual(view.t, [START + 11_000, START + 59_000])
  assert.deepEqual(view.requestsT, [START + 29_000, START + 59_000])
})

test('连续采样在 30 分钟窗口内滚动压缩，每种指标每分钟至多两个实测点', () => {
  const trends = new SpeedTrends()
  for (let second = 0; second <= 1900; second++) trends.add('local', START + second * 1000, second * 10, second % 5)
  const end = START + 1900_000
  const view = trends.read('local', end)
  assert.ok(view.t.length <= 62 && view.requests.length <= 62)
  assert.equal((view.requestsT ?? view.t).length, view.requests.length)
  assert.ok(view.t.every(t => t >= end - HISTORY_WINDOW_MS))
  assert.equal(view.t.at(-1), end)
  assert.equal(view.rate.at(-1), 19000)
  assert.equal(view.requests.at(-1), 0)
  assert.ok(view.requests.every(Number.isInteger))
  assert.ok(view.rate.every(v => Number.isInteger(v / 10)))
})

test('缺测清除、过期重新采样与后台窗口过期不会延续旧曲线或补零', () => {
  const trends = new SpeedTrends()
  trends.add('remote', START, 80, 2)
  trends.add('remote', START + SPEED_TTL + 1, 40, 1)
  assert.deepEqual(trends.read('remote', START + SPEED_TTL + 1).rate, [40])
  trends.clear('remote')
  assert.deepEqual(trends.read('remote', START).rate, [])
  trends.add('remote', START + 20_000, 0, 0)
  assert.deepEqual(trends.read('remote', START + 20_000).rate, [0])
  assert.deepEqual(trends.read('remote', START + HISTORY_WINDOW_MS + 21_000).t, [])
})
