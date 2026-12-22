/**
 * 保护面来源与刷新编排，对应 Go `internal/protection`（source/snapshot/schedule/
 * proxmox-pbs/argocd/reflector/scrutiny）。
 *
 * 语义约定（与 Go 一致，不得简化）：
 * - 配置存在、Argo CD 控制器 Healthy、对象列表非空都不能单独产生 `ok`；来源只能给
 *   状态快照时保留 `warn`，没有对象级证据时保持 `unknown`。
 * - Proxmox 只通过 `ssh <source> pvesh get ...` 读取配置、任务列表与选中任务日志；
 *   Argo CD 只通过 `kubectl get applications.argoproj.io`；Reflector 元数据只通过
 *   短生命周期、私有 Unix Socket 上的 `kubectl proxy` 读取 `PartialObjectMetadataList`，
 *   分页读取 Secrets/ConfigMaps，HTTP 非 200 或非元数据响应直接失败，绝不回退全量读取。
 * - 来源失败必须显式上报：写一条 `unknown` 观测并让 `refresh()` 以聚合错误失败。
 * - 连续相同的状态快照复用执行记录（仅更新 observedAt）；PVE/PBS 有来源任务 ID 的
 *   真实执行保留原身份。A→B→A 是三次状态段。
 * - 恢复验证属于投影层，本模块不写入 `recovery_verifications`；没有真实演练记录时
 *   保持 `unknown / never_verified`。
 *
 * 时间统一格式化为 UTC RFC3339Nano 风格字符串（整秒不带小数）。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { Inventory, StorageDisk, StorageDuration, StorageOverview } from '../../types.js'
import { scheduleTimes } from '../projection/schedule.js'
import { MAX_CAPTURED_OUTPUT, scriptEnv } from '../executor.js'
import type { Store } from '../store.js'
import type {
  ProtectionCondition,
  ProtectionDefinition,
  ProtectionEvidence,
  ProtectionExecution,
  ProtectionItem,
  ProtectionObservation,
  ProtectionObject,
  ProtectionRetention,
  ProtectionStatus
} from '../model.js'

export { scheduleTimes }

// ---------------------------------------------------------------------------
// 常量与错误
// ---------------------------------------------------------------------------

/** 单次来源刷新超时，对应 Go `refreshTimeout`。 */
export const REFRESH_TIMEOUT_MS = 60_000
/** 原始证据上限，对应 Go `rawPVEEvidence`/`rawString` 的 1 MiB。 */
const MAX_RAW_EVIDENCE_BYTES = 1 << 20
/** 单页元数据响应上限，对应 Go `io.LimitReader(response.Body, 8<<20)`。 */
const MAX_METADATA_PAGE_BYTES = 8 << 20
/** 元数据请求的 Accept 头，对应 Go `metadataAccept`。 */
const METADATA_ACCEPT = 'application/json;as=PartialObjectMetadataList;g=meta.k8s.io;v=v1'
/** Reflector 只保留这两个注解，任意 annotation 都不进入持久化证据。 */
const REFLECTOR_ANNOTATION_KEYS = [
  'reflector.v1.k8s.emberstack.com/reflected-version',
  'reflector.v1.k8s.emberstack.com/reflects'
]
/** kubectl proxy 只允许这两个集合与 GET，对应 Go `readReflectorMetadata`。 */
const PROXY_ACCEPT_PATHS = '^/api/v1/(secrets|configmaps)$'
const PROXY_REJECT_METHODS = '^(POST|PUT|PATCH|DELETE|CONNECT|OPTIONS|HEAD|TRACE)$'

/** 并发刷新拒绝，对应 Go `ErrRefreshInProgress`。 */
export class ProtectionRefreshInProgressError extends Error {
  readonly code = 'protection_refresh_in_progress'
  constructor() {
    super('protection refresh already in progress')
    this.name = 'ProtectionRefreshInProgressError'
  }
}

/** 单个或多个来源失败时抛出；每个来源的 unknown 观测已经落库。 */
export class ProtectionRefreshError extends Error {
  constructor(readonly failures: string[]) {
    super(failures.join('; '))
    this.name = 'ProtectionRefreshError'
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function pointerString(value: string): string | null {
  return value === '' ? null : value
}

function formatInstant(value: Date): string {
  const iso = value.toISOString()
  if (iso.endsWith('.000Z')) return `${iso.slice(0, -5)}Z`
  return iso.replace(/0+Z$/, 'Z')
}

function formatOptionalInstant(value: Date | null): string | null {
  return value == null ? null : formatInstant(value)
}

/** Go `time.RFC3339`（整秒）字符串，用作任务分组键。 */
function formatRFC3339Seconds(value: Date): string {
  return `${value.toISOString().slice(0, 19)}Z`
}

function capRaw(encoded: string): string {
  if (Buffer.byteLength(encoded) <= MAX_RAW_EVIDENCE_BYTES) return encoded
  return Buffer.from(encoded).subarray(0, MAX_RAW_EVIDENCE_BYTES).toString('utf8')
}

function rawString(value: unknown): string {
  return capRaw(JSON.stringify(value))
}

/** 原始证据编码失败时返回 null（对应 Go `json.Marshal` 失败后忽略 RawEvidence）。 */
function safeRawString(value: unknown): string | null {
  try {
    return rawString(value)
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// 时间与时区（← schedule.go）
// ---------------------------------------------------------------------------

const INTERVAL_PATTERN = /([0-9]+)\s*(s|m|h)\b/i

const FORMATTER_CACHE = new Map<string, Intl.DateTimeFormat | null>()

function zonedFormatter(timeZone: string): Intl.DateTimeFormat | null {
  const cached = FORMATTER_CACHE.get(timeZone)
  if (cached !== undefined) return cached
  let formatter: Intl.DateTimeFormat | null
  try {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    })
  } catch {
    formatter = null
  }
  FORMATTER_CACHE.set(timeZone, formatter)
  return formatter
}

interface ZoneParts {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
}

function zoneParts(formatter: Intl.DateTimeFormat, instant: Date): ZoneParts {
  const result: ZoneParts = { year: 0, month: 0, day: 0, hour: 0, minute: 0, second: 0 }
  for (const part of formatter.formatToParts(instant)) {
    switch (part.type) {
      case 'year':
        result.year = Number(part.value)
        break
      case 'month':
        result.month = Number(part.value)
        break
      case 'day':
        result.day = Number(part.value)
        break
      case 'hour':
        result.hour = Number(part.value)
        break
      case 'minute':
        result.minute = Number(part.value)
        break
      case 'second':
        result.second = Number(part.value)
        break
      default:
        break
    }
  }
  return result
}

/** 某一 UTC 瞬间在目标时区的偏移（毫秒）。只按秒精度计算，避免毫秒噪声。 */
function zoneOffsetMs(formatter: Intl.DateTimeFormat, instant: Date): number {
  const parts = zoneParts(formatter, instant)
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second)
  const floored = instant.getTime() - (instant.getTime() % 1000)
  return asUtc - floored
}

/** 把目标时区的墙上时间转换成 UTC 瞬间，对应 Go `time.Date(..., location)`。 */
function zonedInstant(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  timeZone: string
): Date | null {
  const formatter = zonedFormatter(timeZone)
  if (formatter == null) return null
  const guess = Date.UTC(year, month - 1, day, hour, minute, second)
  const firstOffset = zoneOffsetMs(formatter, new Date(guess))
  const first = new Date(guess - firstOffset)
  const secondOffset = zoneOffsetMs(formatter, first)
  return secondOffset === firstOffset ? first : new Date(guess - secondOffset)
}

function shiftCalendarDays(parts: ZoneParts, days: number): ZoneParts {
  const shifted = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + days))
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: 0,
    minute: 0,
    second: 0
  }
}

/** 下一次计划时间，对应 Go `nextAt`/`NextAt`。时区无效或无法判断时返回 null。 */
export function nextAt(schedule: string, timezone: string, after: Date): Date | null {
  const formatter = zonedFormatter(timezone)
  if (formatter == null) return null
  const interval = INTERVAL_PATTERN.exec(schedule)
  if (interval != null && scheduleTimes(schedule).length === 0) {
    const amount = Number.parseInt(interval[1], 10)
    const unit = interval[2].toLowerCase()
    const factor = unit === 's' ? 1000 : unit === 'm' ? 60_000 : 3_600_000
    return new Date(after.getTime() + amount * factor)
  }
  const times = scheduleTimes(schedule)
  if (times.length === 0) return null
  const local = zoneParts(formatter, after)
  for (let dayOffset = 0; dayOffset <= 1; dayOffset++) {
    const date = shiftCalendarDays(local, dayOffset)
    for (const clock of times) {
      const candidate = zonedInstant(date.year, date.month, date.day, clock[0], clock[1], 0, timezone)
      if (candidate != null && candidate.getTime() > after.getTime()) return candidate
    }
  }
  return null
}

/** 上一次计划时间，对应 Go `previousAt`。 */
export function previousAt(schedule: string, timezone: string, before: Date): Date | null {
  const formatter = zonedFormatter(timezone)
  if (formatter == null) return null
  const times = scheduleTimes(schedule)
  if (times.length === 0) return null
  const local = zoneParts(formatter, before)
  for (let dayOffset = 0; dayOffset <= 1; dayOffset++) {
    const date = shiftCalendarDays(local, -dayOffset)
    for (let index = times.length - 1; index >= 0; index--) {
      const clock = times[index]
      const candidate = zonedInstant(date.year, date.month, date.day, clock[0], clock[1], 0, timezone)
      if (candidate != null && candidate.getTime() <= before.getTime()) return candidate
    }
  }
  return null
}

/** 真实执行对应的计划时刻，对应 Go `executionSchedule`。 */
export function executionSchedule(schedule: string, timezone: string, startedAt: Date): Date | null {
  return previousAt(schedule, timezone, startedAt)
}

// ---------------------------------------------------------------------------
// JSON 解析辅助（模拟 Go encoding/json 的宽容/严格边界）
// ---------------------------------------------------------------------------

function parseJsonValue(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    // 不把响应片段带进错误消息，避免把上游数据（可能是秘密）写进日志或证据。
    throw new Error('invalid JSON')
  }
}

function asJsonObject(value: unknown, context: string): Record<string, unknown> {
  if (value != null && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  throw new Error(`${context} is not a JSON object`)
}

/** 对应 Go `json.Unmarshal` 到 `string`：缺失/null 视为空串，数字会报错。 */
function stringValue(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value
  throw new Error('expected string field')
}

/** 对应 Go `jsonString`：数字也接受并转成十进制字符串。 */
function jsonStringValue(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number') return String(value)
  throw new Error('expected string or number field')
}

/** 对应 Go `stringList`：单值、数组、逗号分隔都接受。 */
function stringListValue(value: unknown): string[] {
  if (value === undefined || value === null) return []
  const rawValues = Array.isArray(value) ? value : [value]
  const result: string[] = []
  for (const raw of rawValues) {
    let text: string
    if (typeof raw === 'string') text = raw
    else if (typeof raw === 'number') text = String(raw)
    else throw new Error('expected string or number list item')
    for (const part of text.split(',')) {
      const trimmed = part.trim()
      if (trimmed !== '') result.push(trimmed)
    }
  }
  return result
}

/** 对应 Go `jsonInt`：缺失/非法都返回 0。 */
function jsonIntValue(value: unknown): number {
  if (value === undefined || value === null) return 0
  if (typeof value === 'number' && Number.isInteger(value)) return value
  if (typeof value === 'string' && /^-?\d+$/.test(value)) return Number.parseInt(value, 10)
  return 0
}

/** 对应 Go `decodeList`：先按数组解码，再按 `{"data": [...]}` 包络解码。 */
function decodeList(raw: string): unknown[] {
  const value = parseJsonValue(raw)
  if (value === null) return []
  if (Array.isArray(value)) return value
  if (typeof value === 'object') {
    const data = (value as Record<string, unknown>).data
    return Array.isArray(data) ? data : []
  }
  throw new Error('expected a JSON array or {"data": [...]}')
}

/** 对应 Go `unixTime`：秒或毫秒时间戳；<=0 或不可解析返回 null。 */
function unixTime(raw: unknown): Date | null {
  if (raw === undefined || raw === null) return null
  let text: string
  if (typeof raw === 'number') text = String(raw)
  else if (typeof raw === 'string') text = raw
  else return null
  let value = Number.parseFloat(text.trim())
  if (!Number.isFinite(value) || value <= 0) return null
  if (value > 1e12) value /= 1000
  const seconds = Math.trunc(value)
  const nanos = Math.round((value - seconds) * 1e9)
  return new Date(seconds * 1000 + Math.round(nanos / 1e6))
}

/** 对应 Go `durationBetween`。 */
function durationBetween(started: Date | null, finished: Date | null): number | null {
  if (started == null || finished == null || finished.getTime() < started.getTime()) return null
  return Math.trunc((finished.getTime() - started.getTime()) / 1000)
}

function firstRunID(items: ProtectionItem[]): string | null {
  for (const item of items) {
    if (item.runId != null && item.runId !== '') return item.runId
  }
  return null
}

// ---------------------------------------------------------------------------
// 快照去重（← snapshot.go）
// ---------------------------------------------------------------------------

interface SnapshotEvidence {
  artifactAt?: string
  kind: string
  ref: string
  runId: string | null
  summary: string | null
}

function snapshotEvidence(values: ProtectionEvidence[], clearListRunId = false): SnapshotEvidence[] {
  return values.map((item) => ({
    kind: item.kind,
    artifactAt: item.artifactAt,
    ref: item.ref,
    runId:
      clearListRunId && (item.kind === 'kubectl-application-list' || item.kind === 'kubectl-reflector-object-list')
        ? null
        : (item.runId ?? null),
    summary: item.summary ?? null
  }))
}

function snapshotState(value: ProtectionExecution): unknown {
  return {
    jobId: value.jobId,
    scheduledAt: value.scheduledAt ?? null,
    startedAt: value.startedAt ?? null,
    finishedAt: value.finishedAt ?? null,
    status: value.status,
    condition: value.condition,
    durationSeconds: value.durationSeconds ?? null,
    items: [...value.items]
      .sort((left, right) => (left.objectId < right.objectId ? -1 : left.objectId > right.objectId ? 1 : 0))
      .map((item) => ({
        objectId: item.objectId,
        objectType: item.objectType,
        name: item.name,
        status: item.status,
        startedAt: item.startedAt ?? null,
        finishedAt: item.finishedAt ?? null,
        durationSeconds: item.durationSeconds ?? null,
        error: item.error ?? null,
        runId: item.runId ?? null,
        evidence: snapshotEvidence(item.evidence)
      })),
    error: value.error ?? null,
    runId: value.runId ?? null,
    evidence: snapshotEvidence(value.evidence, true)
  }
}

/**
 * 连续相同的观测只更新 last-seen；状态、对象版本、完成时间或来源错误变化才开新记录。
 * Provider 任务 ID（PVE/PBS）保留自己的执行身份。
 */
export function sameSnapshot(left: ProtectionExecution, right: ProtectionExecution): boolean {
  return JSON.stringify(snapshotState(left)) === JSON.stringify(snapshotState(right))
}

// ---------------------------------------------------------------------------
// 刷新编排（← source.go）
// ---------------------------------------------------------------------------

/** 保护来源：参数顺序对应 Go `Collect(ctx, definition, now)`。 */
export interface ProtectionSource {
  collect(definition: ProtectionDefinition, now: Date, signal?: AbortSignal): Promise<ProtectionObservation>
  /** 执行 id 来自来源自身的任务标识，相同快照不复用上一次的 id。 */
  readonly stableExecutionIds?: boolean
}

/** 默认未知观测：来源不可用时仍保留可审计证据，不得静默跳过。 */
function unknownObservation(definition: ProtectionDefinition, now: Date, cause: unknown): ProtectionObservation {
  const errorValue = messageOf(cause)
  const observedAt = formatInstant(now)
  return {
    jobId: definition.jobId,
    configObserved: false,
    schedule: null,
    target: null,
    retention: null,
    error: errorValue,
    observedAt,
    execution: {
      executionId: `${definition.jobId}-${now.getTime()}`,
      jobId: definition.jobId,
      scheduledAt: null,
      startedAt: null,
      finishedAt: null,
      nextAt: null,
      status: 'unknown',
      condition: 'unknown',
      durationSeconds: null,
      items: [],
      error: errorValue,
      runId: null,
      observedAt,
      evidence: [
        {
          kind: 'collector-source-error',
          ref: definition.provider,
          runId: null,
          observedAt,
          summary: errorValue
        }
      ]
    }
  }
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('request aborted')
}

/**
 * 遍历 inventory.protectionJobs，调用 provider 对应来源并落库。
 *
 * 与 Go `Collector.Refresh` 一致：
 * - 并发刷新立即失败（`ProtectionRefreshInProgressError`）。
 * - 每个来源最多 60 秒（`sourceTimeoutMs`，测试可调），超时/异常写 `unknown` 观测后继续下一个。
 * - 单个来源失败不会阻止后续任务；全部处理完后以 `ProtectionRefreshError` 显式上报。
 * - 落库失败立即中止并抛出（不能带着不一致状态继续）。
 * 定时器由 engine 调度（15 分钟），本类只提供 `refresh()`。
 */
export class ProtectionCollector {
  /** 单个来源超时；对应 Go 未导出字段 `sourceTimeout`，测试可覆盖。 */
  sourceTimeoutMs = REFRESH_TIMEOUT_MS
  private refreshing = false

  constructor(
    private readonly store: Store,
    private readonly inventory: Inventory | (() => Inventory),
    private readonly sources: Record<string, ProtectionSource>,
    private readonly clock: () => Date = () => new Date()
  ) {}

  async refresh(signal?: AbortSignal): Promise<void> {
    if (this.refreshing) throw new ProtectionRefreshInProgressError()
    this.refreshing = true
    const failures: string[] = []
    try {
      const inventory = typeof this.inventory === 'function' ? this.inventory() : this.inventory
      for (const definition of inventory.protectionJobs ?? []) {
        if (signal?.aborted) throw abortReason(signal)
        const now = this.clock()
        const source = this.sources[definition.provider]
        let observation: ProtectionObservation
        if (source == null) {
          const error = new Error(`protection provider ${definition.provider} is not configured`)
          observation = unknownObservation(definition, now, error)
          failures.push(`${definition.jobId}: ${error.message}`)
        } else {
          const controller = new AbortController()
          const timer = setTimeout(() => controller.abort(new Error('context deadline exceeded')), this.sourceTimeoutMs)
          const onAbort = (): void => controller.abort(abortReason(signal as AbortSignal))
          signal?.addEventListener('abort', onAbort, { once: true })
          try {
            observation = await source.collect(definition, now, controller.signal)
          } catch (error) {
            observation = unknownObservation(definition, now, error)
            failures.push(`${definition.jobId}: ${messageOf(error)}`)
          } finally {
            clearTimeout(timer)
            signal?.removeEventListener('abort', onAbort)
          }
        }
        // 卸载中断不代表来源异常，不写入本次未完成的观测。
        if (signal?.aborted) throw abortReason(signal)
        if (observation.jobId === '') observation.jobId = definition.jobId
        if (!observation.observedAt) observation.observedAt = formatInstant(now)
        const execution = observation.execution
        if (execution != null) {
          if (execution.jobId === '') execution.jobId = definition.jobId
          if (!execution.observedAt) execution.observedAt = observation.observedAt
          if (source?.stableExecutionIds !== true || observation.error != null) {
            const previous = this.store.latestProtectionExecution(definition.jobId)
            if (previous != null && sameSnapshot(previous, execution)) {
              execution.executionId = previous.executionId
            }
          }
        }
        try {
          this.store.persistProtectionObservation(observation)
        } catch (error) {
          throw new Error(`persist protection ${definition.jobId}: ${messageOf(error)}`)
        }
      }
      if (failures.length > 0) throw new ProtectionRefreshError(failures)
    } finally {
      this.refreshing = false
    }
  }
}

// ---------------------------------------------------------------------------
// 通用执行证据（← kubernetes.go 中的共享辅助）
// ---------------------------------------------------------------------------

function attachAggregateError(execution: ProtectionExecution): void {
  if (
    (execution.status !== 'fail' && execution.status !== 'unknown') ||
    execution.error != null
  ) {
    return
  }
  for (const item of execution.items) {
    if (item.error != null) {
      execution.error = item.error
      return
    }
  }
}

function newObservationExecution(
  definition: ProtectionDefinition,
  now: Date,
  next: Date | null
): ProtectionExecution {
  return {
    executionId: `${definition.jobId}-${now.getTime()}`,
    jobId: definition.jobId,
    scheduledAt: null,
    startedAt: null,
    finishedAt: null,
    nextAt: formatOptionalInstant(next),
    status: 'unknown',
    condition: 'observed',
    durationSeconds: null,
    items: [],
    error: null,
    runId: null,
    observedAt: formatInstant(now),
    evidence: []
  }
}

function observationFor(
  definition: ProtectionDefinition,
  execution: ProtectionExecution,
  now: Date
): ProtectionObservation {
  return {
    jobId: definition.jobId,
    configObserved: true,
    schedule: definition.schedule,
    target: definition.target,
    retention: definition.retention ?? null,
    execution,
    error: null,
    observedAt: formatInstant(now)
  }
}

function observedItem(
  objectId: string,
  objectType: string,
  name: string,
  status: ProtectionStatus,
  now: Date,
  runId: string,
  ref: string,
  summary: string
): ProtectionItem {
  const observedAt = formatInstant(now)
  const errorValue = status === 'fail' || status === 'unknown' ? pointerString(summary) : null
  const run = pointerString(runId)
  return {
    objectId,
    objectType,
    name,
    status,
    startedAt: null,
    finishedAt: null,
    durationSeconds: null,
    error: errorValue,
    runId: run,
    observedAt,
    evidence: [
      {
        // 注意：Go 的 Scrutiny 来源也复用该函数，因此磁盘对象证据 kind 同样是
        // "kubernetes-object"；这里保持与 Go 落库/投影同形，不擅自改名。
        kind: 'kubernetes-object',
        ref,
        runId: run,
        observedAt,
        summary: pointerString(summary)
      }
    ]
  }
}

function aggregateObservedStatus(items: ProtectionItem[]): [ProtectionStatus, ProtectionCondition] {
  for (const item of items) {
    if (item.status === 'fail') return ['fail', 'failed']
  }
  for (const item of items) {
    if (item.status !== 'ok') return ['warn', 'partial']
  }
  return ['ok', 'observed']
}

// ---------------------------------------------------------------------------
// Proxmox / PBS（← pve.go）
// ---------------------------------------------------------------------------

/** 只读命令执行器；参数顺序对应 Go `CommandRunner(ctx, name, args...)`。 */
export type CommandRunner = (name: 'ssh' | 'kubectl', args: string[], signal?: AbortSignal) => Promise<string>

/** 固定的保护来源命令由宿主托管。截断的 JSON 不能作为完整证据，stderr 不进入存储。 */
export function createCommandRunner(ctx: Context): CommandRunner {
  return async (name, args, signal) => {
    const child = ctx.subprocess.spawn({
      argv: [name, ...args],
      cwd: process.cwd(),
      env: scriptEnv(name),
      stdio: { stdin: 'ignore', stdout: { maxBytes: MAX_CAPTURED_OUTPUT }, stderr: { maxBytes: 4096 } },
      graceMs: 2000,
      signal
    })
    const outcome = await child.done
    signal?.throwIfAborted()
    if (outcome.exitCode !== 0) throw new Error(`${name} 退出：${outcome.signal ?? outcome.exitCode}`)
    const output = child.collected.stdout!.readFrom(0)
    if (output.lossy) throw new Error(`${name} 输出超过 16 MiB`)
    return output.text
  }
}

/** 与 Go `sshArgs` 一致：只读、非交互、强制主机密钥校验、禁用连接复用。 */
export function sshArgs(source: string, remote: string[]): string[] {
  return [
    '-o',
    'ConnectTimeout=8',
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=yes',
    '-o',
    'ControlPath=none',
    source,
    ...remote
  ]
}

const PVE_LOG_BACKUP_START = /backup started at (.+)$/i
const PVE_LOG_BACKUP_FINISH = /backup finished at (.+)$/i
const PVE_LOG_FAILED_AT = /failed at (.+)$/i
const PVE_LOG_OBJECT = /starting backup of (?:vm|ct) ([0-9]+)/i
const PVE_LOG_ERROR = /backup of (?:vm|ct) ([0-9]+) failed(?:\s*-\s*(.*))?$/i

interface PveBackupConfig {
  id: string
  storage: string
  schedule: string
  vmid: string[]
  enabled: unknown
  prune: unknown
}

interface PveTask {
  upid: string
  node: string
  type: string
  id: string
  status: string
  exitStatus: string
  startTime: unknown
  endTime: unknown
  error: string
}

interface PveLogLine {
  number: number
  text: string
}

function parsePveBackupConfigs(raw: string): PveBackupConfig[] {
  return decodeList(raw).map((item) => {
    const record = asJsonObject(item, 'PVE backup config')
    return {
      id: stringValue(record.id),
      storage: stringValue(record.storage),
      schedule: stringValue(record.schedule),
      vmid: stringListValue(record.vmid),
      enabled: record.enabled,
      prune: record['prune-backups']
    }
  })
}

function parsePveTasks(raw: string): PveTask[] {
  return decodeList(raw).map((item) => {
    const record = asJsonObject(item, 'PVE task')
    return {
      upid: stringValue(record.upid),
      node: stringValue(record.node),
      type: stringValue(record.type),
      id: jsonStringValue(record.id),
      status: stringValue(record.status),
      exitStatus: stringValue(record.exitstatus),
      startTime: record.starttime,
      endTime: record.endtime,
      error: ''
    }
  })
}

function parsePveLogLines(raw: string): PveLogLine[] {
  return decodeList(raw).map((item) => {
    const record = asJsonObject(item, 'PVE task log')
    return { number: jsonIntValue(record.n), text: stringValue(record.t) }
  })
}

/** 对应 Go `pveBackupConfig.Retention`；prune 缺失/null 或不是对象时返回 null。 */
function pveRetention(prune: unknown): ProtectionRetention | null {
  if (prune === undefined || prune === null) return null
  if (typeof prune !== 'object' || Array.isArray(prune)) return null
  const values = prune as Record<string, unknown>
  return {
    keepLast: jsonIntValue(values['keep-last']),
    daily: jsonIntValue(values['keep-daily']),
    weekly: jsonIntValue(values['keep-weekly']),
    monthly: jsonIntValue(values['keep-monthly']),
    yearly: jsonIntValue(values['keep-yearly'])
  }
}

/** 对应 Go `backupConfigEnabled`。 */
function backupConfigEnabled(value: unknown): boolean {
  if (value === undefined || value === null) return true
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0
  if (typeof value === 'object') return true
  const text = String(value).trim().replace(/^"|"$/g, '').trim()
  return text.toLowerCase() !== 'false'
}

/** 对应 Go `selectBackupConfig`：按 jobId/storage/schedule 唯一匹配，禁用配置跳过。 */
function selectBackupConfig(
  configs: PveBackupConfig[],
  definition: ProtectionDefinition
): PveBackupConfig | null {
  const matches = configs.filter((config) => {
    if (
      !(
        config.id === definition.jobId ||
        config.storage === definition.target ||
        (config.schedule !== '' && config.schedule === definition.schedule)
      )
    ) {
      return false
    }
    return backupConfigEnabled(config.enabled)
  })
  if (matches.length === 1) return matches[0]
  if (matches.length === 0 && configs.length === 1 && backupConfigEnabled(configs[0].enabled)) {
    return configs[0]
  }
  return null
}

/** 对应 Go `normalizeObjectID`。 */
function normalizeObjectID(value: string): string {
  let result = value.trim().toLowerCase()
  for (const prefix of ['vm/', 'ct/', 'vmid/']) {
    if (result.startsWith(prefix)) result = result.slice(prefix.length)
  }
  if (result.startsWith('vm ')) result = result.slice(3)
  result = result.trim()
  if (result.startsWith('ct ')) result = result.slice(3)
  return result.trim()
}

/** 对应 Go `pveTimeRaw`：按任务时区解析 `YYYY-MM-DD HH:MM:SS`，返回 Unix 秒。 */
function pveTimeRaw(value: string, timezone: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(value.trim())
  if (match == null) return null
  const parsed = zonedInstant(
    Number(match[1]),
    Number(match[2]),
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6]),
    timezone
  )
  if (parsed == null) return null
  return Math.trunc(parsed.getTime() / 1000)
}

/** 对应 Go `parsePVELog`：把父任务日志解析成对象级结果。 */
function parsePveLog(lines: PveLogLine[], timezone: string, runId: string): PveTask[] {
  const result: PveTask[] = []
  let current: PveTask | null = null
  const appendCurrent = (): void => {
    if (current != null) result.push(current)
    current = null
  }
  for (const line of lines) {
    const text = line.text.trim()
    const objectMatch = PVE_LOG_OBJECT.exec(text)
    if (objectMatch != null) {
      appendCurrent()
      current = {
        upid: runId,
        node: '',
        type: 'vzdump',
        id: objectMatch[1],
        status: 'running',
        exitStatus: '',
        startTime: null,
        endTime: null,
        error: ''
      }
      continue
    }
    if (current == null) continue
    const startMatch = PVE_LOG_BACKUP_START.exec(text)
    if (startMatch != null) {
      current.startTime = pveTimeRaw(startMatch[1], timezone)
      continue
    }
    const finishMatch = PVE_LOG_BACKUP_FINISH.exec(text)
    if (finishMatch != null) {
      current.endTime = pveTimeRaw(finishMatch[1], timezone)
      current.status = 'stopped'
      current.exitStatus = 'OK'
      continue
    }
    const failedMatch = PVE_LOG_FAILED_AT.exec(text)
    if (failedMatch != null) {
      current.endTime = pveTimeRaw(failedMatch[1], timezone)
      current.status = 'failed'
      current.exitStatus = 'ERROR'
      continue
    }
    const errorMatch = PVE_LOG_ERROR.exec(text)
    if (errorMatch != null && errorMatch[1] === current.id) {
      current.status = 'failed'
      current.exitStatus = 'ERROR'
      if (current.error === '') current.error = (errorMatch[2] ?? '').trim()
      continue
    }
    const lowerText = text.toLowerCase()
    if (lowerText.includes('connection failed') && current.error === '') current.error = text
    const errorIndex = lowerText.indexOf('error:')
    if (errorIndex >= 0 && current.error === '') {
      current.error = text.slice(errorIndex + 'error:'.length).trim()
    }
  }
  appendCurrent()
  return result
}

function pveItem(object: ProtectionObject, task: PveTask, now: Date): ProtectionItem {
  const started = unixTime(task.startTime)
  const finished = unixTime(task.endTime)
  const condition = task.exitStatus.trim().toLowerCase()
  let status: ProtectionStatus = 'fail'
  if (condition === 'ok' || (condition === '' && task.status.trim().toLowerCase() === 'ok')) {
    status = 'ok'
  } else if (task.exitStatus === '' && task.status === '') {
    status = 'unknown'
  }
  let errorValue: string | null = null
  if (status !== 'ok') {
    let message = task.error.trim()
    if (message === '') {
      message = `PVE task status: ${[task.status, task.exitStatus].join(' / ').trim()}`
      if (message.trim() === 'PVE task status:') message = 'PVE task did not report success'
    }
    errorValue = message
  }
  const observedAt = formatInstant(now)
  const run = pointerString(task.upid)
  return {
    objectId: object.id,
    objectType: object.kind,
    name: object.name,
    status,
    startedAt: formatOptionalInstant(started),
    finishedAt: formatOptionalInstant(finished),
    durationSeconds: durationBetween(started, finished),
    error: errorValue,
    runId: run,
    observedAt,
    evidence: [{ kind: 'pve-task', ref: task.upid, runId: run, observedAt }]
  }
}

function pveStatus(execution: ProtectionExecution): [ProtectionStatus, ProtectionCondition] {
  if (execution.items.length === 0) return ['unknown', 'unknown']
  let hasFail = false
  let hasIncomplete = false
  let hasNonFail = false
  for (const item of execution.items) {
    if (item.status === 'fail') hasFail = true
    else hasNonFail = true
    if (item.status !== 'ok') hasIncomplete = true
  }
  if (hasFail) return ['fail', hasNonFail ? 'partial' : 'failed']
  if (hasIncomplete) return ['warn', 'partial']
  if (execution.scheduledAt != null && execution.startedAt != null) {
    const scheduled = Date.parse(execution.scheduledAt)
    const started = Date.parse(execution.startedAt)
    if (started > scheduled + 5 * 60 * 1000) return ['warn', 'late']
  }
  return ['ok', 'on_time']
}

function rawPveEvidence(configRaw: string, taskRaw: string, logRaw: string | null): string | null {
  try {
    const value: Record<string, unknown> = {
      config: parseJsonValue(configRaw),
      tasks: parseJsonValue(taskRaw)
    }
    if (logRaw != null && logRaw !== '') value.log = parseJsonValue(logRaw)
    return rawString(value)
  } catch {
    // 对应 Go：json.Marshal 失败时 RawEvidence 保持 nil，不掩盖来源错误。
    return null
  }
}

interface PveTaskGroup {
  scheduled: Date | null
  latestStarted: Date | null
  tasks: PveTask[]
}

/**
 * 把 PVE 配置 + 任务列表 + 父任务日志投影成对象级执行结果。
 * 与 Go `buildPVEExecution` 逐段对应；任何来源字段缺失都保留为未知，不伪造成功。
 */
async function buildPveExecution(
  definition: ProtectionDefinition,
  config: PveBackupConfig,
  tasks: PveTask[],
  configRaw: string,
  taskRaw: string,
  now: Date,
  readTaskLog: (task: PveTask, signal?: AbortSignal) => Promise<string>,
  signal?: AbortSignal
): Promise<ProtectionExecution> {
  const schedule = definition.schedule !== '' ? definition.schedule : config.schedule
  const execution = newObservationExecution(definition, now, nextAt(schedule, definition.timezone, now))
  // Go `buildPVEExecution` 的初始条件是 unknown；只有对象级结果齐全后才推进。
  execution.condition = 'unknown'
  execution.evidence = [
    {
      kind: 'pve-cluster-backup-config',
      ref: `ssh://${definition.source}/pvesh/cluster/backup`,
      runId: null,
      observedAt: formatInstant(now),
      summary: 'PVE cluster backup configuration'
    }
  ]
  if (tasks.length === 0) {
    const message = 'no matching vzdump task result'
    execution.error = message
    execution.evidence.push({
      kind: 'pve-task-list',
      ref: `ssh://${definition.source}/pvesh/cluster/tasks`,
      runId: null,
      observedAt: formatInstant(now),
      summary: message
    })
    execution.rawEvidence = rawPveEvidence(configRaw, taskRaw, null)
    return execution
  }

  const expected = new Map<string, ProtectionObject>()
  for (const object of definition.included) expected.set(normalizeObjectID(object.id), object)
  const groups = new Map<string, PveTaskGroup>()
  for (const task of tasks) {
    if (task.type !== '' && !task.type.toLowerCase().includes('vzdump')) continue
    const objectID = normalizeObjectID(task.id)
    if (objectID !== '' && !expected.has(objectID)) continue
    if (task.upid === '') continue
    const started = unixTime(task.startTime)
    if (started == null) continue
    const scheduled = executionSchedule(schedule, definition.timezone, started)
    const key = scheduled != null ? formatRFC3339Seconds(scheduled) : started.toISOString().slice(0, 10)
    let group = groups.get(key)
    if (group == null) {
      group = { scheduled, latestStarted: started, tasks: [] }
      groups.set(key, group)
    }
    if (group.latestStarted == null || started.getTime() > group.latestStarted.getTime()) {
      group.latestStarted = started
    }
    group.tasks.push(task)
  }
  if (groups.size === 0) {
    execution.error = 'matching tasks had no usable start time'
    execution.rawEvidence = rawPveEvidence(configRaw, taskRaw, null)
    return execution
  }
  let selected: PveTaskGroup | null = null
  for (const group of groups.values()) {
    if (
      selected == null ||
      (group.latestStarted != null &&
        (selected.latestStarted == null || group.latestStarted.getTime() > selected.latestStarted.getTime()))
    ) {
      selected = group
    }
  }
  const group = selected as PveTaskGroup
  let parentTask: PveTask | null = null
  for (const task of group.tasks) {
    if (task.id === '' && task.upid !== '') {
      parentTask = task
      break
    }
  }
  if (parentTask != null) {
    execution.executionId = `${definition.jobId}:${parentTask.upid}`
  } else if (group.tasks[0]?.upid !== '') {
    execution.executionId = `${definition.jobId}:${group.tasks[0].upid}`
  }
  let parentStatus = ''
  let taskLogRaw: string | null = null
  if (parentTask != null) {
    parentStatus = parentTask.status
    const observedAt = formatInstant(now)
    const parentRun = pointerString(parentTask.upid)
    try {
      taskLogRaw = await readTaskLog(parentTask, signal)
    } catch (error) {
      const message = `read PVE task log: ${messageOf(error)}`
      execution.error = message
      execution.evidence.push({
        kind: 'pve-task-log',
        ref: parentTask.upid,
        runId: parentRun,
        observedAt,
        summary: message
      })
      execution.rawEvidence = rawPveEvidence(configRaw, taskRaw, taskLogRaw)
      return execution
    }
    let logLines: PveLogLine[]
    try {
      logLines = parsePveLogLines(taskLogRaw)
    } catch (error) {
      const message = `decode PVE task log: ${messageOf(error)}`
      execution.error = message
      execution.evidence.push({
        kind: 'pve-task-log',
        ref: parentTask.upid,
        runId: parentRun,
        observedAt,
        summary: message
      })
      execution.rawEvidence = rawPveEvidence(configRaw, taskRaw, taskLogRaw)
      return execution
    }
    group.tasks = parsePveLog(logLines, definition.timezone, parentTask.upid)
  }
  if (group.scheduled != null) execution.scheduledAt = formatInstant(group.scheduled)
  let startedAt: Date | null = null
  let finishedAt: Date | null = null
  for (const task of group.tasks) {
    // 父任务日志可能包含其他 VM/CT。清单外的结果只留在原始证据中。
    const object = expected.get(normalizeObjectID(task.id))
    if (object == null) continue
    const item = pveItem(object, task, now)
    execution.items.push(item)
    const itemStarted = item.startedAt == null ? null : new Date(item.startedAt)
    const itemFinished = item.finishedAt == null ? null : new Date(item.finishedAt)
    if (startedAt == null || (itemStarted != null && itemStarted.getTime() < startedAt.getTime())) {
      startedAt = itemStarted
    }
    if (itemFinished != null && (finishedAt == null || itemFinished.getTime() > finishedAt.getTime())) {
      finishedAt = itemFinished
    }
  }
  if (parentTask != null) {
    const skipped = group.tasks.length - execution.items.length
    if (execution.items.length === 0) {
      execution.error = skipped === 0
        ? 'PVE task log contained no object-level backup results'
        : 'PVE task log contained no matching object-level backup results'
    }
    execution.evidence.push({
      kind: 'pve-task-log',
      ref: `ssh://${definition.source}/nodes/${parentTask.node}/tasks/${parentTask.upid}/log`,
      runId: pointerString(parentTask.upid),
      observedAt: formatInstant(now),
      summary: execution.error ?? (skipped > 0
        ? `PVE task log skipped ${skipped} object results outside inventory`
        : 'PVE task log parsed into object results')
    })
    if (execution.items.length === 0) {
      execution.rawEvidence = rawPveEvidence(configRaw, taskRaw, taskLogRaw)
      return execution
    }
  }
  const seen = new Set<string>()
  for (const item of execution.items) seen.add(normalizeObjectID(item.objectId))
  for (const [key, object] of expected) {
    if (seen.has(key)) continue
    const message = 'no task result for object in latest execution'
    execution.items.push({
      objectId: object.id,
      objectType: object.kind,
      name: object.name,
      status: 'unknown',
      startedAt: null,
      finishedAt: null,
      durationSeconds: null,
      error: message,
      runId: null,
      observedAt: formatInstant(now),
      evidence: [
        {
          kind: 'pve-task-list',
          ref: `ssh://${definition.source}/pvesh/cluster/tasks`,
          runId: null,
          observedAt: formatInstant(now),
          summary: message
        }
      ]
    })
  }
  if (parentTask != null) {
    const parentStarted = unixTime(parentTask.startTime)
    const parentFinished = unixTime(parentTask.endTime)
    if (parentStarted != null) startedAt = parentStarted
    if (parentFinished != null) finishedAt = parentFinished
  }
  execution.startedAt = formatOptionalInstant(startedAt)
  execution.finishedAt = formatOptionalInstant(finishedAt)
  execution.nextAt = formatOptionalInstant(nextAt(schedule, definition.timezone, now))
  execution.durationSeconds = durationBetween(startedAt, finishedAt)
  execution.runId = firstRunID(execution.items)
  execution.rawEvidence = rawPveEvidence(configRaw, taskRaw, taskLogRaw)
  const [status, condition] = pveStatus(execution)
  execution.status = status
  execution.condition = condition
  if (parentStatus !== '' && parentStatus.toLowerCase() !== 'ok' && execution.error == null) {
    execution.error = `PVE backup job status: ${parentStatus}`
  }
  return execution
}

/**
 * Proxmox/PBS 来源：通过 SSH 执行 `pvesh`（只读 GET），不直连 PVE/PBS HTTP API。
 * 传输层可注入，测试用假 CommandRunner 复现 Go `pve_test.go` 的夹具。
 */
export class ProxmoxSource implements ProtectionSource {
  readonly stableExecutionIds = true

  constructor(private readonly run: CommandRunner) {}

  async collect(
    definition: ProtectionDefinition,
    now: Date,
    signal?: AbortSignal
  ): Promise<ProtectionObservation> {
    let configRaw: string
    try {
      configRaw = await this.run(
        'ssh',
        sshArgs(definition.source, ['pvesh', 'get', '/cluster/backup', '--output-format', 'json']),
        signal
      )
    } catch (error) {
      throw new Error(`read PVE backup config: ${messageOf(error)}`)
    }
    let configs: PveBackupConfig[]
    try {
      configs = parsePveBackupConfigs(configRaw)
    } catch (error) {
      throw new Error(`decode PVE backup config: ${messageOf(error)}`)
    }
    const config = selectBackupConfig(configs, definition)
    if (config == null) throw new Error(`PVE backup job ${definition.jobId} was not found`)

    let taskRaw: string
    try {
      taskRaw = await this.run(
        'ssh',
        sshArgs(definition.source, ['pvesh', 'get', '/cluster/tasks', '--output-format', 'json']),
        signal
      )
    } catch (error) {
      throw new Error(`read PVE backup tasks: ${messageOf(error)}`)
    }
    let tasks: PveTask[]
    try {
      tasks = parsePveTasks(taskRaw)
    } catch (error) {
      throw new Error(`decode PVE backup tasks: ${messageOf(error)}`)
    }

    const readTaskLog = async (task: PveTask, readSignal?: AbortSignal): Promise<string> => {
      if (task.node === '' || task.upid === '') {
        throw new Error('PVE vzdump task has no node or UPID')
      }
      const taskPath = `/nodes/${task.node}/tasks/${task.upid}/log`
      return this.run(
        'ssh',
        sshArgs(definition.source, [
          'pvesh',
          'get',
          taskPath,
          '--limit',
          '500',
          '--output-format',
          'json'
        ]),
        readSignal
      )
    }
    return {
      jobId: definition.jobId,
      configObserved: true,
      schedule: pointerString(config.schedule),
      target: pointerString(config.storage),
      retention: pveRetention(config.prune),
      execution: await buildPveExecution(
        definition,
        config,
        tasks,
        configRaw,
        taskRaw,
        now,
        readTaskLog,
        signal
      ),
      error: null,
      observedAt: formatInstant(now)
    }
  }
}

// ---------------------------------------------------------------------------
// Kubernetes：Argo CD + Reflector（← kubernetes.go / kubernetes_metadata.go）
// ---------------------------------------------------------------------------

interface KubeObject {
  metadata: {
    name: string
    namespace: string
    resourceVersion: string
    annotations: Record<string, string>
  }
  status: {
    sync: { status: string }
    health: { status: string }
  }
}

interface KubeList {
  kind: string
  metadata: { resourceVersion: string; continue?: string }
  items: KubeObject[]
}

function parseKubeObject(value: unknown, context: string): KubeObject {
  const record = asJsonObject(value, context)
  const metadata =
    record.metadata == null ? {} : asJsonObject(record.metadata, `${context} metadata`)
  const status = record.status == null ? {} : asJsonObject(record.status, `${context} status`)
  const sync = status.sync == null ? {} : asJsonObject(status.sync, `${context} status.sync`)
  const health = status.health == null ? {} : asJsonObject(status.health, `${context} status.health`)
  const annotations: Record<string, string> = {}
  if (metadata.annotations != null) {
    const rawAnnotations = asJsonObject(metadata.annotations, `${context} annotations`)
    for (const [key, annotation] of Object.entries(rawAnnotations)) {
      annotations[key] = stringValue(annotation)
    }
  }
  return {
    metadata: {
      name: stringValue(metadata.name),
      namespace: stringValue(metadata.namespace),
      resourceVersion: stringValue(metadata.resourceVersion),
      annotations
    },
    status: {
      sync: { status: stringValue(sync.status) },
      health: { status: stringValue(health.status) }
    }
  }
}

function parseKubeList(raw: string, context: string): KubeList {
  const record = asJsonObject(parseJsonValue(raw), context)
  const metadata = record.metadata == null ? {} : asJsonObject(record.metadata, `${context} metadata`)
  const itemsValue = record.items
  if (itemsValue != null && !Array.isArray(itemsValue)) {
    throw new Error(`${context} items is not an array`)
  }
  const continuation = stringValue(metadata.continue)
  const result: KubeList = {
    kind: stringValue(record.kind),
    metadata: continuation === '' ? { resourceVersion: stringValue(metadata.resourceVersion) } : { resourceVersion: stringValue(metadata.resourceVersion), continue: continuation },
    items: (Array.isArray(itemsValue) ? itemsValue : []).map((item) => parseKubeObject(item, `${context} item`))
  }
  return result
}

function rawKubeEvidence(list: KubeList): string {
  return rawString(list)
}

/** Reflector 元数据读取器；测试可注入假实现，生产默认走私有 Unix Socket 代理。 */
export type ReflectorMetadataReader = (kubeContext: string, signal?: AbortSignal) => Promise<KubeList>

export interface KubectlProxyOptions {
  /** kubectl 可执行文件，默认 `kubectl`。 */
  command?: string
  /** 等待 socket 就绪的上限，对应 Go 的 5 秒启动超时。 */
  startupTimeoutMs?: number
}

/** 只读 Unix Socket HTTP 客户端；不跟随重定向，避免元数据请求被改写。 */
export interface UnixHttpResponse {
  statusCode: number
  body: string
}

export interface UnixHttpClient {
  get(pathValue: string, headers: Record<string, string>, signal?: AbortSignal): Promise<UnixHttpResponse>
}

/** 基于 `node:http` 的 Unix Socket GET 客户端（fetch 不支持 Unix Socket）。 */
export function createUnixHttpClient(socketPath: string): UnixHttpClient {
  return {
    get(pathValue, headers, signal) {
      return new Promise<UnixHttpResponse>((resolve, reject) => {
        const request = http.request(
          { socketPath, path: pathValue, method: 'GET', headers },
          (response) => {
            const chunks: Buffer[] = []
            let total = 0
            response.on('data', (chunk: Buffer) => {
              total += chunk.length
              if (total > MAX_METADATA_PAGE_BYTES) {
                response.destroy(new Error('metadata response exceeded size limit'))
                return
              }
              chunks.push(chunk)
            })
            response.on('end', () => {
              resolve({
                statusCode: response.statusCode ?? 0,
                body: Buffer.concat(chunks).toString('utf8')
              })
            })
            response.on('error', reject)
          }
        )
        request.on('error', reject)
        if (signal != null) {
          if (signal.aborted) {
            request.destroy(abortReason(signal))
          } else {
            const onAbort = (): void => {
              request.destroy(abortReason(signal))
            }
            signal.addEventListener('abort', onAbort, { once: true })
            request.on('close', () => signal.removeEventListener('abort', onAbort))
          }
        }
        request.end()
      })
    }
  }
}

/**
 * 读取 Reflector 元数据：Accept 协商 `PartialObjectMetadataList`，分页读取 Secrets/
 * ConfigMaps，只保留两个 Reflector 注解。非 200 或非元数据响应直接失败，不重试、
 * 不回退全量对象，错误里不包含响应体。
 */
export async function fetchReflectorMetadata(
  client: UnixHttpClient,
  signal?: AbortSignal
): Promise<KubeList> {
  const result: KubeList = {
    kind: 'PartialObjectMetadataList',
    metadata: { resourceVersion: '' },
    items: []
  }
  for (const resource of ['secrets', 'configmaps']) {
    let continuation = ''
    for (;;) {
      const query = new URLSearchParams({ limit: '100' })
      if (continuation !== '') query.set('continue', continuation)
      const response = await client.get(
        `/api/v1/${resource}?${query.toString()}`,
        { accept: METADATA_ACCEPT },
        signal
      )
      if (response.statusCode !== 200) {
        throw new Error(`read ${resource} metadata: HTTP ${response.statusCode} (full-object fallback disabled)`)
      }
      let page: KubeList
      try {
        page = parseKubeList(response.body, `${resource} metadata`)
      } catch {
        throw new Error(`invalid ${resource} metadata-only response`)
      }
      if (page.kind !== 'PartialObjectMetadataList') {
        throw new Error(`invalid ${resource} metadata-only response`)
      }
      for (const object of page.items) {
        const annotations: Record<string, string> = {}
        for (const key of REFLECTOR_ANNOTATION_KEYS) {
          const value = object.metadata.annotations[key]
          if (value !== undefined) annotations[key] = value
        }
        // last-applied-configuration 等任意注解可能包含秘密，只保留 Reflector 字段。
        object.metadata.annotations = annotations
        if (Object.keys(annotations).length !== 0) result.items.push(object)
      }
      if (page.metadata.continue == null || page.metadata.continue === '') break
      if (page.metadata.continue === continuation) {
        throw new Error('metadata pagination did not advance')
      }
      continuation = page.metadata.continue
    }
  }
  return result
}

/**
 * 启动短生命周期 `kubectl proxy`（私有 Unix Socket、只允许 GET 两个元数据集合），
 * 读取 Reflector 元数据后终止代理并删除临时目录。
 */
export async function readReflectorMetadata(
  ctx: Context,
  kubeContext: string,
  options: KubectlProxyOptions = {},
  signal?: AbortSignal
): Promise<KubeList> {
  const command = options.command ?? 'kubectl'
  const startupTimeoutMs = options.startupTimeoutMs ?? 5000
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-kube-'))
  const socketPath = path.join(directory, 'proxy.sock')
  let child: SubprocessHandle | undefined
  try {
    child = ctx.subprocess.spawn({
      argv: [
        command,
        '--context',
        kubeContext,
        'proxy',
        '--unix-socket',
        socketPath,
        `--accept-paths=${PROXY_ACCEPT_PATHS}`,
        `--reject-methods=${PROXY_REJECT_METHODS}`
      ],
      cwd: directory,
      env: scriptEnv('kubectl'),
      stdio: { stdin: 'ignore', stdout: { maxBytes: 4096 }, stderr: { maxBytes: 4096 } },
      graceMs: 2000,
      signal
    })
    let failure: Error | undefined
    const closed = child.done.then(
      () => { failure = new Error('metadata proxy exited before becoming ready') },
      (error: unknown) => { failure = new Error(`start metadata proxy: ${messageOf(error)}`) }
    )
    const deadline = Date.now() + startupTimeoutMs
    for (;;) {
      if (failure) throw failure
      if (fs.existsSync(socketPath)) break
      if (signal?.aborted) throw abortReason(signal)
      if (Date.now() >= deadline) throw new Error('metadata proxy startup timed out')
      await Promise.race([closed, ctx.timeout(20)])
    }
    const client = createUnixHttpClient(socketPath)
    return await fetchReflectorMetadata(client, signal)
  } finally {
    if (child) {
      child.terminate()
      await child.waitForExit()
    }
    fs.rmSync(directory, { recursive: true, force: true })
  }
}

/**
 * Kubernetes 保护来源：Argo CD 用 `kubectl get applications.argoproj.io`，
 * Reflector 用 metadata-only 代理。两者都只读，且不把 Secret/ConfigMap 数据写入证据。
 */
export class KubernetesSource implements ProtectionSource {
  constructor(
    private readonly run: CommandRunner,
    private readonly metadata: ReflectorMetadataReader
  ) {}

  async collect(
    definition: ProtectionDefinition,
    now: Date,
    signal?: AbortSignal
  ): Promise<ProtectionObservation> {
    switch (definition.provider) {
      case 'argocd':
        return this.collectArgo(definition, now, signal)
      case 'reflector':
        return this.collectReflector(definition, now, signal)
      default:
        throw new Error(`unsupported Kubernetes provider ${definition.provider}`)
    }
  }

  private async collectArgo(
    definition: ProtectionDefinition,
    now: Date,
    signal?: AbortSignal
  ): Promise<ProtectionObservation> {
    let raw: string
    try {
      raw = await this.run(
        'kubectl',
        ['--context', definition.source, '-n', 'argocd', 'get', 'applications.argoproj.io', '-o', 'json'],
        signal
      )
    } catch (error) {
      throw new Error(`read Argo CD applications: ${messageOf(error)}`)
    }
    let list: KubeList
    try {
      list = parseKubeList(raw, 'Argo CD applications')
    } catch (error) {
      throw new Error(`decode Argo CD applications: ${messageOf(error)}`)
    }
    const execution = newObservationExecution(
      definition,
      now,
      nextAt(definition.schedule, definition.timezone, now)
    )
    const observedAt = formatInstant(now)
    const listRun = pointerString(list.metadata.resourceVersion)
    execution.evidence = [
      {
        kind: 'kubectl-application-list',
        ref: `kubectl://${definition.source}/argocd/applications`,
        runId: listRun,
        observedAt,
        summary: 'Argo CD Application status'
      }
    ]
    execution.rawEvidence = rawKubeEvidence(list)
    if (list.items.length === 0) {
      const message = 'Argo CD returned no Application objects'
      execution.error = message
      execution.status = 'unknown'
      execution.condition = 'unknown'
      return observationFor(definition, execution, now)
    }
    for (const object of list.items) {
      // Argo 只暴露当前 sync/health 状态，没有最近一次 reconciliation 完成时间。
      // 因此即使 Synced/Healthy 也保持 warn，不能当作有 RPO 证据的备份成功。
      let status: ProtectionStatus = 'warn'
      if (object.status.health.status === 'Degraded' || object.status.health.status === 'Missing') {
        status = 'fail'
      }
      const objectID =
        object.metadata.namespace === ''
          ? object.metadata.name
          : `${object.metadata.namespace}/${object.metadata.name}`
      let summary = `${object.status.sync.status} / ${object.status.health.status}`.trim()
      if (status === 'warn') summary += '; reconciliation completion timestamp not exposed'
      execution.items.push(
        observedItem(
          objectID,
          'application',
          object.metadata.name,
          status,
          now,
          object.metadata.resourceVersion,
          `kubectl://${definition.source}/applications/${object.metadata.name}`,
          summary
        )
      )
    }
    const [status, condition] = aggregateObservedStatus(execution.items)
    execution.status = status
    execution.condition = condition
    attachAggregateError(execution)
    return observationFor(definition, execution, now)
  }

  private async collectReflector(
    definition: ProtectionDefinition,
    now: Date,
    signal?: AbortSignal
  ): Promise<ProtectionObservation> {
    let list: KubeList
    try {
      list = await this.metadata(definition.source, signal)
    } catch (error) {
      throw new Error(`read Reflector objects: ${messageOf(error)}`)
    }
    const execution = newObservationExecution(
      definition,
      now,
      nextAt(definition.schedule, definition.timezone, now)
    )
    const observedAt = formatInstant(now)
    const listRun = pointerString(list.metadata.resourceVersion)
    execution.evidence = [
      {
        kind: 'kubectl-reflector-object-list',
        ref: `kubectl://${definition.source}/all-namespaces/secrets,configmaps`,
        runId: listRun,
        observedAt,
        summary: 'Reflector annotations and resource versions'
      }
    ]
    execution.rawEvidence = rawKubeEvidence(list)
    for (const object of list.items) {
      const annotations = object.metadata.annotations
      const reflectedVersion = annotations['reflector.v1.k8s.emberstack.com/reflected-version'] ?? ''
      const reflects = annotations['reflector.v1.k8s.emberstack.com/reflects'] ?? ''
      if (reflectedVersion === '' && reflects === '') continue
      // Reflector 不提供对象级完成时间，只能给状态快照，保留 warn 而不是伪造 ok。
      let condition = 'reflector object lacks object-level completion timestamp'
      if (reflectedVersion !== '') {
        condition = `reflected-version=${reflectedVersion}; completion timestamp not exposed`
      }
      const objectID = `${object.metadata.namespace}/${object.metadata.name}`
      execution.items.push(
        observedItem(
          objectID,
          'secret-or-configmap',
          object.metadata.name,
          'warn',
          now,
          object.metadata.resourceVersion,
          `kubectl://${definition.source}/${objectID}`,
          condition
        )
      )
    }
    if (execution.items.length === 0) {
      const message = 'no Reflector-managed object was observed'
      execution.error = message
      execution.status = 'unknown'
      execution.condition = 'unknown'
      return observationFor(definition, execution, now)
    }
    const [status, condition] = aggregateObservedStatus(execution.items)
    execution.status = status
    execution.condition = condition
    attachAggregateError(execution)
    return observationFor(definition, execution, now)
  }
}

// ---------------------------------------------------------------------------
// Scrutiny 遥测（← scrutiny.go）
// ---------------------------------------------------------------------------

/** Scrutiny 客户端最小接口，便于注入 `sources/scrutiny.ts` 的 ScrutinyClient。 */
export interface ScrutinyOverviewSource {
  overview(duration: StorageDuration, signal?: AbortSignal): Promise<StorageOverview>
}

/** 返回硬盘匹配到的登记对象：硬盘 id，或 `host:<host_id>` 选中该主机的全部硬盘；不按主机名猜测。 */
function matchedScrutinyObjects(disk: StorageDisk, expected: Map<string, ProtectionObject>): string[] {
  const matched: string[] = []
  if (expected.has(disk.id)) matched.push(disk.id)
  for (const id of expected.keys()) {
    if (id.startsWith('host:') && id.slice('host:'.length).toLowerCase() === disk.hostId.toLowerCase()) matched.push(id)
  }
  return matched
}

function optionalTimeID(value: string | null): string {
  return value ?? ''
}

/**
 * Scrutiny 来源：读取集中采集摘要，按磁盘 collectorDate、设备状态和 RPO 判定。
 * 这是遥测上传任务，不计入备份成功；旧/缺失 collectorDate 或设备状态失败必须显式暴露。
 */
export class ScrutinySource implements ProtectionSource {
  constructor(private readonly client: ScrutinyOverviewSource | null) {}

  async collect(
    definition: ProtectionDefinition,
    now: Date,
    signal?: AbortSignal
  ): Promise<ProtectionObservation> {
    if (this.client == null) throw new Error('Scrutiny client is not configured')
    let value: StorageOverview
    try {
      value = await this.client.overview('week', signal)
    } catch (error) {
      throw new Error(`read Scrutiny overview: ${messageOf(error)}`)
    }
    const execution = newObservationExecution(
      definition,
      now,
      nextAt(definition.schedule, definition.timezone, now)
    )
    const observedAt = formatInstant(now)
    execution.evidence = [
      {
        kind: 'scrutiny-summary',
        ref: `scrutiny://${definition.target}/api/summary`,
        runId: null,
        observedAt,
        summary: 'Scrutiny centralized disk data'
      }
    ]
    execution.rawEvidence = safeRawString(value)

    const expected = new Map<string, ProtectionObject>()
    for (const object of definition.included) expected.set(object.id, object)
    // 执行级完成时间只跟随最新的 collectorDate（Go 只在更新时覆盖）。
    let executionFinishedAt: Date | null = null
    // 登记对象被覆盖 = 至少一块硬盘匹配到它（硬盘 id 或 host: 选择器）。
    const covered = new Set<string>()
    for (const disk of value.disks) {
      const matched = matchedScrutinyObjects(disk, expected)
      if (matched.length === 0) continue
      for (const id of matched) covered.add(id)
      const collectedAt = disk.collectedAt == null ? null : new Date(disk.collectedAt)
      if (collectedAt != null && Number.isNaN(collectedAt.getTime())) {
        throw new Error(`Scrutiny disk ${disk.id} has an invalid collector timestamp`)
      }
      let status: ProtectionStatus = 'ok'
      let message = 'Scrutiny collector data is within the configured observation window'
      if (disk.deviceStatus !== 0) {
        status = 'fail'
        message = `device status ${disk.deviceStatus}`
      } else if (collectedAt == null) {
        status = 'unknown'
        message = 'Scrutiny has no collector timestamp'
      } else if (
        definition.rpoSeconds != null &&
        now.getTime() - collectedAt.getTime() > definition.rpoSeconds * 1000
      ) {
        status = 'fail'
        message = 'Scrutiny collector data is beyond the RPO'
      }
      const name = disk.label != null && disk.label !== '' ? disk.label : `${disk.hostId} / ${disk.deviceName}`
      const item = observedItem(
        disk.id,
        'disk',
        name,
        status,
        now,
        optionalTimeID(disk.collectedAt),
        `scrutiny://${definition.target}/device/${disk.id}`,
        message
      )
      if (collectedAt != null) {
        item.startedAt = formatInstant(collectedAt)
        item.finishedAt = formatInstant(collectedAt)
        item.durationSeconds = 0
        if (executionFinishedAt == null || collectedAt.getTime() > executionFinishedAt.getTime()) {
          executionFinishedAt = collectedAt
          execution.startedAt = formatInstant(collectedAt)
          execution.finishedAt = formatInstant(collectedAt)
          execution.durationSeconds = 0
        }
      }
      execution.items.push(item)
    }
    for (const object of definition.included) {
      if (covered.has(object.id)) continue
      const message = 'Scrutiny did not return this registered object'
      execution.items.push({
        objectId: object.id,
        objectType: object.kind,
        name: object.name,
        status: 'unknown',
        startedAt: null,
        finishedAt: null,
        durationSeconds: null,
        error: message,
        runId: null,
        observedAt,
        evidence: [
          {
            kind: 'scrutiny-summary',
            ref: `scrutiny://${definition.target}/api/summary`,
            runId: null,
            observedAt,
            summary: message
          }
        ]
      })
    }
    if (execution.items.length === 0) {
      const message = 'Scrutiny returned no registered objects'
      execution.error = message
      execution.status = 'unknown'
      execution.condition = 'unknown'
      return observationFor(definition, execution, now)
    }
    const [status, condition] = aggregateObservedStatus(execution.items)
    execution.status = status
    execution.condition = condition
    attachAggregateError(execution)
    return observationFor(definition, execution, now)
  }
}
