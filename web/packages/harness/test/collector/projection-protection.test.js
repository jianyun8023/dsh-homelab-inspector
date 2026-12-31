// Protection 投影测试（condition / coverage / recovery / timeline / failures）。
//
// 断言移植自 internal/projection/protection_test.go，并用真实 SQLite 夹具
// （Store.open + persistProtectionObservation / persistRecoveryVerification）覆盖。
import test from 'node:test'
import assert from 'node:assert/strict'
import { Store } from '../../lib/collector/store.js'
import {
  buildProtectionDetail,
  buildProtectionExecution,
  buildProtectionOverview
} from '../../lib/collector/projection/protection.js'
import { nextProtectionAt } from '../../lib/collector/projection/schedule.js'

// ---- 夹具与工具 ----

function stamp(date) {
  const iso = date.toISOString()
  return iso.endsWith('.000Z') ? `${iso.slice(0, -5)}Z` : iso.replace(/0+Z$/, 'Z')
}

function openStore(t) {
  const store = Store.open(':memory:')
  t.after(() => store.close())
  return store
}

function definition(fields = {}) {
  return {
    jobId: 'job',
    provider: 'proxmox-pbs',
    category: 'backup',
    name: 'Job',
    source: 'lab-pve',
    target: 'pbs',
    timezone: 'UTC',
    schedule: '02:00',
    included: [],
    excluded: [],
    ...fields
  }
}

function evidence(fields = {}) {
  return { kind: 'test', ref: 'test://evidence', observedAt: stamp(new Date('2026-08-28T11:00:00Z')), ...fields }
}

function item(fields = {}) {
  return {
    objectId: 'vm-1',
    objectType: 'vm',
    name: 'VM 1',
    status: 'ok',
    startedAt: null,
    finishedAt: null,
    durationSeconds: null,
    error: null,
    runId: null,
    observedAt: stamp(new Date('2026-08-28T11:00:00Z')),
    evidence: [],
    ...fields
  }
}

function execution(fields = {}) {
  return {
    executionId: 'exec-1',
    jobId: 'job',
    scheduledAt: null,
    startedAt: null,
    finishedAt: null,
    nextAt: null,
    status: 'ok',
    condition: 'observed',
    durationSeconds: null,
    items: [],
    error: null,
    runId: null,
    observedAt: stamp(new Date('2026-08-28T11:00:00Z')),
    evidence: [evidence()],
    ...fields
  }
}

function observation(fields = {}) {
  return {
    jobId: 'job',
    configObserved: true,
    schedule: null,
    target: null,
    retention: null,
    execution: null,
    error: null,
    observedAt: stamp(new Date('2026-08-28T12:00:00Z')),
    ...fields
  }
}

function jobsById(overview) {
  return new Map(overview.jobs.map((job) => [job.jobId, job]))
}

// ---- 条件与覆盖缺口 ----

test('没有证据的 job 保持 unknown，已知覆盖缺口投影为 warn/partial', (t) => {
  const store = openStore(t)
  const now = new Date('2026-08-28T12:00:00Z')
  const unknown = definition({
    jobId: 'manual-image',
    provider: 'documented-manual',
    category: 'backup',
    name: '手动镜像',
    source: 'fnos',
    target: 'offline',
    schedule: 'manual',
    included: [{ id: 'system', kind: 'partition', name: '系统盘' }]
  })
  const partial = definition({
    jobId: 'argocd',
    provider: 'argocd',
    category: 'sync',
    name: 'Argo',
    source: 'k3s',
    target: 'cluster',
    schedule: '1800s',
    excluded: [{ id: 'pvc', kind: 'pvc', name: '业务 PVC', reason: '配置同步不是业务数据备份' }]
  })
  store.persistProtectionObservation(
    observation({
      jobId: partial.jobId,
      schedule: partial.schedule,
      target: partial.target,
      observedAt: stamp(now),
      execution: execution({
        executionId: 'argocd-1',
        jobId: partial.jobId,
        startedAt: stamp(now),
        finishedAt: stamp(now),
        status: 'ok',
        condition: 'observed',
        observedAt: stamp(now),
        evidence: [evidence({ ref: 'test://argocd-1', observedAt: stamp(now) })]
      })
    })
  )

  const overview = buildProtectionOverview(store, { protectionJobs: [unknown, partial] }, now, '24h')
  assert.deepEqual(overview.counts, { ok: 0, warn: 1, fail: 0, unknown: 1 })
  const jobs = jobsById(overview)

  assert.equal(jobs.get('manual-image').status, 'unknown')
  assert.equal(jobs.get('manual-image').condition, 'unknown')
  assert.equal(jobs.get('manual-image').latest, null)
  assert.equal(jobs.get('manual-image').coverage.status, 'unknown')
  assert.equal(jobs.get('manual-image').coverage.missingCount, 0)
  assert.equal(jobs.get('manual-image').reason, 'no_evidence')

  assert.equal(jobs.get('argocd').status, 'warn')
  assert.equal(jobs.get('argocd').condition, 'partial')
  assert.equal(jobs.get('argocd').coverage.gaps.length, 1)
  assert.equal(jobs.get('argocd').coverage.gaps[0].objectId, 'pvc')
  assert.equal(jobs.get('argocd').coverage.gaps[0].status, 'warn')
  assert.equal(jobs.get('argocd').coverage.gaps[0].reason, '配置同步不是业务数据备份')
  assert.equal(jobs.get('argocd').reason, 'coverage_gap')

  assert.equal(overview.coverageGaps.length, 1)
  assert.equal(overview.coverageGaps[0].objectId, 'pvc')
  // 没有执行证据时，恢复验证同样是 never_verified，不伪装成已验证。
  assert.equal(overview.recovery.condition, 'never_verified')
  assert.equal(overview.recovery.verificationCount, 0)
})

test('覆盖缺口包含缺失对象与排除项，并按 jobId/objectId 排序', (t) => {
  const store = openStore(t)
  const now = new Date('2026-08-28T12:00:00Z')
  const job = definition({
    jobId: 'pbs',
    included: [
      { id: 'a', kind: 'vm', name: 'A' },
      { id: 'b', kind: 'vm', name: 'B' }
    ],
    excluded: [{ id: 'c', kind: 'pvc', name: 'C' }]
  })
  store.persistProtectionObservation(
    observation({
      jobId: 'pbs',
      observedAt: stamp(now),
      execution: execution({
        executionId: 'pbs-1',
        jobId: 'pbs',
        startedAt: stamp(now),
        finishedAt: stamp(now),
        status: 'fail',
        condition: 'failed',
        observedAt: stamp(now),
        items: [
          item({ objectId: 'a', status: 'fail', error: 'disk full', finishedAt: stamp(now), observedAt: stamp(now) })
        ]
      })
    })
  )
  const overview = buildProtectionOverview(store, { protectionJobs: [job] }, now, '24h')
  const projected = overview.jobs[0]
  assert.equal(projected.status, 'fail')
  assert.equal(projected.coverage.status, 'partial')
  assert.equal(projected.coverage.includedCount, 2)
  assert.equal(projected.coverage.coveredCount, 0)
  assert.equal(projected.coverage.missingCount, 2)
  assert.equal(projected.coverage.excludedCount, 1)
  // job 内的缺口顺序与 Go 一致：先登记排除项，再逐个补齐未覆盖的 included 对象。
  assert.deepEqual(
    projected.coverage.gaps.map((gap) => [gap.objectId, gap.status, gap.reason]),
    [
      ['c', 'warn', 'registered exclusion'],
      ['a', 'fail', 'disk full'],
      ['b', 'unknown', 'object result is missing']
    ]
  )
  assert.deepEqual(
    overview.coverageGaps.map((gap) => gap.objectId),
    ['a', 'b', 'c']
  )
})

test('覆盖完整时 ok 执行保持 ok', (t) => {
  const store = openStore(t)
  const now = new Date('2026-08-28T12:00:00Z')
  const job = definition({ included: [{ id: 'vm-1', kind: 'vm', name: 'VM 1' }] })
  store.persistProtectionObservation(
    observation({
      observedAt: stamp(now),
      execution: execution({
        startedAt: stamp(now),
        finishedAt: stamp(now),
        observedAt: stamp(now),
        items: [item({ status: 'ok', finishedAt: stamp(now), observedAt: stamp(now) })]
      })
    })
  )
  const overview = buildProtectionOverview(store, { protectionJobs: [job] }, now, '24h')
  assert.equal(overview.jobs[0].status, 'ok')
  assert.equal(overview.jobs[0].coverage.status, 'complete')
  assert.equal(overview.jobs[0].coverage.coveredCount, 1)
  assert.equal(overview.jobs[0].condition, 'observed')
  assert.deepEqual(overview.counts, { ok: 1, warn: 0, fail: 0, unknown: 0 })
})

// ---- RPO / stale 判定 ----

test('超过 RPO 的执行标记 fail/missed，恢复验证如实展示', (t) => {
  const store = openStore(t)
  const now = new Date('2026-08-28T12:00:00Z')
  const finished = new Date(now.getTime() - 2 * 60 * 60 * 1000)
  const job = definition({
    jobId: 'expired-backup',
    provider: 'proxmox-pbs',
    name: '过期备份',
    target: 'pbs',
    schedule: '02:00',
    rpoSeconds: 3600,
    included: [{ id: 'vm-1', kind: 'vm', name: 'VM 1' }]
  })
  store.persistProtectionObservation(
    observation({
      jobId: job.jobId,
      schedule: job.schedule,
      target: job.target,
      observedAt: stamp(now),
      execution: execution({
        executionId: 'expired-1',
        jobId: job.jobId,
        scheduledAt: stamp(new Date(finished.getTime() - 60 * 60 * 1000)),
        startedAt: stamp(new Date(finished.getTime() - 60 * 1000)),
        finishedAt: stamp(finished),
        status: 'ok',
        condition: 'on_time',
        observedAt: stamp(finished),
        evidence: [evidence({ ref: 'test://expired-1', observedAt: stamp(finished) })],
        items: [item({ status: 'ok', finishedAt: stamp(finished), observedAt: stamp(finished) })]
      })
    })
  )
  const verifiedAt = new Date(now.getTime() - 30 * 60 * 1000)
  store.persistRecoveryVerification({
    verificationId: 'restore-1',
    jobId: job.jobId,
    objectId: 'vm-1',
    status: 'ok',
    condition: 'observed',
    verifiedAt: stamp(verifiedAt),
    method: 'sandbox restore',
    observedAt: stamp(now),
    evidence: [evidence({ kind: 'restore-log', ref: 'restore/restore-1', observedAt: stamp(verifiedAt) })],
    error: null
  })

  const overview = buildProtectionOverview(store, { protectionJobs: [job] }, now, '7d')
  const projected = overview.jobs[0]
  assert.equal(projected.status, 'fail')
  assert.equal(projected.condition, 'missed')
  assert.equal(projected.stale, true)
  assert.notEqual(projected.latest, null)
  assert.equal(projected.latest.status, 'ok')
  assert.equal(projected.reason, 'rpo_exceeded')

  assert.equal(projected.recovery.status, 'ok')
  assert.equal(projected.recovery.condition, 'observed')
  assert.equal(projected.recovery.verificationCount, 1)
  assert.equal(projected.recovery.verifiedCount, 1)
  assert.equal(projected.recovery.lastVerifiedAt, stamp(verifiedAt))

  assert.equal(overview.timeline.length, 1)
  assert.equal(overview.timeline[0].scheduledAt, stamp(new Date(finished.getTime() - 60 * 60 * 1000)))
  assert.equal(overview.timeline[0].finishedAt, stamp(finished))
  // 执行本身成功，但当前条件 fail：失败区必须给出投影原因。
  assert.equal(overview.recentFailures.length, 1)
  assert.equal(overview.recentFailures[0].executionId, 'expired-1')
  assert.equal(overview.recentFailures[0].status, 'fail')
  assert.equal(overview.recentFailures[0].reason, 'rpo_exceeded')

  const detail = buildProtectionDetail(store, { protectionJobs: [job] }, job.jobId, now, '30d')
  assert.notEqual(detail, null)
  assert.equal(detail.recovery.length, 1)
  assert.equal(detail.recovery[0].verificationId, 'restore-1')
  assert.equal(detail.audit.length, 3)
  assert.equal(detail.executions.length, 1)
})

test('接近 RPO（>4/5）标记 stale 并把 ok 降为 warn', (t) => {
  const store = openStore(t)
  const now = new Date('2026-08-28T12:00:00Z')
  const finished = new Date(now.getTime() - 50 * 60 * 1000)
  const job = definition({ rpoSeconds: 3600 })
  store.persistProtectionObservation(
    observation({
      observedAt: stamp(now),
      execution: execution({
        finishedAt: stamp(finished),
        startedAt: stamp(finished),
        observedAt: stamp(finished),
        evidence: [evidence({ observedAt: stamp(finished) })]
      })
    })
  )
  const overview = buildProtectionOverview(store, { protectionJobs: [job] }, now, '24h')
  const projected = overview.jobs[0]
  assert.equal(projected.status, 'warn')
  assert.equal(projected.condition, 'stale')
  assert.equal(projected.stale, true)
  assert.equal(projected.reason, 'rpo_near')
})

test('没有 RPO 时观测超过 2 小时未更新标记 stale', (t) => {
  const store = openStore(t)
  const now = new Date('2026-08-28T12:00:00Z')
  const finished = new Date(now.getTime() - 3 * 60 * 60 * 1000)
  const job = definition()
  store.persistProtectionObservation(
    observation({
      observedAt: stamp(now),
      execution: execution({
        finishedAt: stamp(finished),
        startedAt: stamp(finished),
        observedAt: stamp(finished),
        evidence: [evidence({ observedAt: stamp(finished) })]
      })
    })
  )
  const overview = buildProtectionOverview(store, { protectionJobs: [job] }, now, '24h')
  assert.equal(overview.jobs[0].status, 'warn')
  assert.equal(overview.jobs[0].condition, 'stale')
  assert.equal(overview.jobs[0].stale, true)
  assert.equal(overview.jobs[0].reason, 'observation_stale')
})

test('没有 RPO 时不按恢复点年龄判断：观测新鲜时恢复点再旧也保持 ok', (t) => {
  const store = openStore(t)
  const now = new Date('2026-08-28T12:00:00Z')
  const finished = new Date(now.getTime() - 30 * 86400 * 1000)
  store.persistProtectionObservation(
    observation({
      observedAt: stamp(now),
      execution: execution({ finishedAt: stamp(finished), startedAt: stamp(finished), observedAt: stamp(now) })
    })
  )
  const [projected] = buildProtectionOverview(store, { protectionJobs: [definition()] }, now, '30d').jobs
  assert.equal(projected.status, 'ok')
  assert.equal(projected.reason, 'current')
  assert.equal(projected.stale, false)
  assert.equal(projected.evidenceLevel, 'execution')
  assert.equal(projected.lastSuccess.executionId, 'exec-1')
})

test('状态快照来源不计算恢复点年龄，观测超过 2 小时未更新为 warn/stale', (t) => {
  const store = openStore(t)
  const now = new Date('2026-08-28T12:00:00Z')
  const job = definition({ provider: 'argocd', category: 'sync', schedule: '1800s' })
  const persist = (observedAt) => store.persistProtectionObservation(
    observation({ observedAt: stamp(observedAt), execution: execution({ observedAt: stamp(observedAt) }) })
  )
  persist(now)
  const fresh = buildProtectionOverview(store, { protectionJobs: [job] }, now, '24h').jobs[0]
  assert.deepEqual([fresh.status, fresh.reason, fresh.evidenceLevel, fresh.lastSuccess], ['ok', 'current', 'state', null])
  const later = new Date(now.getTime() + 3 * 60 * 60 * 1000)
  const stale = buildProtectionOverview(store, { protectionJobs: [job] }, later, '24h').jobs[0]
  assert.deepEqual([stale.status, stale.condition, stale.reason, stale.stale], ['warn', 'stale', 'observation_stale', true])
})

test('执行缺少完成时间时不伪造正常', (t) => {
  const store = openStore(t)
  const now = new Date('2026-08-28T12:00:00Z')
  const started = new Date(now.getTime() - 10 * 60 * 1000)
  for (const [jobId, status] of [
    ['no-finish-ok', 'ok'],
    ['no-finish-warn', 'warn'],
    ['no-finish-fail', 'fail']
  ]) {
    store.persistProtectionObservation(
      observation({
        jobId,
        observedAt: stamp(now),
        execution: execution({
          executionId: `${jobId}-1`,
          jobId,
          startedAt: stamp(started),
          finishedAt: null,
          status,
          condition: 'observed',
          observedAt: stamp(started)
        })
      })
    )
  }
  const jobs = [
    definition({ jobId: 'no-finish-ok', schedule: 'manual' }),
    definition({ jobId: 'no-finish-warn', schedule: 'manual' }),
    definition({ jobId: 'no-finish-fail', schedule: 'manual' })
  ]
  const overview = buildProtectionOverview(store, { protectionJobs: jobs }, now, '24h')
  const projected = jobsById(overview)
  assert.equal(projected.get('no-finish-ok').status, 'unknown')
  assert.equal(projected.get('no-finish-ok').reason, 'no_completion_time')
  assert.equal(projected.get('no-finish-warn').status, 'warn')
  assert.equal(projected.get('no-finish-warn').condition, 'unknown')
  assert.equal(projected.get('no-finish-warn').reason, 'no_completion_time')
  assert.equal(projected.get('no-finish-fail').status, 'fail')
  assert.equal(projected.get('no-finish-fail').reason, 'latest_failed')
  assert.deepEqual(overview.counts, { ok: 0, warn: 1, fail: 1, unknown: 1 })
})

test('成功执行没有证据时降级 warn/unknown', (t) => {
  const store = openStore(t)
  const now = new Date('2026-08-28T12:00:00Z')
  store.persistProtectionObservation(
    observation({
      observedAt: stamp(now),
      execution: execution({ startedAt: stamp(now), finishedAt: stamp(now), observedAt: stamp(now), evidence: [] })
    })
  )
  const overview = buildProtectionOverview(store, { protectionJobs: [definition()] }, now, '24h')
  assert.equal(overview.jobs[0].status, 'warn')
  assert.equal(overview.jobs[0].condition, 'unknown')
  assert.equal(overview.jobs[0].reason, 'missing_evidence')
})

// ---- 配置观测与 nextAt ----

test('配置观测覆盖 inventory 默认值，并暴露 configObservedAt 与 nextAt', (t) => {
  const store = openStore(t)
  const now = new Date('2026-08-28T12:00:00Z')
  const job = definition({
    jobId: 'pbs',
    schedule: 'manual',
    target: 'offline',
    retention: { keepLast: 2 }
  })
  store.persistProtectionObservation(
    observation({
      jobId: 'pbs',
      configObserved: true,
      schedule: '02:00',
      target: 'pbs',
      retention: { daily: 1 },
      observedAt: stamp(now)
    })
  )
  const overview = buildProtectionOverview(store, { protectionJobs: [job] }, now, '24h')
  const projected = overview.jobs[0]
  assert.equal(projected.schedule, '02:00')
  assert.equal(projected.target, 'pbs')
  assert.deepEqual(projected.retention, { daily: 1 })
  assert.equal(projected.configObservedAt, stamp(now))
  assert.equal(projected.nextAt, stamp(new Date('2026-08-29T02:00:00Z')))
  assert.equal(projected.latest, null)
  assert.equal(projected.observedAt, null)
  assert.equal(projected.configError, null)
})

test('配置观测失败时保留 configError 且状态 unknown', (t) => {
  const store = openStore(t)
  const now = new Date('2026-08-28T12:00:00Z')
  store.persistProtectionObservation(
    observation({ jobId: 'pbs', configObserved: false, error: 'source_unreachable', observedAt: stamp(now) })
  )
  const overview = buildProtectionOverview(store, { protectionJobs: [definition({ jobId: 'pbs' })] }, now, '24h')
  const projected = overview.jobs[0]
  assert.equal(projected.status, 'unknown')
  assert.equal(projected.condition, 'unknown')
  assert.equal(projected.reason, 'source_error')
  assert.equal(projected.detail, 'source_unreachable')
  assert.equal(projected.configError, 'source_unreachable')
  assert.equal(projected.latest, null)
})

test('nextAt：间隔、每日时刻、时区与不可计算计划', () => {
  const now = new Date('2026-08-28T12:00:00Z')
  assert.equal(nextProtectionAt('1800s', 'UTC', now).toISOString(), '2026-08-28T12:30:00.000Z')
  assert.equal(nextProtectionAt('15m', 'UTC', now).toISOString(), '2026-08-28T12:15:00.000Z')
  assert.equal(nextProtectionAt('2h', 'UTC', now).toISOString(), '2026-08-28T14:00:00.000Z')
  assert.equal(nextProtectionAt('02:00', 'UTC', now).toISOString(), '2026-08-29T02:00:00.000Z')
  assert.equal(nextProtectionAt('13:00', 'UTC', now).toISOString(), '2026-08-28T13:00:00.000Z')
  assert.equal(nextProtectionAt('2,22:30', 'Asia/Shanghai', new Date('2026-12-19T15:00:00Z')).toISOString(), '2026-12-19T18:30:00.000Z')
  assert.equal(nextProtectionAt('01:00, 13:00', 'UTC', now).toISOString(), '2026-08-28T13:00:00.000Z')
  assert.equal(nextProtectionAt('01:00,13:00', 'UTC', now).toISOString(), '2026-08-28T13:00:00.000Z')
  assert.equal(nextProtectionAt('manual', 'UTC', now), null)
  assert.equal(nextProtectionAt('event-driven', 'UTC', now), null)
  assert.equal(nextProtectionAt('02:00', 'Nope/Zone', now), null)

  const shanghai = new Date('2026-08-27T18:00:00Z')
  assert.equal(nextProtectionAt('02:00', 'Asia/Shanghai', shanghai).toISOString(), '2026-08-28T18:00:00.000Z')
})

// ---- 时间线、失败区与截断 ----

test('时间线升序、失败区倒序且最多 10 条', (t) => {
  const store = openStore(t)
  const now = new Date('2026-08-28T12:00:00Z')
  const job = definition({ jobId: 'job', schedule: 'manual', name: 'Job' })
  for (let index = 0; index < 12; index += 1) {
    const finished = new Date(now.getTime() - (index + 1) * 60 * 1000)
    store.persistProtectionObservation(
      observation({
        jobId: 'job',
        observedAt: stamp(finished),
        execution: execution({
          executionId: `exec-${index}`,
          jobId: 'job',
          startedAt: stamp(finished),
          finishedAt: stamp(finished),
          status: 'fail',
          condition: 'failed',
          observedAt: stamp(finished)
        })
      })
    )
  }
  const overview = buildProtectionOverview(store, { protectionJobs: [job] }, now, '24h')
  assert.equal(overview.totalCount, 12)
  assert.equal(overview.returnedCount, 12)
  assert.equal(overview.truncated, false)
  assert.equal(overview.timeline.length, 12)
  assert.equal(overview.timeline[0].executionId, 'exec-11')
  assert.equal(overview.timeline[11].executionId, 'exec-0')
  assert.equal(overview.recentFailures.length, 10)
  assert.equal(overview.recentFailures[0].executionId, 'exec-0')
  assert.equal(overview.recentFailures[9].executionId, 'exec-9')
  assert.equal(overview.jobs[0].status, 'fail')
})

test('窗口内没有失败执行但当前条件 fail 时仍给出投影失败条目', (t) => {
  const store = openStore(t)
  const now = new Date('2026-08-28T12:00:00Z')
  const finished = new Date(now.getTime() - 2 * 60 * 60 * 1000)
  const observed = new Date(now.getTime() - 25 * 60 * 60 * 1000)
  const job = definition({ jobId: 'job', schedule: 'manual', rpoSeconds: 3600 })
  store.persistProtectionObservation(
    observation({
      jobId: 'job',
      observedAt: stamp(observed),
      execution: execution({
        executionId: 'old-exec',
        jobId: 'job',
        startedAt: stamp(finished),
        finishedAt: stamp(finished),
        observedAt: stamp(observed),
        evidence: [evidence({ observedAt: stamp(finished) })]
      })
    })
  )
  const overview = buildProtectionOverview(store, { protectionJobs: [job] }, now, '24h')
  assert.equal(overview.jobs[0].status, 'fail')
  assert.equal(overview.jobs[0].condition, 'missed')
  // 执行在窗口外，但当前真值仍是 fail，首屏必须显示原因。
  assert.equal(overview.totalCount, 0)
  assert.equal(overview.timeline.length, 0)
  assert.equal(overview.recentFailures.length, 1)
  assert.equal(overview.recentFailures[0].executionId, 'old-exec')
  assert.equal(overview.recentFailures[0].reason, 'rpo_exceeded')
})

test('窗口内执行超过 200 条时报告 truncated', (t) => {
  const store = openStore(t)
  const now = new Date('2026-08-28T12:00:00Z')
  const job = definition({ jobId: 'job', provider: 'argocd', schedule: 'event-driven' })
  const inventory = { protectionJobs: [job] }
  for (let index = 0; index < 201; index += 1) {
    const at = new Date(now.getTime() - index * 60 * 1000)
    store.persistProtectionObservation(
      observation({
        jobId: 'job',
        configObserved: false,
        observedAt: stamp(at),
        execution: execution({
          executionId: stamp(at),
          jobId: 'job',
          status: 'warn',
          condition: 'observed',
          observedAt: stamp(at)
        })
      })
    )
  }
  const overview = buildProtectionOverview(store, inventory, now, '24h')
  assert.equal(overview.totalCount, 201)
  assert.equal(overview.returnedCount, 200)
  assert.equal(overview.truncated, true)
  assert.equal(overview.window, '24h')
  assert.equal(overview.generatedAt, stamp(now))
  assert.deepEqual(overview.counts, { ok: 0, warn: 1, fail: 0, unknown: 0 })

  const detail = buildProtectionDetail(store, inventory, 'job', now, '24h')
  assert.equal(detail.totalCount, 201)
  assert.equal(detail.returnedCount, 200)
  assert.equal(detail.truncated, true)
})

// ---- 详情、执行与审计 ----

test('详情按时间倒序给出执行、恢复验证与审计事件', (t) => {
  const store = openStore(t)
  const now = new Date('2026-08-28T12:00:00Z')
  const observed = new Date(now.getTime() - 60 * 60 * 1000)
  const job = definition({ jobId: 'job', name: 'Job', provider: 'proxmox-pbs' })
  store.persistProtectionObservation(
    observation({
      jobId: 'job',
      observedAt: stamp(observed),
      execution: execution({
        executionId: 'exec-1',
        jobId: 'job',
        startedAt: stamp(observed),
        finishedAt: stamp(observed),
        observedAt: stamp(observed),
        items: [item({ status: 'ok', observedAt: stamp(observed), evidence: [evidence({ ref: 'item-ref' })] })],
        evidence: [evidence({ ref: 'exec-ref' })]
      })
    })
  )
  store.persistRecoveryVerification({
    verificationId: 'restore-1',
    jobId: 'job',
    objectId: 'vm-1',
    status: 'ok',
    condition: 'observed',
    verifiedAt: stamp(now),
    method: 'sandbox restore',
    observedAt: stamp(now),
    evidence: [evidence({ kind: 'restore-log', ref: 'restore/restore-1', observedAt: stamp(now) })],
    error: null
  })
  const detail = buildProtectionDetail(store, { protectionJobs: [job] }, 'job', now, '7d')
  assert.notEqual(detail, null)
  assert.equal(detail.job.jobId, 'job')
  assert.equal(detail.totalCount, 1)
  assert.equal(detail.returnedCount, 1)
  assert.equal(detail.truncated, false)
  assert.equal(detail.recovery.length, 1)
  assert.equal(detail.audit.length, 3)
  assert.equal(detail.audit[0].eventId, 'restore-1')
  assert.equal(detail.audit[0].action, 'recorded recovery verification')
  assert.equal(detail.audit[1].eventId, 'exec-1:execution')
  assert.equal(detail.audit[1].actor, 'collector/proxmox-pbs')
  assert.equal(detail.audit[2].eventId, 'exec-1:vm-1')
  assert.equal(detail.audit[2].objectId, 'vm-1')
})

test('未知 job 详情返回 null', (t) => {
  const store = openStore(t)
  const now = new Date('2026-08-28T12:00:00Z')
  assert.equal(buildProtectionDetail(store, { protectionJobs: [definition()] }, 'missing', now, '24h'), null)
})

test('buildProtectionExecution 展示单次执行并保留原始证据', (t) => {
  const store = openStore(t)
  const now = new Date('2026-08-28T12:00:00Z')
  store.persistProtectionObservation(
    observation({
      jobId: 'job',
      observedAt: stamp(now),
      execution: execution({
        executionId: 'exec-1',
        jobId: 'job',
        startedAt: stamp(now),
        finishedAt: stamp(now),
        observedAt: stamp(now),
        runId: 'UPID:test:100',
        rawEvidence: '{"tasks":[]}',
        items: [
          item({
            status: 'fail',
            error: 'PBS connection reset',
            runId: 'UPID:test:100',
            observedAt: stamp(now),
            evidence: [evidence({ ref: 'UPID:test:100', runId: 'UPID:test:100', observedAt: stamp(now) })]
          })
        ],
        evidence: [evidence({ ref: 'UPID:test:100', runId: 'UPID:test:100', observedAt: stamp(now) })]
      })
    })
  )
  const presented = buildProtectionExecution(store, 'exec-1')
  assert.equal(presented.executionId, 'exec-1')
  assert.equal(presented.rawEvidence, '{"tasks":[]}')
  assert.equal(presented.runId, 'UPID:test:100')
  assert.equal(presented.items.length, 1)
  assert.equal(presented.items[0].error, 'PBS connection reset')
  assert.equal(presented.items[0].evidence[0].runId, 'UPID:test:100')
  assert.equal(presented.evidence[0].observedAt, stamp(now))
  assert.equal(buildProtectionExecution(store, 'missing'), null)
})

test('恢复验证缺失时保持 never_verified，状态不伪装成 ok', (t) => {
  const store = openStore(t)
  const now = new Date('2026-08-28T12:00:00Z')
  const job = definition({ jobId: 'job' })
  store.persistProtectionObservation(
    observation({
      jobId: 'job',
      observedAt: stamp(now),
      execution: execution({
        startedAt: stamp(now),
        finishedAt: stamp(now),
        observedAt: stamp(now),
        evidence: [evidence({ observedAt: stamp(now) })]
      })
    })
  )
  const overview = buildProtectionOverview(store, { protectionJobs: [job] }, now, '24h')
  assert.equal(overview.recovery.status, 'unknown')
  assert.equal(overview.recovery.condition, 'never_verified')
  assert.equal(overview.recovery.verificationCount, 0)
  assert.equal(overview.recovery.verifiedCount, 0)
  assert.equal(overview.recovery.lastVerifiedAt, null)
  assert.equal(overview.jobs[0].recovery.condition, 'never_verified')
})
