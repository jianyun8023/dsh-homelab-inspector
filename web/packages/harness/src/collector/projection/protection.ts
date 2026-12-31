/**
 * Protection 投影，移植 `internal/projection/protection.go`。
 *
 * 语义要点（不得简化）：
 * - 状态只回答「要不要处理」；证据强度（状态快照、副本、执行结果）由 provider 的 `evidenceLevel`
 *   单独展示，不压低状态；
 * - 没有执行证据的 job 是 `unknown`，覆盖状态也是 `unknown`，不显示为正常；
 * - 最近一个恢复点超过 RPO → `fail/missed`；接近 RPO（>4/5）或观测超过 2 小时未更新 → `stale`，
 *   `ok` 降为 `warn/stale`；
 * - 已登记但未被覆盖的对象、以及显式排除项都算覆盖缺口，覆盖不完整时 `ok` 降为 `warn/partial`；
 * - 恢复验证缺失时条件是 `never_verified`，不能用备份成功冒充可恢复。
 */

import type {
  EvidenceLevel,
  Inventory,
  ProtectionAuditEvent,
  ProtectionCondition,
  ProtectionCoverage,
  ProtectionCoverageGap,
  ProtectionDetail,
  ProtectionEvidence,
  ProtectionExecution,
  ProtectionFailure,
  ProtectionItem,
  ProtectionJob,
  ProtectionObject,
  ProtectionOverview,
  ProtectionRecovery,
  ProtectionReason,
  ProtectionRecoverySummary,
  ProtectionStatus,
  ProtectionTimelineEntry,
  ProtectionWindow
} from '../../types.js'
import { providerRule } from '../../registry/runtime.js'
import type {
  ProtectionDefinition,
  ProtectionEvidence as ModelEvidence,
  ProtectionExecution as ModelExecution,
  ProtectionItem as ModelItem,
  ProtectionJobState,
  ProtectionObject as ModelObject,
  ProtectionRecoveryVerification
} from '../model.js'
import { STALE_AFTER_MS } from '../model.js'
import type { Store } from '../store.js'
import { nextProtectionAt } from './schedule.js'
import {
  compareTime,
  formatOptional,
  formatOptionalDate,
  formatTimeString,
  formatTimestamp,
  parseTime,
  subtractTime,
  timeFromDate
} from './time.js'

const STALE_AFTER_NANOSECONDS = STALE_AFTER_MS * 1_000_000
const WINDOW_SECONDS: Record<ProtectionWindow, number> = {
  '24h': 24 * 60 * 60,
  '7d': 7 * 24 * 60 * 60,
  '30d': 30 * 24 * 60 * 60
}

/** Go `protectionWindow`：未知窗口按 24h 处理（调用方负责传入合法窗口）。 */
function windowSeconds(window: ProtectionWindow): number {
  return WINDOW_SECONDS[window] ?? WINDOW_SECONDS['24h']
}

function sinceFor(now: Date, window: ProtectionWindow): Date {
  return new Date(now.getTime() - windowSeconds(window) * 1000)
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/** 缺省 job 状态（Go map 取不到时是零值）。 */
function emptyJobState(jobId: string): ProtectionJobState {
  return {
    jobId,
    configObserved: false,
    schedule: null,
    target: null,
    retention: null,
    observedAt: '',
    error: null
  }
}

/** Protection 总览，对应 Go `BuildProtectionOverview`。 */
export function buildProtectionOverview(
  store: Store,
  inventory: Inventory,
  now: Date,
  window: ProtectionWindow
): ProtectionOverview {
  const states = store.protectionJobStates()
  const since = sinceFor(now, window)
  const result: ProtectionOverview = {
    totalCount: 0,
    returnedCount: 0,
    truncated: false,
    generatedAt: formatTimestamp(timeFromDate(now)),
    window,
    counts: { ok: 0, warn: 0, fail: 0, unknown: 0 },
    jobs: [],
    timeline: [],
    recentFailures: [],
    coverageGaps: [],
    recovery: recoverySummary([])
  }
  for (const definition of inventory.protectionJobs ?? []) {
    const job = buildProtectionJob(store, definition, states.get(definition.jobId), now)
    result.jobs.push(job)
    result.counts[job.status] += 1
    result.coverageGaps.push(...job.coverage.gaps)
    // 总览只用时间线与失败摘要，不读取每次执行的原始证据。
    const executions = store.protectionExecutions(definition.jobId, since, 200, { rawEvidence: false })
    const total = store.protectionExecutionCount(definition.jobId, since)
    result.totalCount += total
    result.returnedCount += executions.length
    result.truncated = result.truncated || total > executions.length
    let hasFailure = false
    for (const execution of executions) {
      result.timeline.push(timelineEntry(definition, execution))
      if (execution.status === 'fail') {
        hasFailure = true
        result.recentFailures.push(failureEntry(definition, execution))
      }
    }
    if (job.status === 'fail' && !hasFailure) {
      // 错过 RPO 可能是当前真值，但对应执行已在所选窗口之外；保留到失败区，
      // 避免首屏隐藏原因。
      result.recentFailures.push(projectionFailure(job))
    }
  }
  result.jobs.sort((a, b) => compareStrings(a.jobId, b.jobId))
  result.timeline.sort((a, b) => timelineTime(a) - timelineTime(b))
  result.recentFailures.sort((a, b) => failureTime(b) - failureTime(a))
  if (result.recentFailures.length > 10) result.recentFailures = result.recentFailures.slice(0, 10)
  result.coverageGaps.sort((a, b) => {
    const byJob = compareStrings(a.jobId, b.jobId)
    return byJob !== 0 ? byJob : compareStrings(a.objectId, b.objectId)
  })
  result.recovery = recoverySummary(store.protectionRecoveryVerifications(null, new Date(0), 200))
  return result
}

/** Protection 详情，对应 Go `BuildProtectionDetail`；未知 job 返回 `null`。 */
export function buildProtectionDetail(
  store: Store,
  inventory: Inventory,
  jobId: string,
  now: Date,
  window: ProtectionWindow
): ProtectionDetail | null {
  const definition = (inventory.protectionJobs ?? []).find((candidate) => candidate.jobId === jobId)
  if (definition === undefined) return null
  const states = store.protectionJobStates()
  const job = buildProtectionJob(store, definition, states.get(jobId), now)
  const since = sinceFor(now, window)
  const executions = store.protectionExecutions(jobId, since, 200)
  const total = store.protectionExecutionCount(jobId, since)
  const recoveryValues = store.protectionRecoveryVerifications(jobId, new Date(0), 200)
  const presentedRecovery = recoveryValues.map((value) => presentProtectionRecovery(value))
  return {
    totalCount: total,
    returnedCount: executions.length,
    truncated: total > executions.length,
    job,
    executions: executions.map((execution) => presentProtectionExecution(execution)),
    recovery: presentedRecovery,
    audit: protectionAudit(definition, executions, presentedRecovery)
  }
}

/** 单次执行详情，对应 Go `BuildProtectionExecution`。 */
export function buildProtectionExecution(store: Store, executionId: string): ProtectionExecution | null {
  const value = store.protectionExecution(executionId)
  return value === null ? null : presentProtectionExecution(value)
}

/** 单个 job 投影，对应 Go `buildProtectionJob`。 */
function buildProtectionJob(
  store: Store,
  definition: ProtectionDefinition,
  state: ProtectionJobState | undefined,
  now: Date
): ProtectionJob {
  const jobState = state ?? emptyJobState(definition.jobId)
  const latest = store.latestProtectionExecution(definition.jobId)
  let schedule = definition.schedule
  let target = definition.target
  let retention = definition.retention ?? null
  if (jobState.configObserved) {
    if (jobState.schedule !== null) schedule = jobState.schedule
    if (jobState.target !== null) target = jobState.target
    if (jobState.retention !== null) retention = jobState.retention
  }
  // 未登记的 provider 没有来源，只会留下来源错误观测，按最严格的执行证据处理。
  const evidenceLevel = providerRule(definition.provider)?.evidence ?? 'execution'
  const point = evidenceLevel === 'state' ? null : store.latestProtectionRecoveryPoint(definition.jobId)
  const evaluation = evaluateProtection(definition, jobState, latest, point, evidenceLevel, now)
  let { status, condition, reason } = evaluation
  // 最近一次尚无结果时，覆盖范围按上一个恢复点统计。
  const coverage = protectionCoverage(definition, latest?.status === 'unknown' && point !== null ? point : latest)
  if (status === 'ok' && coverage.status !== 'complete') {
    status = 'warn'
    condition = 'partial'
    reason = 'coverage_gap'
  }
  const recovery = recoverySummary(store.protectionRecoveryVerifications(definition.jobId, new Date(0), 200))
  const job: ProtectionJob = {
    jobId: definition.jobId,
    provider: definition.provider,
    category: definition.category,
    name: definition.name,
    source: definition.source,
    target,
    timezone: definition.timezone,
    schedule,
    rpoSeconds: definition.rpoSeconds ?? null,
    retention,
    nextAt: null,
    evidenceLevel,
    status,
    condition,
    stale: evaluation.stale,
    reason,
    detail: evaluation.detail,
    latest: null,
    lastSuccess: point === null ? null : presentProtectionExecution(point),
    coverage,
    recovery,
    observedAt: null,
    configObservedAt: null,
    configError: null
  }
  if (jobState.configObserved) {
    job.nextAt = formatOptionalDate(nextProtectionAt(schedule, definition.timezone, now))
    job.configObservedAt = formatOptional(jobState.observedAt)
  } else if (latest !== null && latest.nextAt !== null) {
    job.nextAt = formatOptional(latest.nextAt)
  }
  if (jobState.error !== null) job.configError = jobState.error
  if (latest !== null) {
    job.latest = presentProtectionExecution(latest)
    job.observedAt = formatOptional(latest.observedAt)
  }
  if (job.nextAt === null) {
    job.nextAt = formatOptionalDate(nextProtectionAt(schedule, definition.timezone, now))
  }
  return job
}

interface ProtectionEvaluation {
  status: ProtectionStatus
  condition: ProtectionCondition
  stale: boolean
  reason: ProtectionReason
  detail: string | null
}

/** 恢复点时间：执行完成时间，没有时用副本时间。 */
function recoveryPointTime(execution: ModelExecution): string | null {
  return execution.finishedAt ?? execution.evidence[0]?.artifactAt ?? null
}

function olderThan(now: Date, value: string, nanoseconds: number): boolean {
  return subtractTime(timeFromDate(now), parseTime(value)) > nanoseconds
}

/**
 * 状态只回答「要不要处理」，证据强度由 `evidenceLevel` 单独表达：
 * - 最近一次读取来源失败 → `unknown`；最近一次尝试失败 → `fail`，即使更早有成功记录。
 * - 执行与副本来源按最近一个恢复点（成功或带提醒完成、有完成或副本时间）计算年龄：超过 RPO 为
 *   `fail/missed`，超过 4/5 为 `stale`。最近一次尚无结果时按上一个恢复点判断，不因运行中变成 `unknown`。
 * - 没有 RPO 时不判断恢复点年龄，只判断观测是否超过 2 小时未更新；有 RPO 时同样检查观测是否过期。
 * - 状态快照来源没有逐次结果，只按当前状态与观测时间判断。
 */
function evaluateProtection(
  definition: ProtectionDefinition,
  state: ProtectionJobState,
  latest: ModelExecution | null,
  point: ModelExecution | null,
  evidenceLevel: EvidenceLevel,
  now: Date
): ProtectionEvaluation {
  const result = (
    status: ProtectionStatus,
    condition: ProtectionCondition,
    reason: ProtectionReason,
    detail: string | null = null,
    stale = false
  ): ProtectionEvaluation => ({ status, condition, stale, reason, detail })
  if (state.error !== null) return result('unknown', 'unknown', 'source_error', state.error)
  if (latest === null) return result('unknown', 'unknown', 'no_evidence')
  if (latest.status === 'fail') return result('fail', latest.condition, 'latest_failed', latest.error)
  const observationStale = olderThan(now, latest.observedAt, STALE_AFTER_NANOSECONDS)

  if (evidenceLevel === 'state') {
    if (latest.status === 'unknown') return result('unknown', 'unknown', 'no_result', latest.error)
    if (observationStale) return result('warn', 'stale', 'observation_stale', null, true)
    return latest.status === 'ok'
      ? result('ok', latest.condition, 'current')
      : result('warn', latest.condition, 'latest_warn', latest.error)
  }

  if (point === null) {
    if (latest.status === 'unknown') return result('unknown', 'unknown', 'no_result', latest.error)
    // 来源报告了成功或提醒，却没有完成时间或副本时间，无法计算恢复点年龄。
    return result(latest.status === 'ok' ? 'unknown' : 'warn', 'unknown', 'no_completion_time', latest.error)
  }
  if (point.status === 'ok' && point.evidence.length === 0) return result('warn', 'unknown', 'missing_evidence')
  const awaiting = latest.executionId !== point.executionId
  const pointTime = recoveryPointTime(point) as string
  const rpo = definition.rpoSeconds == null ? null : definition.rpoSeconds * 1_000_000_000
  if (rpo !== null && olderThan(now, pointTime, rpo)) return result('fail', 'missed', 'rpo_exceeded', null, true)
  const nearRpo = rpo !== null && olderThan(now, pointTime, Math.floor((rpo * 4) / 5))
  if (point.status === 'warn') return result('warn', point.condition, 'latest_warn', point.error, nearRpo || observationStale)
  if (nearRpo) return result('warn', 'stale', 'rpo_near', null, true)
  if (observationStale) return result('warn', 'stale', 'observation_stale', null, true)
  return awaiting
    ? result('ok', point.condition, 'awaiting_result', latest.error)
    : result('ok', point.condition, 'current')
}

/** 覆盖统计，对应 Go `protectionCoverage`。 */
function protectionCoverage(
  definition: ProtectionDefinition,
  latest: ModelExecution | null
): ProtectionCoverage {
  const included = (definition.included ?? []).map((object) => presentObject(object))
  const excluded = (definition.excluded ?? []).map((object) => presentObject(object))
  const result: ProtectionCoverage = {
    included,
    excluded,
    includedCount: included.length,
    coveredCount: 0,
    missingCount: 0,
    excludedCount: excluded.length,
    status: 'unknown',
    gaps: []
  }
  for (const object of definition.excluded ?? []) {
    const reason = object.reason !== undefined && object.reason !== '' ? object.reason : 'registered exclusion'
    result.gaps.push({
      jobId: definition.jobId,
      objectId: object.id,
      objectType: object.kind,
      name: object.name,
      status: 'warn',
      reason
    })
  }
  if (excluded.length > 0) result.status = 'partial'
  if (latest === null) return result
  const items = new Map<string, ModelItem>()
  for (const item of latest.items) items.set(item.objectId, item)
  if (excluded.length === 0) result.status = 'complete'
  for (const object of definition.included ?? []) {
    const item = items.get(object.id)
    if (item !== undefined && item.status === 'ok') {
      result.coveredCount += 1
      continue
    }
    result.missingCount += 1
    result.status = 'partial'
    const status: ProtectionStatus = item === undefined ? 'unknown' : item.status
    let reason = 'object result is missing'
    if (item !== undefined && item.error !== null) reason = item.error
    result.gaps.push({
      jobId: definition.jobId,
      objectId: object.id,
      objectType: object.kind,
      name: object.name,
      status,
      reason
    })
  }
  return result
}

function presentObject(object: ModelObject): ProtectionObject {
  const presented: ProtectionObject = { id: object.id, kind: object.kind, name: object.name }
  if (object.reason !== undefined && object.reason !== '') presented.reason = object.reason
  return presented
}

/** 执行展示，对应 Go `presentProtectionExecution`。 */
function presentProtectionExecution(value: ModelExecution): ProtectionExecution {
  const presented: ProtectionExecution = {
    executionId: value.executionId,
    jobId: value.jobId,
    scheduledAt: formatOptional(value.scheduledAt),
    startedAt: formatOptional(value.startedAt),
    finishedAt: formatOptional(value.finishedAt),
    nextAt: formatOptional(value.nextAt),
    status: value.status,
    condition: value.condition,
    durationSeconds: value.durationSeconds ?? null,
    items: value.items.map((item) => presentProtectionItem(item)),
    error: value.error,
    runId: value.runId,
    observedAt: formatTimeString(value.observedAt),
    evidence: presentEvidence(value.evidence)
  }
  // Go `rawEvidence` 是 omitempty 指针：没有原始证据时不输出，避免伪造。
  if (value.rawEvidence != null) presented.rawEvidence = value.rawEvidence
  return presented
}

function presentProtectionItem(item: ModelItem): ProtectionItem {
  return {
    objectId: item.objectId,
    objectType: item.objectType,
    name: item.name,
    status: item.status,
    startedAt: formatOptional(item.startedAt),
    finishedAt: formatOptional(item.finishedAt),
    durationSeconds: item.durationSeconds ?? null,
    error: item.error,
    runId: item.runId,
    observedAt: formatTimeString(item.observedAt),
    evidence: presentEvidence(item.evidence)
  }
}

function presentEvidence(values: ModelEvidence[]): ProtectionEvidence[] {
  return values.map((value) => {
    const presented: ProtectionEvidence = {
      kind: value.kind,
      ref: value.ref,
      runId: value.runId ?? null,
      observedAt: formatTimeString(value.observedAt)
    }
    if (value.artifactAt) presented.artifactAt = formatTimeString(value.artifactAt)
    if (value.summary != null) presented.summary = value.summary
    return presented
  })
}

function presentProtectionRecovery(value: ProtectionRecoveryVerification): ProtectionRecovery {
  return {
    verificationId: value.verificationId,
    jobId: value.jobId,
    objectId: value.objectId,
    status: value.status,
    condition: value.condition,
    verifiedAt: formatOptional(value.verifiedAt),
    method: value.method,
    evidence: presentEvidence(value.evidence),
    error: value.error,
    observedAt: formatTimeString(value.observedAt)
  }
}

/** 恢复验证摘要，对应 Go `recoverySummary`；没有任何验证时是 `never_verified`。 */
function recoverySummary(values: ProtectionRecoveryVerification[]): ProtectionRecoverySummary {
  const result: ProtectionRecoverySummary = {
    status: 'unknown',
    condition: 'never_verified',
    lastVerifiedAt: null,
    verificationCount: values.length,
    verifiedCount: 0
  }
  let lastVerified: string | null = null
  for (const value of values) {
    if (
      value.verifiedAt !== null &&
      (lastVerified === null || compareTime(parseTime(value.verifiedAt), parseTime(lastVerified)) > 0)
    ) {
      lastVerified = value.verifiedAt
    }
    if (value.status === 'ok') result.verifiedCount += 1
  }
  result.lastVerifiedAt = formatOptional(lastVerified)
  if (values.length > 0) {
    result.status = values[0].status
    result.condition = values[0].condition
  }
  return result
}

/** 审计视图，对应 Go `protectionAudit`：执行、对象结果与恢复验证按时间倒序。 */
function protectionAudit(
  definition: ProtectionDefinition,
  executions: ModelExecution[],
  recovery: ProtectionRecovery[]
): ProtectionAuditEvent[] {
  const result: ProtectionAuditEvent[] = []
  for (const execution of executions) {
    result.push({
      eventId: `${execution.executionId}:execution`,
      jobId: definition.jobId,
      executionId: execution.executionId,
      objectId: null,
      actor: `collector/${definition.provider}`,
      action: 'observed protection execution',
      status: execution.status,
      at: formatTimeString(execution.observedAt),
      evidence: presentEvidence(execution.evidence)
    })
    for (const item of execution.items) {
      result.push({
        eventId: `${execution.executionId}:${item.objectId}`,
        jobId: definition.jobId,
        executionId: execution.executionId,
        objectId: item.objectId,
        actor: `collector/${definition.provider}`,
        action: 'observed object result',
        status: item.status,
        at: formatTimeString(item.observedAt),
        evidence: presentEvidence(item.evidence)
      })
    }
  }
  for (const value of recovery) {
    result.push({
      eventId: value.verificationId,
      jobId: definition.jobId,
      executionId: '',
      objectId: value.objectId,
      actor: 'recovery-verification',
      action: 'recorded recovery verification',
      status: value.status,
      at: value.observedAt,
      evidence: value.evidence
    })
  }
  result.sort((a, b) => compareStrings(b.at, a.at))
  return result
}

function timelineEntry(definition: ProtectionDefinition, execution: ModelExecution): ProtectionTimelineEntry {
  return {
    jobId: definition.jobId,
    jobName: definition.name,
    category: definition.category,
    ...(execution.evidence[0]?.artifactAt ? { artifactAt: formatTimeString(execution.evidence[0].artifactAt) } : {}),
    executionId: execution.executionId,
    scheduledAt: formatOptional(execution.scheduledAt),
    startedAt: formatOptional(execution.startedAt),
    finishedAt: formatOptional(execution.finishedAt),
    status: execution.status,
    condition: execution.condition,
    durationSeconds: execution.durationSeconds ?? null,
    runId: execution.runId,
    observedAt: formatTimeString(execution.observedAt)
  }
}

function failureEntry(definition: ProtectionDefinition, execution: ModelExecution): ProtectionFailure {
  const presented = presentProtectionExecution(execution)
  return {
    jobId: definition.jobId,
    jobName: definition.name,
    executionId: execution.executionId,
    status: execution.status,
    condition: execution.condition,
    finishedAt: formatOptional(execution.finishedAt),
    error: execution.error,
    items: presented.items.filter((item) => item.status !== 'ok')
  }
}

/** 当前条件为 fail 但窗口内没有失败执行时的失败条目（Go `projectionFailure`）；原因以代码给出。 */
function projectionFailure(job: ProtectionJob): ProtectionFailure {
  let executionId = `${job.jobId}:projection`
  let finishedAt: string | null = null
  let items: ProtectionItem[] = []
  if (job.latest !== null && job.latest !== undefined) {
    executionId = job.latest.executionId
    finishedAt = job.latest.finishedAt ?? null
    items = job.latest.items.filter((item) => item.status !== 'ok')
  }
  return {
    jobId: job.jobId,
    jobName: job.name,
    executionId,
    status: job.status,
    condition: job.condition,
    finishedAt,
    error: job.detail,
    reason: job.reason,
    items
  }
}

/** 时间线排序键：scheduledAt → finishedAt → startedAt → observedAt 的首个可解析时间。 */
function timelineTime(entry: ProtectionTimelineEntry): number {
  for (const candidate of [entry.scheduledAt, entry.finishedAt, entry.artifactAt, entry.startedAt, entry.observedAt]) {
    if (candidate === null || candidate === undefined || candidate === '') continue
    try {
      return parseTime(candidate).milliseconds
    } catch {
      continue
    }
  }
  return Number.NEGATIVE_INFINITY
}

/** 失败排序键：只有 finishedAt；缺失时排在最后（对应 Go 零值时间）。 */
function failureTime(entry: ProtectionFailure): number {
  if (entry.finishedAt === null || entry.finishedAt === undefined) return Number.NEGATIVE_INFINITY
  try {
    return parseTime(entry.finishedAt).milliseconds
  } catch {
    return Number.NEGATIVE_INFINITY
  }
}
