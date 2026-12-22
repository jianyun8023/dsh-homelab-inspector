/**
 * 总览/节点/历史投影，移植 `internal/projection/projection.go`。
 *
 * 真值语义必须与 Go 完全一致：
 * - 未绑定任何模块的节点是 `unmonitored`，不当作正常；
 * - 绑定模块但缺证据、或证据超过 2 小时，`stale=true`，状态至少降为 `warn`；
 * - `stale` 不会把 `fail` 抬成 `warn`；
 * - 异常 ack 是否生效按评估时刻判定，到期后仍展示到期时间与备注，但不计为已确认。
 */

import type {
  Anomaly as AnomalyDTO,
  CheckResult as CheckDTO,
  ConfigMetadata,
  HistoryBucket,
  HistoryEvidence,
  HistoryResponse,
  Inventory,
  NodeDetail,
  Overview,
  OverviewNode,
  OverviewProjection,
  Result,
  Run as RunDTO
} from '../../types.js'
import type { Anomaly, CheckResult, Run, Status, TargetResult } from '../model.js'
import { modulesForTarget } from '../inventory.js'
import type { Store } from '../store.js'
import {
  compareTime,
  formatOptional,
  formatTimeString,
  formatTimestamp,
  goDurationString,
  parseTime,
  subtractTime,
  timeFromDate
} from './time.js'

/** Go `staleAfter`。 */
const STALE_AFTER_NANOSECONDS = 2 * 60 * 60 * 1_000_000_000

interface NodeAggregation {
  nodes: OverviewNode[]
  counts: OverviewProjection['counts']
}

/**
 * 按固定 as-of 时刻聚合节点，对应 Go `buildNodesAt`。
 * `BuildOverview` 与 `BuildProjectionAt` 共用这套逻辑，避免实时/回放两套真值。
 */
function buildNodesAt(store: Store, inventory: Inventory, asOf: Date): NodeAggregation {
  const nodes: OverviewNode[] = []
  const counts: OverviewProjection['counts'] = { unmonitored: 0, ok: 0, warn: 0, fail: 0 }
  const asOfValue = timeFromDate(asOf)
  for (const source of inventory.nodes ?? []) {
    const bindings = modulesForTarget(inventory, source.id)
    if (bindings.length === 0) {
      nodes.push({ ...source, modules: bindings, status: 'unmonitored', stale: false, updatedAt: null })
      counts.unmonitored += 1
      continue
    }
    const results: TargetResult[] = []
    for (const module of bindings) {
      const result = store.latestTargetAt(module, source.id, asOf)
      if (result !== null) results.push(result)
    }
    let stale = results.length !== bindings.length
    let latest: string | null = null
    let status: Status = 'ok'
    for (const result of results) {
      const observedAt = parseTime(result.observedAt)
      if (subtractTime(asOfValue, observedAt) > STALE_AFTER_NANOSECONDS) stale = true
      if (latest === null || compareTime(observedAt, parseTime(latest)) > 0) latest = result.observedAt
      if (result.error !== null || result.status === 'fail') {
        status = 'fail'
      } else if (result.status === 'warn' && status !== 'fail') {
        status = 'warn'
      }
    }
    // 缺证据/过期只降级到 warn，绝不掩盖 fail。
    if (stale && status !== 'fail') status = 'warn'
    nodes.push({
      ...source,
      modules: bindings,
      status,
      stale,
      updatedAt: latest === null ? null : formatTimeString(latest)
    })
    counts[status] += 1
  }
  return { nodes, counts }
}

/** 投影核心：不带 config 的 overview，对应 Go `buildOverview(..., nil)`。 */
function buildOverviewCore(store: Store, inventory: Inventory, now: Date): OverviewProjection {
  const { nodes, counts } = buildNodesAt(store, inventory, now)
  const running = store.runningRun()
  const queued = store.queuedRuns().map((value) => presentRun(value))
  // 已退役设备的历史异常不再进入当前总览，但不会删除或关闭库里的 occurrence。
  // service 目标（如 Scrutiny 的 smart）是合法的巡检目标，必须一并保留，
  // 否则它们的未恢复异常会被静默隐藏。
  const currentTargets = new Set<string>([
    ...(inventory.nodes ?? []).map((node) => node.id),
    ...(inventory.services ?? []).map((service) => service.id)
  ])
  const anomalies = store
    .openAnomalies()
    .filter((value) => currentTargets.has(value.target))
    .map((value) => presentAnomaly(value, now))
  return {
    generatedAt: formatTimestamp(timeFromDate(now)),
    counts,
    nodes,
    running: running === null ? null : presentRun(running),
    queued,
    anomalies
  }
}

/** 当前总览（带配置元数据），对应 Go `BuildOverview` / `BuildOverviewWithConfig`。 */
export function buildOverview(
  store: Store,
  inventory: Inventory,
  now: Date,
  config: ConfigMetadata
): Overview {
  return buildOverviewWithConfig(store, inventory, now, config)
}

/** 与 `buildOverview` 同名语义（Go 保留两个入口）；config 必须是真实快照元数据。 */
export function buildOverviewWithConfig(
  store: Store,
  inventory: Inventory,
  now: Date,
  config: ConfigMetadata
): Overview {
  const projection = buildOverviewCore(store, inventory, now)
  return {
    generatedAt: projection.generatedAt,
    config,
    counts: projection.counts,
    nodes: projection.nodes,
    running: projection.running,
    queued: projection.queued,
    anomalies: projection.anomalies
  }
}

/**
 * 按 as-of 时刻回放历史投影，对应 Go `BuildProjectionAt`。
 *
 * 每个 (module,target) 取 asOf 或之前最近一次结果；异常取 asOf 时刻打开的 occurrence，
 * ack 到期同样按 asOf 判定。历史瞬间没有运行中/排队任务。
 *
 * 注意：Go 该响应不带 `config`（`omitempty`），`/v1/projections/:id` 的契约是
 * `OverviewProjection`，因此这里返回不带 config 的形状，不伪造当前配置。
 */
export function buildProjectionAt(store: Store, inventory: Inventory, asOf: Date): OverviewProjection {
  const { nodes, counts } = buildNodesAt(store, inventory, asOf)
  const anomalies = store.openAnomaliesAt(asOf).map((value) => presentAnomaly(value, asOf))
  return {
    generatedAt: formatTimestamp(timeFromDate(asOf)),
    counts,
    nodes,
    running: null,
    queued: [],
    anomalies
  }
}

/** 节点详情，对应 Go `BuildNodeDetail`；节点不在 inventory 时返回 `null`。 */
export function buildNodeDetail(store: Store, inventory: Inventory, nodeId: string): NodeDetail | null {
  const node = (inventory.nodes ?? []).find((candidate) => candidate.id === nodeId)
  if (node === undefined) return null
  const modules = modulesForTarget(inventory, nodeId)
  const latest: Result[] = []
  for (const module of modules) {
    const value = store.latestTarget(module, nodeId)
    if (value === null) continue
    const checks = store.checks(value.result.runId, module, nodeId)
    const run = store.getRun(value.result.runId)
    // 结果行由 run 外键约束保证存在；缺失说明数据库已损坏，显式报错而不是补占位版本。
    if (run === null) throw new Error(`巡检结果引用了不存在的 run ${value.result.runId}`)
    latest.push(presentResult(value.result, value.rawOutput, checks, run.configVersion))
  }
  return { ...node, modules, latest }
}

/**
 * 历史窗口回放 + 全窗口分桶，对应 Go `BuildHistoryWindow`。
 * 分桶独立于回放分页：`totalCount` 来自全窗口聚合，`complete/truncated` 表示是否被 limit 截断。
 */
export function buildHistoryWindow(
  store: Store,
  module: string | null,
  target: string | null,
  since: Date,
  end: Date,
  bucketSeconds: number,
  limit: number
): HistoryResponse {
  const values = store.historyWindow(module, target, since, end, limit)
  const aggregates = store.historyBuckets(module, target, since, end, bucketSeconds)
  const results = values.map((value) => presentResult(value, null, value.checks, value.configVersion))
  const seconds = Math.trunc(bucketSeconds)
  let total = 0
  const buckets: HistoryBucket[] = []
  for (const aggregate of aggregates) {
    total += aggregate.count
    const start = formatTimeString(aggregate.start)
    let bucketEnd = new Date(aggregate.start).getTime() + seconds * 1000
    if (bucketEnd > end.getTime()) bucketEnd = end.getTime()
    const sample = aggregate.sample
    const evidence: HistoryEvidence = {
      runId: sample.runId,
      module: sample.module,
      target: sample.target,
      checkId: aggregate.checkId,
      status: aggregate.checkStatus,
      observedAt: formatTimeString(sample.observedAt),
      configVersion: sample.configVersion
    }
    buckets.push({
      evidenceMode: 'representative',
      start,
      end: formatTimestamp(timeFromDate(new Date(bucketEnd))),
      count: aggregate.count,
      status: sample.status,
      statusCounts: aggregate.statusCounts,
      evidence: [evidence]
    })
  }
  let granularity: string
  if (seconds === 3600) granularity = '1h'
  else if (seconds === 86_400) granularity = '1d'
  else if (seconds === 604_800) granularity = '1w'
  else granularity = goDurationString(seconds)
  return {
    bucketsComplete: true,
    start: formatTimestamp(timeFromDate(since)),
    end: formatTimestamp(timeFromDate(end)),
    granularity,
    bucketSeconds: seconds,
    complete: total === values.length,
    truncated: total > values.length,
    totalCount: total,
    returnedCount: values.length,
    results,
    buckets
  }
}

/**
 * 异常展示，对应 Go `PresentAnomaly`。
 * ack 是否生效按 `now` 判定：到期后不再算已确认，但到期时间与备注仍保留可见。
 */
export function presentAnomaly(value: Anomaly, now: Date): AnomalyDTO {
  const expiresAt = value.ackExpiresAt
  const acknowledged =
    value.acknowledgedAt !== null &&
    (expiresAt === null || compareTime(parseTime(expiresAt), timeFromDate(now)) > 0)
  return {
    id: value.id,
    module: value.module,
    target: value.target,
    checkId: value.checkId,
    openedAt: formatTimeString(value.openedAt),
    closedAt: formatOptional(value.closedAt),
    lastStatus: value.lastStatus,
    lastRunId: value.lastRunId,
    acknowledged,
    ackExpiresAt: formatOptional(expiresAt),
    ackNote: value.ackNote
  }
}

/** 运行展示，对应 Go `PresentRun`。 */
export function presentRun(value: Run): RunDTO {
  return {
    id: value.id,
    source: value.source,
    module: value.module,
    target: value.target,
    status: value.status,
    queuedAt: formatTimeString(value.queuedAt),
    startedAt: formatOptional(value.startedAt),
    finishedAt: formatOptional(value.finishedAt),
    error: value.error,
    valid: value.valid,
    configVersion: value.configVersion
  }
}

/** 单条目标结果展示；`checks` 为空时按 Go `omitempty` 省略。 */
function presentResult(
  value: TargetResult,
  rawOutput: string | null,
  checks: CheckResult[],
  configVersion: string
): Result {
  const presentedChecks: CheckDTO[] = checks.map((check) => ({
    checkId: check.checkId,
    status: check.status,
    label: check.label,
    message: check.message
  }))
  return {
    runId: value.runId,
    module: value.module,
    target: value.target,
    status: value.status,
    error: value.error,
    observedAt: formatTimeString(value.observedAt),
    ...(presentedChecks.length > 0 ? { checks: presentedChecks } : {}),
    rawOutput,
    configVersion
  }
}

/** 供图投影复用：与 Go `BuildGraph` 内部 `BuildOverview` 得到的节点一致。 */
export function buildOverviewNodes(store: Store, inventory: Inventory, now: Date): OverviewNode[] {
  return buildNodesAt(store, inventory, now).nodes
}
