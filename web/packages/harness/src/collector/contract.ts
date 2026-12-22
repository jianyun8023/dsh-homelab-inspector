/**
 * marker-v2 JSONL 契约解析与校验。
 *
 * 逐条对应 Go 侧 `internal/contract/jsonl.go`：事件顺序、目标顺序、重复
 * `checkId`、`COLLECT_DONE`/`module_end` 缺失、旧协议、时间格式与退出码一致性
 * 都必须显式报错，不能静默跳过。`target_end.error` 的归类只依赖结构化字段，
 * 不匹配任何提示文本。
 */

import { statusRank, type Event, type ParsedModule, type Status } from './model.js'

/** 契约错误：`code` 用于上层区分具体失败原因，`message` 是中文说明。 */
export class ContractError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'ContractError'
    this.code = code
  }
}

const TARGET_ERROR_CODES = new Set(['ssh_unreachable', 'collector_error', 'invalid_output'])
const MAX_LINE_BYTES = 16 * 1024 * 1024
const SEPARATOR = '\u0000'

interface Timestamp {
  /** 原始 RFC3339 UTC 字符串（已保证以 Z 结尾）。 */
  text: string
  /** 自 epoch 起的纳秒数，用于顺序比较（保留 Go 的纳秒精度）。 */
  nanos: bigint
}

interface DecodedEvent {
  event: Event
  fields: Record<string, unknown>
  timestamp: Timestamp | null
}

function invalid(code: string, message: string): ContractError {
  return new ContractError(code, message)
}

/**
 * 严格解析 `time.RFC3339Nano` 的 UTC 形式：必须带 `Z`、日期时间合法、
 * 且不能是 Go 的零值时间（0001-01-01T00:00:00Z）。
 */
function parseUtcTimestamp(value: string): Timestamp | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?Z$/.exec(value)
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = Number(match[6])
  const fraction = match[7]
  const date = new Date(0)
  date.setUTCFullYear(year, month - 1, day)
  date.setUTCHours(hour, minute, second, 0)
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute ||
    date.getUTCSeconds() !== second
  ) {
    return null
  }
  if (year === 1 && month === 1 && day === 1 && hour === 0 && minute === 0 && second === 0) {
    if (fraction === undefined || /^0+$/.test(fraction)) return null
  }
  const fractionNanos = fraction === undefined ? 0n : BigInt(fraction.padEnd(9, '0').slice(0, 9))
  const nanos = BigInt(date.getTime()) * 1_000_000n + fractionNanos
  return { text: value, nanos }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requiredString(fields: Record<string, unknown>, key: string): string {
  if (!(key in fields)) throw invalid('invalid_event', `缺少必填字段 ${key}`)
  const value = fields[key]
  if (typeof value !== 'string') throw invalid('invalid_event', `字段 ${key} 必须是字符串`)
  return value
}

function requiredInteger(fields: Record<string, unknown>, key: string): number {
  if (!(key in fields)) throw invalid('invalid_event', `缺少必填字段 ${key}`)
  const value = fields[key]
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw invalid('invalid_event', `字段 ${key} 必须是整数`)
  }
  return value
}

function optionalString(fields: Record<string, unknown>, key: string): string {
  if (!(key in fields)) return ''
  const value = fields[key]
  if (value === null) throw invalid('invalid_event', `字段 ${key} 不能为 null`)
  if (typeof value !== 'string') throw invalid('invalid_event', `字段 ${key} 必须是字符串`)
  return value
}

function optionalInteger(fields: Record<string, unknown>, key: string): number {
  if (!(key in fields)) return 0
  const value = fields[key]
  if (value === null) throw invalid('invalid_event', `字段 ${key} 不能为 null`)
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw invalid('invalid_event', `字段 ${key} 必须是整数`)
  }
  return value
}

/**
 * endpoint 内字段走 `json.Unmarshal` 到结构体：null 视为零值（不是错误），
 * 类型不符才是错误；未知字段忽略（与 Go 一致）。
 */
function endpointString(raw: Record<string, unknown>, key: string): string {
  if (!(key in raw)) return ''
  const value = raw[key]
  if (value === null) return ''
  if (typeof value !== 'string') throw invalid('invalid_event', `字段 endpoint.${key} 必须是字符串`)
  return value
}

function endpointInteger(raw: Record<string, unknown>, key: string): number {
  if (!(key in raw)) return 0
  const value = raw[key]
  if (value === null) return 0
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw invalid('invalid_event', `字段 endpoint.${key} 必须是整数`)
  }
  return value
}

function decodeEndpoint(raw: unknown): NonNullable<Event['endpoint']> {
  if (raw === null || raw === undefined) return { protocol: '', host: '', port: 0 }
  if (!isPlainObject(raw)) throw invalid('invalid_event', '字段 endpoint 必须是对象')
  return {
    protocol: endpointString(raw, 'protocol'),
    host: endpointString(raw, 'host'),
    port: endpointInteger(raw, 'port')
  }
}

function decodeEvent(line: string, lineNumber: number): DecodedEvent {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw invalid('invalid_json', `第 ${lineNumber} 行：JSON 无效（${message}）`)
  }
  if (!isPlainObject(parsed)) throw invalid('invalid_json', `第 ${lineNumber} 行：JSON 必须是对象`)

  const schemaVersion = requiredInteger(parsed, 'schemaVersion')
  const type = requiredString(parsed, 'type')
  const module = requiredString(parsed, 'module')
  let timestamp: Timestamp | null = null
  let observedAt = ''
  if ('observedAt' in parsed) {
    const value = optionalString(parsed, 'observedAt')
    const parsedTime = parseUtcTimestamp(value)
    if (!parsedTime) {
      throw invalid(
        'invalid_observed_at',
        `第 ${lineNumber} 行：observedAt 必须是非零、以 Z 结尾的 RFC3339 UTC 时间`
      )
    }
    timestamp = parsedTime
    observedAt = parsedTime.text
  }

  let endpoint: Event['endpoint'] = null
  if ('endpoint' in parsed) endpoint = decodeEndpoint(parsed.endpoint)
  let evidence: Record<string, unknown> | null = null
  if ('evidence' in parsed) {
    const raw = parsed.evidence
    if (raw !== null && raw !== undefined) {
      if (!isPlainObject(raw)) throw invalid('invalid_event', `第 ${lineNumber} 行：evidence 必须是对象`)
      evidence = raw
    }
  }
  let error: string | null = null
  if ('error' in parsed && parsed.error !== null) {
    if (typeof parsed.error !== 'string' || parsed.error === '') {
      throw invalid('invalid_event', `第 ${lineNumber} 行：error 必须是非空字符串或 null`)
    }
    error = parsed.error
  }

  const event: Event = {
    schemaVersion,
    type,
    module,
    collectorTarget: optionalString(parsed, 'collectorTarget'),
    observedAt,
    checkId: optionalString(parsed, 'checkId'),
    label: optionalString(parsed, 'label'),
    message: optionalString(parsed, 'message'),
    status: optionalString(parsed, 'status') as Status,
    exitCode: optionalInteger(parsed, 'exitCode'),
    error,
    resourceId: optionalString(parsed, 'resourceId'),
    resourceType: optionalString(parsed, 'resourceType'),
    endpoint,
    relationFrom: optionalString(parsed, 'relationFrom'),
    relationTo: optionalString(parsed, 'relationTo'),
    evidence
  }
  return { event, fields: parsed, timestamp }
}

function requireNullableError(fields: Record<string, unknown>, lineNumber: number): void {
  if (!('error' in fields)) {
    throw invalid('invalid_error_field', `第 ${lineNumber} 行：error 必须存在且为非空字符串或 null`)
  }
}

function validStatus(value: string): value is Status {
  return value === 'ok' || value === 'warn' || value === 'fail'
}

/**
 * 解析 marker-v2 JSONL。
 *
 * @param raw 脚本 stdout 的完整文本
 * @param expectedModule inventory 绑定的模块名
 * @param expectedTargets inventory 绑定的目标顺序
 * @param processExitCode 子进程退出码（0/1/2）
 */
export function parseJsonl(
  raw: string,
  expectedModule: string,
  expectedTargets: string[],
  processExitCode: number
): ParsedModule {
  if (!Number.isInteger(processExitCode) || processExitCode < 0 || processExitCode > 2) {
    throw invalid('invalid_exit_code', `非法的进程退出码：${processExitCode}`)
  }

  const events: Event[] = []
  let moduleEnd: Event | null = null
  let activeTarget = ''
  let targetStartedNanos = 0n
  const seenTargets: string[] = []
  const seenTargetSet = new Set<string>()
  const seenChecks = new Set<string>()
  let targetWorst: Status = 'ok'
  let moduleWorst: Status = 'ok'
  let lineNumber = 0

  for (const rawLine of raw.split('\n')) {
    lineNumber++
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (line.trim() === '') continue
    if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) {
      throw invalid('line_too_long', `第 ${lineNumber} 行超过 16 MiB 上限`)
    }
    if (moduleEnd) throw invalid('event_after_module_end', `第 ${lineNumber} 行：module_end 之后仍有事件`)

    const { event, fields, timestamp } = decodeEvent(line, lineNumber)
    if (event.schemaVersion !== 2 || event.module !== expectedModule || event.type === '') {
      throw invalid('invalid_base_fields', `第 ${lineNumber} 行：schemaVersion/module/type 基础字段无效`)
    }

    switch (event.type) {
      case 'module_start':
        if (events.length !== 0) throw invalid('invalid_module_start', 'module_start 必须是第一个事件')
        break
      case 'target_start':
        if (events.length === 0 || activeTarget !== '' || event.collectorTarget === '') {
          throw invalid('invalid_target_start', `第 ${lineNumber} 行：target_start 顺序或字段无效`)
        }
        if (seenTargetSet.has(event.collectorTarget)) {
          throw invalid('duplicate_target', `第 ${lineNumber} 行：重复的 target：${event.collectorTarget}`)
        }
        if (!timestamp) throw invalid('invalid_target_start', `第 ${lineNumber} 行：target_start 缺少 observedAt`)
        targetStartedNanos = timestamp.nanos
        activeTarget = event.collectorTarget
        seenTargetSet.add(activeTarget)
        seenTargets.push(activeTarget)
        targetWorst = 'ok'
        break
      case 'check': {
        if (
          activeTarget === '' ||
          event.collectorTarget !== activeTarget ||
          event.checkId === '' ||
          event.label === '' ||
          event.message === '' ||
          !validStatus(event.status)
        ) {
          throw invalid('invalid_check', `第 ${lineNumber} 行：check 字段或所属 target 无效`)
        }
        const identity = `${event.collectorTarget}${SEPARATOR}${event.checkId}`
        if (seenChecks.has(identity)) {
          throw invalid('duplicate_check_id', `第 ${lineNumber} 行：重复的 checkId：${event.checkId}`)
        }
        seenChecks.add(identity)
        if (statusRank(event.status) > statusRank(targetWorst)) targetWorst = event.status
        if (statusRank(event.status) > statusRank(moduleWorst)) moduleWorst = event.status
        break
      }
      case 'service_observed':
      case 'endpoint_observed':
      case 'relation_observed':
      case 'service_status': {
        if (activeTarget === '' || event.collectorTarget !== activeTarget || event.resourceId === '') {
          throw invalid('invalid_observation', `第 ${lineNumber} 行：${event.type} 字段或所属 target 无效`)
        }
        if (event.type === 'service_status' && !validStatus(event.status)) {
          throw invalid('invalid_observation', `第 ${lineNumber} 行：service_status 的 status 无效`)
        }
        if (event.type === 'relation_observed' && (event.relationFrom === '' || event.relationTo === '')) {
          throw invalid('invalid_observation', `第 ${lineNumber} 行：relation_observed 缺少 from/to`)
        }
        if (event.type === 'endpoint_observed') {
          const endpoint = event.endpoint
          if (!endpoint) throw invalid('invalid_observation', `第 ${lineNumber} 行：endpoint_observed 缺少 endpoint`)
          if (
            endpoint.protocol === '' ||
            endpoint.host === '' ||
            endpoint.port <= 0 ||
            endpoint.port > 65535
          ) {
            throw invalid('invalid_observation', `第 ${lineNumber} 行：endpoint_observed 的 endpoint 无效`)
          }
        }
        break
      }
      case 'note':
        if (activeTarget === '' || event.collectorTarget !== activeTarget || typeof fields.message !== 'string') {
          throw invalid('invalid_note', `第 ${lineNumber} 行：note 不属于当前 target 或缺少 message`)
        }
        break
      case 'target_end':
        if (activeTarget === '' || event.collectorTarget !== activeTarget || !validStatus(event.status)) {
          throw invalid('invalid_target_end', `第 ${lineNumber} 行：target_end 顺序或字段无效`)
        }
        requireNullableError(fields, lineNumber)
        if (!timestamp || timestamp.nanos < targetStartedNanos) {
          throw invalid('invalid_target_end', `第 ${lineNumber} 行：target_end 的 observedAt 必须不早于 target_start`)
        }
        if (event.error !== null && !TARGET_ERROR_CODES.has(event.error)) {
          throw invalid('invalid_target_error', `第 ${lineNumber} 行：未知的 target 错误分类：${event.error}`)
        }
        if (event.error !== null && event.status !== 'fail') {
          throw invalid('invalid_target_error', `第 ${lineNumber} 行：带 error 的 target 必须是 fail 状态`)
        }
        if (event.error === null && event.status !== targetWorst) {
          throw invalid('invalid_target_end', `第 ${lineNumber} 行：target ${activeTarget} 的状态与 check 汇总不一致`)
        }
        if (statusRank(event.status) > statusRank(moduleWorst)) moduleWorst = event.status
        activeTarget = ''
        break
      case 'module_end':
        if (events.length === 0 || activeTarget !== '' || !validStatus(event.status)) {
          throw invalid('invalid_module_end', `第 ${lineNumber} 行：module_end 顺序或字段无效`)
        }
        requireNullableError(fields, lineNumber)
        if (!('exitCode' in fields) || event.exitCode !== processExitCode) {
          throw invalid('module_exit_mismatch', `第 ${lineNumber} 行：module_end 的 exitCode 与进程不一致`)
        }
        if (event.error !== null && (event.status !== 'fail' || event.exitCode !== 2)) {
          throw invalid('invalid_module_end', `第 ${lineNumber} 行：带 error 的 module 必须以退出码 2 失败`)
        }
        if (
          event.error === null &&
          (statusRank(event.status) !== processExitCode || event.status !== moduleWorst)
        ) {
          throw invalid('invalid_module_end', `第 ${lineNumber} 行：module 汇总与 check 或退出码不一致`)
        }
        moduleEnd = event
        break
      default:
        throw invalid('unknown_event_type', `第 ${lineNumber} 行：未知事件类型：${event.type}`)
    }
    events.push(event)
  }

  if (events.length === 0 || events[0].type !== 'module_start' || moduleEnd === null) {
    throw invalid('missing_module_boundary', '缺少 module_start 或 module_end（COLLECT_DONE 未输出）')
  }
  if (seenTargets.join(SEPARATOR) !== expectedTargets.join(SEPARATOR)) {
    throw invalid(
      'target_mismatch',
      `目标顺序与 inventory 不一致：实际 [${seenTargets.join(', ')}]，期望 [${expectedTargets.join(', ')}]`
    )
  }
  return { events, moduleEnd }
}
