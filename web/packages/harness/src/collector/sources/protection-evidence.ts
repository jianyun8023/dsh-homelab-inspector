import type {
  ProtectionCondition,
  ProtectionDefinition,
  ProtectionExecution,
  ProtectionItem,
  ProtectionObservation,
  ProtectionStatus
} from '../model.js'
import { formatInstant, formatOptionalInstant } from './protection-time.js'

/** 原始证据上限，对应 Go `rawPVEEvidence`/`rawString` 的 1 MiB。 */
const MAX_RAW_EVIDENCE_BYTES = 1 << 20

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function pointerString(value: string): string | null {
  return value === '' ? null : value
}

function capRaw(encoded: string): string {
  if (Buffer.byteLength(encoded) <= MAX_RAW_EVIDENCE_BYTES) return encoded
  return Buffer.from(encoded).subarray(0, MAX_RAW_EVIDENCE_BYTES).toString('utf8')
}

export function rawString(value: unknown): string {
  return capRaw(JSON.stringify(value))
}

/** 原始证据编码失败时返回 null（对应 Go `json.Marshal` 失败后忽略 RawEvidence）。 */
export function safeRawString(value: unknown): string | null {
  try {
    return rawString(value)
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// JSON 解析辅助（模拟 Go encoding/json 的宽容/严格边界）
// ---------------------------------------------------------------------------

export function parseJsonValue(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    // 不把响应片段带进错误消息，避免把上游数据（可能是秘密）写进日志或证据。
    throw new Error('invalid JSON')
  }
}

export function asJsonObject(value: unknown, context: string): Record<string, unknown> {
  if (value != null && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  throw new Error(`${context} is not a JSON object`)
}

/** 对应 Go `json.Unmarshal` 到 `string`：缺失/null 视为空串，数字会报错。 */
export function stringValue(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value
  throw new Error('expected string field')
}

export function firstRunID(items: ProtectionItem[]): string | null {
  for (const item of items) {
    if (item.runId != null && item.runId !== '') return item.runId
  }
  return null
}

export function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('request aborted')
}

// ---------------------------------------------------------------------------
// 通用执行证据（← kubernetes.go 中的共享辅助）
// ---------------------------------------------------------------------------

export function attachAggregateError(execution: ProtectionExecution): void {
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

export function newObservationExecution(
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

export function observationFor(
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

export function observedItem(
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

export function aggregateObservedStatus(items: ProtectionItem[]): [ProtectionStatus, ProtectionCondition] {
  for (const item of items) {
    if (item.status === 'fail') return ['fail', 'failed']
  }
  for (const item of items) {
    if (item.status !== 'ok') return ['warn', 'partial']
  }
  return ['ok', 'observed']
}
