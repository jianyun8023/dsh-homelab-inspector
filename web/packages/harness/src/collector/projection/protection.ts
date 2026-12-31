/**
 * Protection 投影，移植 `internal/projection/protection.go`。
 *
 * 语义要点（不得简化）：
 * - 没有执行证据的 job 是 `unknown`，覆盖状态也是 `unknown`，不显示为正常；
 * - 执行超过 RPO → `fail/missed`；接近 RPO（>4/5）或普通证据超过 2 小时 → `stale`，
 *   `ok` 降为 `warn/stale`；
 * - 已登记但未被覆盖的对象、以及显式排除项都算覆盖缺口，覆盖不完整时 `ok` 降为 `warn/partial`；
 * - 恢复验证缺失时条件是 `never_verified`，不能用备份成功冒充可恢复。
 */

import type {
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
  ProtectionRecoverySummary,
  ProtectionStatus,
  ProtectionTimelineEntry,
  ProtectionWindow
} from '../../types.js'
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
  const evaluation = evaluateProtection(definition, jobState, latest, now)
  let { status, condition, stale, reason } = evaluation
  const coverage = protectionCoverage(definition, latest)
  if (status === 'ok' && coverage.status !== 'complete') {
    status = 'warn'
    condition = 'partial'
    reason = 'registered protection scope has uncovered objects'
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
    status,
    condition,
    stale,
    reason,
    latest: null,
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
  reason: string
}

/** 条件判定，对应 Go `evaluateProtection`。 */
function evaluateProtection(
  definition: ProtectionDefinition,
  state: ProtectionJobState,
  latest: ModelExecution | null,
  now: Date
): ProtectionEvaluation {
  if (!state.configObserved && latest === null) {
    if (state.error !== null) {
      return { status: 'unknown', condition: 'unknown', stale: false, reason: state.error }
    }
    return { status: 'unknown', condition: 'unknown', stale: false, reason: 'no execution evidence' }
  }
  if (latest === null) {
    return { status: 'unknown', condition: 'unknown', stale: false, reason: 'no execution evidence' }
  }
  let status = latest.status
  let condition = latest.condition
  let reason = 'execution evidence is current'
  let stale = false
  const artifactAt = latest.evidence[0]?.artifactAt
  if (latest.finishedAt === null && artifactAt) {
    const age = subtractTime(timeFromDate(now), parseTime(artifactAt))
    const overdue = definition.rpoSeconds && age > definition.rpoSeconds * 1_000_000_000
    if (overdue) return { status: 'fail', condition: 'missed', stale: true, reason: '最新副本已超过保护时限' }
    const missing = latest.items.some(item => item.status === 'unknown')
    return { status: status === 'ok' ? 'warn' : status, condition: missing ? 'partial' : condition, stale: false,
      reason: latest.error ?? (missing ? '部分位置缺少副本' : '已找到副本，未验证恢复') }
  }
  if (latest.finishedAt === null) {
    if (status === 'fail') {
      return {
        status,
        condition,
        stale: false,
        reason: 'source reported a failed execution without a finish time'
      }
    }
    if (status === 'warn') {
      return {
        status,
        condition: 'unknown',
        stale: false,
        reason: 'source reported a state without an execution completion time'
      }
    }
    return {
      status: 'unknown',
      condition: 'unknown',
      stale: false,
      reason: 'latest execution has no finish time'
    }
  }
  if (status === 'ok' && latest.evidence.length === 0) {
    return {
      status: 'warn',
      condition: 'unknown',
      stale: false,
      reason: 'successful execution has no evidence'
    }
  }
  const age = subtractTime(timeFromDate(now), parseTime(latest.finishedAt))
  const rpoSeconds = definition.rpoSeconds ?? null
  if (rpoSeconds !== null) {
    const rpo = rpoSeconds * 1_000_000_000
    if (age > rpo) {
      return {
        status: 'fail',
        condition: 'missed',
        stale: true,
        reason: 'latest successful execution is beyond the RPO'
      }
    }
    if (age > Math.floor((rpo * 4) / 5)) {
      stale = true
      if (status === 'ok') {
        status = 'warn'
        condition = 'stale'
        reason = 'latest execution is close to the RPO'
      }
    }
  } else if (age > STALE_AFTER_NANOSECONDS) {
    stale = true
    if (status === 'ok') {
      status = 'warn'
      condition = 'stale'
      reason = 'latest evidence is older than two hours'
    }
  }
  if (status === 'fail') {
    return { status, condition, stale, reason: 'one or more required objects failed' }
  }
  if (status === 'unknown') {
    return { status, condition: 'unknown', stale, reason: 'source did not provide enough evidence' }
  }
  return { status, condition, stale, reason }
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

/** 当前条件为 fail 但窗口内没有失败执行时的失败条目（Go `projectionFailure`）。 */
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
    error: job.reason,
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
