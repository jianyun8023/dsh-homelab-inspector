import test from 'node:test'
import assert from 'node:assert/strict'
import { demoFixture } from '../src/client/demo-fixture.js'
import { PROTECTION_FILTERS, protectionAttention, protectionList, protectionPoint, timelineRows } from '../src/client/protection.js'

const { jobs } = demoFixture.protection

test('保护任务按状态优先级排序，类型、状态和多词搜索可叠加且不修改投影', () => {
  const original = jobs.slice()
  const all = protectionList(jobs, PROTECTION_FILTERS)
  assert.deepEqual(all.counts, { all: jobs.length, ...demoFixture.protection.counts })
  assert.deepEqual(all.categories, { all: 6, backup: 3, sync: 2, telemetry: 1 })
  assert.deepEqual(all.visible.map(job => job.status), ['fail', 'unknown', 'warn', 'warn', 'warn', 'ok'])
  assert.deepEqual(protectionList(jobs, { ...PROTECTION_FILTERS, status: 'issues' }).visible.map(job => job.status), ['fail', 'unknown'])
  const filtered = protectionList(jobs, { category: 'backup', status: 'warn', query: '  PVE   pbs ' })
  assert.deepEqual(filtered.visible.map(job => job.jobId), ['pve-main-pbs'])
  assert.deepEqual(filtered.counts, { all: 2, ok: 1, warn: 1, fail: 0, unknown: 0 })
  assert.equal(filtered.categories.backup, 2)
  assert.deepEqual(protectionList(jobs, { ...PROTECTION_FILTERS, query: '找不到的来源' }).visible, [])
  assert.deepEqual(jobs, original)
})

test('失败和缺口只显示筛选后任务，保留执行失败与当前状态的区别', () => {
  const { visible } = protectionList(jobs, { ...PROTECTION_FILTERS, category: 'backup' })
  const { recentFailures, coverageGaps, included, covered } = protectionAttention(demoFixture.protection, visible)
  assert.deepEqual(recentFailures.map(row => row.jobId), ['pve-main-pbs'])
  assert.equal(visible.find(row => row.jobId === 'pve-main-pbs').status, 'warn')
  assert.equal(coverageGaps.length, 4)
  assert.ok(coverageGaps.every(gap => visible.some(job => job.jobId === gap.jobId && job.name === gap.jobName)))
  assert.equal(included, 14)
  assert.equal(covered, 14)
})

test('恢复点、状态观测与最近失败分别取时，缺失的恢复点不得使用失败时间替代', () => {
  const earlier = '2026-08-26T12:00:00Z'
  const later = '2026-08-27T12:00:00Z'
  const job = { evidenceLevel: 'execution', latest: { status: 'fail', finishedAt: later, observedAt: later } }
  assert.equal(protectionPoint(job), null)
  assert.deepEqual(protectionPoint({ ...job, lastSuccess: { finishedAt: earlier } }), { label: '完成', at: earlier })
  assert.deepEqual(protectionPoint({ ...job, evidenceLevel: 'artifact', lastSuccess: { finishedAt: later, evidence: [{ artifactAt: earlier }] } }), { label: '副本', at: earlier })
  assert.deepEqual(protectionPoint({ ...job, evidenceLevel: 'state', lastSuccess: null }), { label: '观测', at: later })
})

test('时间轴以有证据的时间倒序，保留观测、副本和未结束的记录', () => {
  const observedAt = '2026-08-27T01:30:00Z'
  const rows = [{ observedAt }, { observedAt, artifactAt: '2026-08-26T01:00:00Z' }, { startedAt: '2026-08-27T02:00:00Z' }]
  const [state, artifact, running] = rows
  assert.deepEqual(timelineRows(rows), [running, state, artifact])
  assert.deepEqual(rows, [state, artifact, running])
})
