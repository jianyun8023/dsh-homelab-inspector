/**
 * Scrutiny 只读来源客户端，对应 Go `internal/scrutiny`（client.go + query.go）。
 *
 * 语义与 Go 保持一致：
 * - 实例清单来自 inventory 校验过的 check binding（`checks/scrutiny/instances.conf`，
 *   每行 `target<TAB>url`），构造时校验缺失绑定、非法行、未知 target、target 不匹配。
 * - `overview` 按 source、磁盘 id 排序；archived/muted 磁盘跳过；缺失温度历史恢复为 `[]`；
 *   只暴露白名单字段，不返回 serial_number 等设备私有标识。
 * - `device` 读取 SMART 历史：NVMe 计数器读 `value`，ATA 计数器读 `raw_value`；
 *   无日期的快照跳过，结果按日期升序。
 * - `read` 先取设备详情，再按字段白名单、时间范围、数值范围、bucket、limit 计算
 *   summary/raw；`missingCount`、`matchedCount`、`returnedCount`、`truncated` 与 Go 一致。
 *
 * 时间统一格式化为 UTC RFC3339Nano 字符串（`2026-08-29T12:00:00Z`）。
 */
import fs from 'node:fs'
import path from 'node:path'
import type {
  NumberRange,
  ReadBucket,
  ReadMode,
  StorageDeviceDetail,
  StorageDisk,
  StorageDuration,
  StorageOverview,
  StorageReadRequest,
  StorageReadResult,
  TemperaturePoint,
  WorkloadSnapshot
} from '../../types.js'

/** 单次上游请求超时，对应 Go `defaultTimeout`。 */
export const DEFAULT_TIMEOUT_MS = 20_000
/** 上游响应解码上限，对应 Go `io.LimitReader(response.Body, 32<<20)`。 */
export const MAX_RESPONSE_BYTES = 32 * 1024 * 1024
/** SMART 查询最长窗口，对应 Go `MaxQueryWindow`。 */
export const MAX_QUERY_WINDOW_MS = 365 * 24 * 60 * 60 * 1000
export const DEFAULT_READ_LIMIT = 200
export const MAX_READ_LIMIT = 500

/** Go `deviceFields`：summary/raw 允许的字段白名单（含 ATA/SATA 专属字段）。 */
export const DEVICE_FIELDS = [
  'temp',
  'deviceStatus',
  'powerOnHours',
  'powerCycleCount',
  'dataUnitsRead',
  'dataUnitsWritten',
  'controllerBusyTime',
  'percentageUsed',
  'mediaErrors',
  'unsafeShutdowns',
  'sectorsRead',
  'sectorsWritten',
  'reallocatedSectors',
  'pendingSectors',
  'offlineUncorrectable',
  'crcErrors',
  'commandTimeouts'
] as const

export type ScrutinyField = (typeof DEVICE_FIELDS)[number]

/** 单调递增计数器才统计回退次数，对应 Go `cumulativeDeviceField`。 */
const CUMULATIVE_FIELDS: ReadonlySet<ScrutinyField> = new Set([
  'powerOnHours',
  'powerCycleCount',
  'dataUnitsRead',
  'dataUnitsWritten',
  'controllerBusyTime',
  'percentageUsed',
  'mediaErrors',
  'unsafeShutdowns'
])

const BUCKET_NANOS: Record<Exclude<ReadBucket, 'auto'>, bigint> = {
  '1h': 3_600_000_000_000n,
  '1d': 86_400_000_000_000n,
  '1w': 604_800_000_000_000n
}

const STORAGE_DURATIONS: readonly StorageDuration[] = ['week', 'month', 'year', 'forever']

/** 错误分类供引擎映射到 API 状态码（见 `scrutinyStatus`）。 */
export type ScrutinyErrorCode = 'invalid_binding' | 'invalid_query' | 'device_not_found' | 'source_unavailable'

export class ScrutinyError extends Error {
  constructor(
    readonly code: ScrutinyErrorCode,
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options)
    this.name = 'ScrutinyError'
  }
}

/** 与 Go API 层 `storage*` 处理器的状态码映射一致。 */
export function scrutinyStatus(code: ScrutinyErrorCode): number {
  switch (code) {
    case 'invalid_query':
      return 400
    case 'device_not_found':
      return 404
    case 'invalid_binding':
      return 500
    default:
      return 502
  }
}

/** inventory 已校验的 Scrutiny check binding，对应 Go `model.CheckBinding`。 */
export interface ScrutinyCheckBinding {
  module: string
  conf: string
  targets: string[]
}

export interface ScrutinyClientOptions {
  timeoutMs?: number
  now?: () => Date
}

// ATA 字段与 logicalBlockSize 已由 types.ts 声明，这里只保留语义别名。
export type ScrutinySnapshot = WorkloadSnapshot
export type ScrutinyDeviceDetail = StorageDeviceDetail

// ATA 字段、StorageField 白名单与 logicalBlockSize 已由 types.ts 声明，这里只保留语义别名。
export type ScrutinyFieldSummary = NonNullable<StorageReadResult['summaries']>[number]
export type ScrutinyReadResult = StorageReadResult

/** 内部原始快照：日期保留纳秒精度，避免格式化再解析带来的精度损失。 */
interface RawSnapshot {
  date: bigint
  temp: number | null
  deviceStatus: number
  powerOnHours: number | null
  powerCycleCount: number | null
  dataUnitsRead: number | null
  dataUnitsWritten: number | null
  controllerBusyTime: number | null
  percentageUsed: number | null
  mediaErrors: number | null
  unsafeShutdowns: number | null
  sectorsRead: number | null
  sectorsWritten: number | null
  reallocatedSectors: number | null
  pendingSectors: number | null
  offlineUncorrectable: number | null
  crcErrors: number | null
  commandTimeouts: number | null
}

interface RawDeviceDetail {
  source: string
  id: string
  snapshots: RawSnapshot[]
  logicalBlockSize: number
}

interface NormalizedDeviceQuery {
  mode: ReadMode
  bucket: Exclude<ReadBucket, 'auto'>
  order: 'asc' | 'desc'
  start: bigint
  end: bigint
  fields: ScrutinyField[]
  ranges: Record<string, NumberRange>
  limit: number
}

interface DatedValue {
  date: bigint
  value: number
}

// ---------------------------------------------------------------------------
// RFC3339Nano 时间处理
// ---------------------------------------------------------------------------

const RFC3339_PATTERN = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?([Zz]|[+-]\d{2}:\d{2})$/
const NANOS_PER_SECOND = 1_000_000_000n
/** Go time.Time 零值（0001-01-01T00:00:00Z）的 Unix 纳秒。 */
const GO_ZERO_INSTANT = -62_135_596_800n * NANOS_PER_SECOND

/** 严格解析 RFC3339（与 Go time.RFC3339Nano 接受的范围一致），返回 Unix 纳秒。 */
function parseInstant(raw: string): bigint | null {
  const match = RFC3339_PATTERN.exec(raw)
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = Number(match[6])
  const fraction = match[7]
  const zone = match[8]
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return null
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
  let offsetSeconds = 0
  if (zone !== 'Z' && zone !== 'z') {
    const offsetHour = Number(zone.slice(1, 3))
    const offsetMinute = Number(zone.slice(4, 6))
    if (offsetHour > 23 || offsetMinute > 59) return null
    offsetSeconds = (zone[0] === '-' ? -1 : 1) * (offsetHour * 3600 + offsetMinute * 60)
  }
  const fractionNanos = fraction === undefined ? 0n : BigInt((fraction + '000000000').slice(0, 9))
  const seconds = BigInt(Math.trunc(date.getTime() / 1000)) - BigInt(offsetSeconds)
  return seconds * NANOS_PER_SECOND + fractionNanos
}

/** 格式化为 UTC RFC3339Nano（小数秒去尾零，整秒不带小数点）。 */
function formatInstant(nanos: bigint): string {
  let seconds = nanos / NANOS_PER_SECOND
  let fraction = nanos % NANOS_PER_SECOND
  if (fraction < 0n) {
    seconds -= 1n
    fraction += NANOS_PER_SECOND
  }
  const date = new Date(Number(seconds) * 1000)
  const base = date.toISOString().slice(0, 19)
  if (fraction === 0n) return `${base}Z`
  const digits = fraction.toString().padStart(9, '0').replace(/0+$/, '')
  return `${base}.${digits}Z`
}

// ---------------------------------------------------------------------------
// JSON 字段解码（比 Go 宽松的地方只有数字精度，见模块注释）
// ---------------------------------------------------------------------------

function decodeError(context: string, detail: string): ScrutinyError {
  return new ScrutinyError('source_unavailable', `${context} 解码失败：${detail}`)
}

function asRecord(value: unknown, context: string, field: string): Record<string, unknown> {
  if (value === null || value === undefined) return {}
  if (typeof value !== 'object' || Array.isArray(value)) throw decodeError(context, `${field} 必须是对象`)
  return value as Record<string, unknown>
}

function numberOrNull(value: unknown, context: string, field: string): number | null {
  if (value === null || value === undefined) return null
  if (typeof value !== 'number' || !Number.isFinite(value)) throw decodeError(context, `${field} 必须是数字`)
  return value
}

function integerOrNull(value: unknown, context: string, field: string): number | null {
  const number = numberOrNull(value, context, field)
  if (number !== null && !Number.isInteger(number)) throw decodeError(context, `${field} 必须是整数`)
  return number
}

function numberOr(value: unknown, fallback: number, context: string, field: string): number {
  const number = numberOrNull(value, context, field)
  return number === null ? fallback : number
}

function integerOr(value: unknown, fallback: number, context: string, field: string): number {
  const number = integerOrNull(value, context, field)
  return number === null ? fallback : number
}

function stringOr(value: unknown, fallback: string, context: string, field: string): string {
  if (value === null || value === undefined) return fallback
  if (typeof value !== 'string') throw decodeError(context, `${field} 必须是字符串`)
  return value
}

function booleanOr(value: unknown, fallback: boolean, context: string, field: string): boolean {
  if (value === null || value === undefined) return fallback
  if (typeof value !== 'boolean') throw decodeError(context, `${field} 必须是布尔值`)
  return value
}

// ---------------------------------------------------------------------------
// Scrutiny 客户端
// ---------------------------------------------------------------------------

export class ScrutinyClient {
  private readonly sources: Map<string, URL>
  private readonly fetchImpl: (input: URL, init: RequestInit) => Promise<Response>
  private readonly timeoutMs: number
  private readonly now: () => Date

  /**
   * 从已校验的 check binding 读取实例清单，对应 Go `scrutiny.New(repoRoot, binding, nil)`。
   * 绑定缺失、行格式非法、URL 非法、target 未知或数量不匹配都直接抛 `invalid_binding`。
   */
  constructor(repoRoot: string, binding: ScrutinyCheckBinding, options: ScrutinyClientOptions = {}) {
    if (!binding || !binding.conf || !Array.isArray(binding.targets) || binding.targets.length === 0) {
      throw new ScrutinyError('invalid_binding', 'scrutiny inventory binding 缺失')
    }
    const expected = new Set(binding.targets)
    const filename = path.join(repoRoot, binding.conf)
    let content: string
    try {
      content = fs.readFileSync(filename, 'utf8')
    } catch (error) {
      throw new ScrutinyError('invalid_binding', `读取 scrutiny 实例清单失败：${describeError(error)}`, { cause: error })
    }
    const sources = new Map<string, URL>()
    for (const line of content.split(/\r?\n/)) {
      if (line === '' || line.startsWith('#')) continue
      const separator = line.indexOf('\t')
      if (separator < 0) throw new ScrutinyError('invalid_binding', 'scrutiny 实例清单存在非法行')
      const target = line.slice(0, separator)
      const rawUrl = line.slice(separator + 1).trim()
      if (!expected.has(target)) throw new ScrutinyError('invalid_binding', `未知的 scrutiny target：${target}`)
      let parsed: URL
      try {
        parsed = new URL(rawUrl)
      } catch {
        throw new ScrutinyError('invalid_binding', `scrutiny target ${target} 的 URL 无效`)
      }
      if (
        (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
        parsed.hostname === '' ||
        parsed.username !== '' ||
        parsed.password !== ''
      ) {
        throw new ScrutinyError('invalid_binding', `scrutiny target ${target} 的 URL 无效`)
      }
      sources.set(target, parsed)
    }
    if (sources.size !== expected.size) throw new ScrutinyError('invalid_binding', 'scrutiny 实例清单与 inventory 不一致')
    this.sources = sources
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.now = options.now ?? (() => new Date())
    this.fetchImpl = (input, init) => globalThis.fetch(input, init)
  }

  private nowInstant(): bigint {
    return BigInt(this.now().getTime()) * 1_000_000n
  }

  /** 磁盘清单 + 温度历史；对应 Go `Client.Overview`。 */
  async overview(duration: StorageDuration): Promise<StorageOverview> {
    if (!isStorageDuration(duration)) {
      throw new ScrutinyError('invalid_query', 'duration 必须是 week、month、year 或 forever')
    }
    const generatedAt = formatInstant(this.nowInstant())
    const disks: StorageDisk[] = []
    for (const target of [...this.sources.keys()].sort()) {
      const base = this.sources.get(target) as URL
      const summary = await this.getJson<SummaryResponse>(base, '/api/summary', null, `scrutiny ${target} summary`)
      if (summary.success !== true) {
        throw new ScrutinyError('source_unavailable', `scrutiny ${target} summary 返回 success=false`)
      }
      const temperatures = await this.getJson<TemperatureResponse>(
        base,
        '/api/summary/temp',
        { duration },
        `scrutiny ${target} 温度历史`
      )
      if (temperatures.success !== true) {
        throw new ScrutinyError('source_unavailable', `scrutiny ${target} 温度历史返回 success=false`)
      }
      const summaryEntries = asRecord(summary.data?.summary, `scrutiny ${target} summary`, 'data.summary')
      const historyEntries = asRecord(temperatures.data?.temp_history, `scrutiny ${target} 温度历史`, 'data.temp_history')
      for (const id of Object.keys(summaryEntries).sort()) {
        const context = `scrutiny ${target} summary`
        const entry = asRecord(summaryEntries[id], context, `data.summary.${id}`)
        const device = asRecord(entry.device, context, `data.summary.${id}.device`)
        if (booleanOr(device.archived, false, context, 'device.archived')) continue
        if (booleanOr(device.muted, false, context, 'device.muted')) continue
        const smart = asRecord(entry.smart, context, `data.summary.${id}.smart`)
        const label = stringOr(device.device_label, '', context, 'device.device_label') || stringOr(device.label, '', context, 'device.label')
        const disk: StorageDisk = {
          id,
          source: target,
          hostId: stringOr(device.host_id, '', context, 'device.host_id'),
          deviceName: stringOr(device.device_name, '', context, 'device.device_name'),
          modelName: stringOr(device.model_name, '', context, 'device.model_name'),
          protocol: stringOr(device.device_protocol, '', context, 'device.device_protocol'),
          capacity: integerOr(device.capacity, 0, context, 'device.capacity'),
          deviceStatus: integerOr(device.device_status, 0, context, 'device.device_status'),
          temp: integerOrNull(smart.temp, context, 'smart.temp'),
          powerOnHours: integerOrNull(smart.power_on_hours, context, 'smart.power_on_hours'),
          percentageUsed: numberOrNull(smart.percentage_used, context, 'smart.percentage_used'),
          riskScore: numberOrNull(smart.risk_score, context, 'smart.risk_score'),
          riskCategory: stringOrNull(smart.risk_category, context, 'smart.risk_category'),
          collectedAt: parseOptionalTime(smart.collector_date),
          temperatureHistory: parseTemperatureHistory(historyEntries[id], `scrutiny ${target} 温度历史`, id)
        }
        if (label !== '') disk.label = label
        const manufacturer = stringOr(device.manufacturer, '', context, 'device.manufacturer')
        if (manufacturer !== '') disk.manufacturer = manufacturer
        const deviceType = stringOr(device.device_type, '', context, 'device.device_type')
        if (deviceType !== '') disk.deviceType = deviceType
        const formFactor = stringOr(device.form_factor, '', context, 'device.form_factor')
        if (formFactor !== '') disk.formFactor = formFactor
        disks.push(disk)
      }
    }
    return { generatedAt, duration, disks }
  }

  /** 单盘 SMART 历史；未知 source 或非法 id 返回 null，对应 Go `Client.Device`。 */
  async device(source: string, id: string): Promise<StorageDeviceDetail | null> {
    const detail = await this.loadDevice(source, id)
    if (detail === null) return null
    const presented: ScrutinyDeviceDetail = {
      source: detail.source,
      id: detail.id,
      snapshots: detail.snapshots.map(presentSnapshot)
    }
    if (detail.logicalBlockSize > 0) presented.logicalBlockSize = detail.logicalBlockSize
    return presented
  }

  /** 设备历史查询；先取详情再校验查询参数，与 Go API 的调用顺序一致。 */
  async read(request: StorageReadRequest): Promise<StorageReadResult> {
    if (typeof request.source !== 'string' || typeof request.id !== 'string') {
      throw new ScrutinyError('invalid_query', 'source 与 id 必须是字符串')
    }
    const detail = await this.loadDevice(request.source, request.id)
    if (detail === null) {
      throw new ScrutinyError('device_not_found', `存储设备不存在：${request.source}/${request.id}`)
    }
    return queryDevice(detail, request, this.nowInstant())
  }

  private async loadDevice(source: string, id: string): Promise<RawDeviceDetail | null> {
    if (typeof source !== 'string' || typeof id !== 'string') return null
    const base = this.sources.get(source)
    if (base === undefined || id === '' || id.includes('/')) return null
    const context = `scrutiny ${source} device details`
    const response = await this.getJson<DetailsResponse>(
      base,
      `/api/device/${encodeURIComponent(id)}/details`,
      null,
      context
    )
    if (response.success !== true) throw new ScrutinyError('source_unavailable', `${context} 返回 success=false`)
    const results = response.data?.smart_results
    if (results === null || results === undefined) return { source, id, snapshots: [], logicalBlockSize: 0 }
    if (!Array.isArray(results)) throw decodeError(context, 'data.smart_results 必须是数组')
    const snapshots: RawSnapshot[] = []
    let logicalBlockSize = 0
    for (const item of results) {
      const record = asRecord(item, context, 'smart_results[]')
      const date = parseSnapshotDate(record.date, context)
      if (date === null) continue
      const attrs = record.attrs
      const blockSize = integerOr(record.logical_block_size, 0, context, 'logical_block_size')
      if (blockSize > 0) logicalBlockSize = blockSize
      snapshots.push({
        date,
        temp: integerOrNull(record.temp, context, 'temp'),
        deviceStatus: integerOr(record.Status ?? record.status, 0, context, 'Status'),
        powerOnHours: integerOrNull(record.power_on_hours, context, 'power_on_hours'),
        powerCycleCount: integerOrNull(record.power_cycle_count, context, 'power_cycle_count'),
        dataUnitsRead: attributeNumber(attrs, 'data_units_read', 'value', context),
        dataUnitsWritten: attributeNumber(attrs, 'data_units_written', 'value', context),
        controllerBusyTime: attributeNumber(attrs, 'controller_busy_time', 'value', context),
        percentageUsed: attributeNumber(attrs, 'percentage_used', 'value', context),
        mediaErrors: attributeNumber(attrs, 'media_errors', 'value', context),
        unsafeShutdowns: attributeNumber(attrs, 'unsafe_shutdowns', 'value', context),
        sectorsRead: attributeNumber(attrs, '242', 'raw_value', context),
        sectorsWritten: attributeNumber(attrs, '241', 'raw_value', context),
        reallocatedSectors: attributeNumber(attrs, '5', 'raw_value', context),
        pendingSectors: attributeNumber(attrs, '197', 'raw_value', context),
        offlineUncorrectable: attributeNumber(attrs, '198', 'raw_value', context),
        crcErrors: attributeNumber(attrs, '199', 'raw_value', context),
        commandTimeouts: attributeNumber(attrs, '188', 'raw_value', context)
      })
    }
    snapshots.sort((left, right) => (left.date < right.date ? -1 : left.date > right.date ? 1 : 0))
    return { source, id, snapshots, logicalBlockSize }
  }

  private async getJson<T>(
    base: URL,
    pathname: string,
    query: Record<string, string> | null,
    context: string
  ): Promise<T> {
    const endpoint = new URL(base.href)
    endpoint.pathname = endpoint.pathname.replace(/\/+$/, '') + pathname
    endpoint.search = query === null ? '' : new URLSearchParams(query).toString()
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    let text: string
    try {
      let response: Response
      try {
        response = await this.fetchImpl(endpoint, { method: 'GET', headers: { Accept: 'application/json' }, signal: controller.signal })
      } catch (error) {
        const reason = controller.signal.aborted ? '请求超时' : describeError(error)
        throw new ScrutinyError('source_unavailable', `${context} 请求失败：${reason}`, { cause: error })
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        throw new ScrutinyError('source_unavailable', `${context} 请求失败：HTTP ${response.status}`)
      }
      try {
        text = await readCappedText(response, MAX_RESPONSE_BYTES)
      } catch (error) {
        const reason = controller.signal.aborted ? '请求超时' : describeError(error)
        throw new ScrutinyError('source_unavailable', `${context} 读取响应失败：${reason}`, { cause: error })
      }
    } finally {
      clearTimeout(timer)
    }
    try {
      return JSON.parse(text) as T
    } catch (error) {
      throw new ScrutinyError('source_unavailable', `${context} 解码失败：${describeError(error)}`, { cause: error })
    }
  }
}

function isStorageDuration(value: string): value is StorageDuration {
  return (STORAGE_DURATIONS as readonly string[]).includes(value)
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function readCappedText(response: Response, limit: number): Promise<string> {
  if (response.body === null) return ''
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > limit) {
      await reader.cancel().catch(() => {})
      throw new Error(`上游响应超过 ${limit} 字节`)
    }
    text += decoder.decode(value, { stream: true })
  }
  return text + decoder.decode()
}

function parseOptionalTime(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null
  if (typeof value !== 'string') return null
  const parsed = parseInstant(value)
  return parsed === null ? null : formatInstant(parsed)
}

function stringOrNull(value: unknown, context: string, field: string): string | null {
  if (value === null || value === undefined) return null
  if (typeof value !== 'string') throw decodeError(context, `${field} 必须是字符串`)
  return value
}

function parseTemperatureHistory(value: unknown, context: string, id: string): TemperaturePoint[] {
  if (value === null || value === undefined) return []
  if (!Array.isArray(value)) throw decodeError(context, `data.temp_history.${id} 必须是数组`)
  return value.map((item) => {
    const record = asRecord(item, context, `data.temp_history.${id}[]`)
    const date = record.date
    let instant: bigint
    if (date === null || date === undefined) {
      instant = GO_ZERO_INSTANT
    } else if (typeof date === 'string') {
      const parsed = parseInstant(date)
      if (parsed === null) throw decodeError(context, `data.temp_history.${id} 时间不是 RFC3339`)
      instant = parsed
    } else {
      throw decodeError(context, `data.temp_history.${id} 时间必须是字符串`)
    }
    return { date: formatInstant(instant), temp: integerOr(record.temp, 0, context, `data.temp_history.${id}.temp`) }
  })
}

function parseSnapshotDate(value: unknown, context: string): bigint | null {
  if (value === null || value === undefined) return null
  if (typeof value !== 'string') throw decodeError(context, 'smart_results[].date 必须是字符串')
  const parsed = parseInstant(value)
  if (parsed === null) throw decodeError(context, 'smart_results[].date 不是 RFC3339')
  return parsed
}

function attributeNumber(
  attrs: unknown,
  key: string,
  field: 'value' | 'raw_value',
  context: string
): number | null {
  if (attrs === null || attrs === undefined) return null
  if (typeof attrs !== 'object' || Array.isArray(attrs)) throw decodeError(context, 'attrs 必须是对象')
  const attribute = (attrs as Record<string, unknown>)[key]
  if (attribute === null || attribute === undefined) return null
  const record = asRecord(attribute, context, `attrs.${key}`)
  return numberOrNull(record[field], context, `attrs.${key}.${field}`)
}

// ---------------------------------------------------------------------------
// 查询（query.go 的逐条移植）
// ---------------------------------------------------------------------------

function queryDevice(detail: RawDeviceDetail, request: StorageReadRequest, now: bigint): ScrutinyReadResult {
  const query = normalizeDeviceQuery(request, now)
  const matched = detail.snapshots
    .filter(
      (snapshot) =>
        snapshot.date >= query.start &&
        snapshot.date <= query.end &&
        matchesDeviceRanges(snapshot, query.ranges)
    )
    .sort((left, right) => (left.date < right.date ? -1 : left.date > right.date ? 1 : 0))

  const result: ScrutinyReadResult = {
    source: detail.source,
    id: detail.id,
    mode: query.mode,
    start: formatInstant(query.start),
    end: formatInstant(query.end),
    fields: [...query.fields],
    ranges: query.ranges,
    matchedCount: matched.length,
    returnedCount: 0,
    truncated: false,
    dataStart: null,
    dataEnd: null,
    generatedAt: formatInstant(now)
  }
  if (detail.logicalBlockSize > 0) result.logicalBlockSize = detail.logicalBlockSize
  if (matched.length > 0) {
    result.dataStart = formatInstant(matched[0].date)
    result.dataEnd = formatInstant(matched[matched.length - 1].date)
  }
  if (query.mode === 'summary') {
    result.bucket = query.bucket
    result.summaries = summarizeDevice(matched, query.fields, BUCKET_NANOS[query.bucket])
    result.returnedCount = result.summaries.length
    return result
  }

  let ordered = matched
  if (query.order === 'desc') ordered = [...matched].reverse()
  if (ordered.length > query.limit) {
    ordered = ordered.slice(0, query.limit)
    result.truncated = true
  }
  result.samples = ordered.map((snapshot) => {
    const values: Record<string, number | null> = {}
    for (const field of query.fields) values[field] = snapshotValue(snapshot, field)
    return { date: formatInstant(snapshot.date), values }
  })
  result.returnedCount = result.samples.length
  return result
}

function normalizeDeviceQuery(request: StorageReadRequest, now: bigint): NormalizedDeviceQuery {
  const mode = request.mode ?? 'summary'
  if (mode !== 'summary' && mode !== 'raw') {
    throw new ScrutinyError('invalid_query', 'mode 必须是 summary 或 raw')
  }
  const start = parseQueryInstant(request.start, 'start')
  const end = parseQueryInstant(request.end, 'end')
  const window = end - start
  if (window < 0n || window > BigInt(MAX_QUERY_WINDOW_MS) * 1_000_000n || end > now + 60_000_000_000n) {
    throw new ScrutinyError('invalid_query', '时间范围必须有序、不在未来且不超过 365 天')
  }
  if (request.fields !== undefined && request.fields !== null && !Array.isArray(request.fields)) {
    throw new ScrutinyError('invalid_query', 'fields 必须是数组')
  }
  const fields: ScrutinyField[] = request.fields === undefined || request.fields === null ? [...DEVICE_FIELDS] : [...(request.fields as ScrutinyField[])]
  const seen = new Set<string>()
  for (const field of fields) {
    if (!isDeviceField(field) || seen.has(field)) {
      throw new ScrutinyError('invalid_query', `字段无效或重复："${String(field)}"`)
    }
    seen.add(field)
  }
  if (
    request.ranges !== undefined &&
    request.ranges !== null &&
    (typeof request.ranges !== 'object' || Array.isArray(request.ranges))
  ) {
    throw new ScrutinyError('invalid_query', 'ranges 必须是对象')
  }
  const ranges: Record<string, NumberRange> = {}
  for (const [field, rawRange] of Object.entries(request.ranges ?? {})) {
    if (!isDeviceField(field)) throw new ScrutinyError('invalid_query', `范围字段无效："${field}"`)
    const range = normalizeRange(rawRange, field)
    ranges[field] = range
  }
  let bucket = request.bucket ?? 'auto'
  if (bucket === 'auto') bucket = automaticBucket(window)
  if (bucket !== '1h' && bucket !== '1d' && bucket !== '1w') {
    throw new ScrutinyError('invalid_query', 'bucket 必须是 auto、1h、1d 或 1w')
  }
  const order = request.order ?? 'asc'
  if (order !== 'asc' && order !== 'desc') {
    throw new ScrutinyError('invalid_query', 'order 必须是 asc 或 desc')
  }
  const limit = request.limit ?? DEFAULT_READ_LIMIT
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_READ_LIMIT) {
    throw new ScrutinyError('invalid_query', `limit 必须在 1 到 ${MAX_READ_LIMIT} 之间`)
  }
  return { mode, start, end, fields, ranges, bucket, order, limit }
}

function parseQueryInstant(value: string, field: string): bigint {
  if (typeof value !== 'string') throw new ScrutinyError('invalid_query', `${field} 必须是 RFC3339`)
  const parsed = parseInstant(value)
  if (parsed === null) throw new ScrutinyError('invalid_query', `${field} 必须是 RFC3339`)
  return parsed
}

function normalizeRange(value: NumberRange | null | undefined, field: string): NumberRange {
  const range: NumberRange = {}
  if (value === null || value === undefined) return range
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new ScrutinyError('invalid_query', `字段 ${field} 的范围无效`)
  }
  const min = normalizeRangeBound(value.min, field)
  const max = normalizeRangeBound(value.max, field)
  if (min !== undefined && max !== undefined && min > max) {
    throw new ScrutinyError('invalid_query', `字段 ${field} 的 min 大于 max`)
  }
  if (min !== undefined) range.min = min
  if (max !== undefined) range.max = max
  return range
}

function normalizeRangeBound(value: number | null | undefined, field: string): number | undefined {
  if (value === null || value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ScrutinyError('invalid_query', `字段 ${field} 的范围值无效`)
  }
  return value
}

function isDeviceField(value: string): value is ScrutinyField {
  return (DEVICE_FIELDS as readonly string[]).includes(value)
}

function automaticBucket(window: bigint): Exclude<ReadBucket, 'auto'> {
  const day = 86_400_000_000_000n
  if (window <= 7n * day) return '1h'
  if (window <= 90n * day) return '1d'
  return '1w'
}

function matchesDeviceRanges(snapshot: RawSnapshot, ranges: Record<string, NumberRange>): boolean {
  for (const [field, range] of Object.entries(ranges)) {
    const value = snapshotValue(snapshot, field as ScrutinyField)
    if (value === null) return false
    if (range.min !== undefined && value < range.min) return false
    if (range.max !== undefined && value > range.max) return false
  }
  return true
}

function snapshotValue(snapshot: RawSnapshot, field: ScrutinyField): number | null {
  switch (field) {
    case 'temp':
      return snapshot.temp
    case 'deviceStatus':
      return snapshot.deviceStatus
    case 'powerOnHours':
      return snapshot.powerOnHours
    case 'powerCycleCount':
      return snapshot.powerCycleCount
    case 'dataUnitsRead':
      return snapshot.dataUnitsRead
    case 'dataUnitsWritten':
      return snapshot.dataUnitsWritten
    case 'controllerBusyTime':
      return snapshot.controllerBusyTime
    case 'percentageUsed':
      return snapshot.percentageUsed
    case 'mediaErrors':
      return snapshot.mediaErrors
    case 'unsafeShutdowns':
      return snapshot.unsafeShutdowns
    case 'sectorsRead':
      return snapshot.sectorsRead
    case 'sectorsWritten':
      return snapshot.sectorsWritten
    case 'reallocatedSectors':
      return snapshot.reallocatedSectors
    case 'pendingSectors':
      return snapshot.pendingSectors
    case 'offlineUncorrectable':
      return snapshot.offlineUncorrectable
    case 'crcErrors':
      return snapshot.crcErrors
    case 'commandTimeouts':
      return snapshot.commandTimeouts
  }
}

function summarizeDevice(snapshots: RawSnapshot[], fields: ScrutinyField[], bucket: bigint): ScrutinyFieldSummary[] {
  return fields.map((field) => {
    const points: DatedValue[] = []
    let missing = 0
    for (const snapshot of snapshots) {
      const value = snapshotValue(snapshot, field)
      if (value === null) {
        missing += 1
        continue
      }
      points.push({ date: snapshot.date, value })
    }
    return summarizeValues(field, points, missing, bucket, CUMULATIVE_FIELDS.has(field))
  })
}

function summarizeValues(
  field: ScrutinyField,
  points: DatedValue[],
  missing: number,
  bucket: bigint,
  countRegressions: boolean
): ScrutinyFieldSummary {
  const summary: ScrutinyFieldSummary = {
    field,
    first: null,
    last: null,
    delta: null,
    min: null,
    max: null,
    avg: null,
    validCount: points.length,
    missingCount: missing,
    regressions: 0,
    buckets: [],
    evidence: []
  }
  if (points.length === 0) return summary
  const first = points[0].value
  const last = points[points.length - 1].value
  let minimum = first
  let maximum = first
  let minIndex = 0
  let maxIndex = 0
  let total = 0
  for (let index = 0; index < points.length; index += 1) {
    const point = points[index]
    total += point.value
    if (point.value < minimum) {
      minimum = point.value
      minIndex = index
    }
    if (point.value > maximum) {
      maximum = point.value
      maxIndex = index
    }
    if (countRegressions && index > 0 && point.value < points[index - 1].value) summary.regressions += 1
  }
  summary.first = first
  summary.last = last
  summary.delta = last - first
  summary.min = minimum
  summary.max = maximum
  summary.avg = total / points.length
  summary.buckets = buildBuckets(points, bucket)
  const seen = new Set<number>()
  const evidence: Array<{ date: string; value: number }> = []
  for (const index of [0, minIndex, maxIndex, points.length - 1]) {
    if (seen.has(index)) continue
    seen.add(index)
    evidence.push({ date: formatInstant(points[index].date), value: points[index].value })
  }
  evidence.sort((left, right) => (left.date < right.date ? -1 : left.date > right.date ? 1 : 0))
  summary.evidence = evidence
  return summary
}

interface BucketAggregate {
  start: bigint
  first: number
  last: number
  min: number
  max: number
  total: number
  count: number
}

function buildBuckets(
  points: DatedValue[],
  bucket: bigint
): Array<{ start: string; end: string; first: number; last: number; min: number; max: number; avg: number; count: number }> {
  if (points.length === 0) return []
  const groups = new Map<bigint, BucketAggregate>()
  for (const point of points) {
    const key = point.date / NANOS_PER_SECOND / (bucket / NANOS_PER_SECOND)
    let item = groups.get(key)
    if (item === undefined) {
      item = { start: key * bucket, first: point.value, last: point.value, min: point.value, max: point.value, total: 0, count: 0 }
      groups.set(key, item)
    }
    item.last = point.value
    item.total += point.value
    item.count += 1
    if (point.value < item.min) item.min = point.value
    if (point.value > item.max) item.max = point.value
  }
  return [...groups.keys()]
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
    .map((key) => {
      const item = groups.get(key) as BucketAggregate
      return {
        start: formatInstant(item.start),
        end: formatInstant(item.start + bucket),
        first: item.first,
        last: item.last,
        min: item.min,
        max: item.max,
        avg: item.total / item.count,
        count: item.count
      }
    })
}

function presentSnapshot(snapshot: RawSnapshot): ScrutinySnapshot {
  return {
    date: formatInstant(snapshot.date),
    temp: snapshot.temp,
    deviceStatus: snapshot.deviceStatus,
    powerOnHours: snapshot.powerOnHours,
    powerCycleCount: snapshot.powerCycleCount,
    dataUnitsRead: snapshot.dataUnitsRead,
    dataUnitsWritten: snapshot.dataUnitsWritten,
    controllerBusyTime: snapshot.controllerBusyTime,
    percentageUsed: snapshot.percentageUsed,
    mediaErrors: snapshot.mediaErrors,
    unsafeShutdowns: snapshot.unsafeShutdowns,
    sectorsRead: snapshot.sectorsRead,
    sectorsWritten: snapshot.sectorsWritten,
    reallocatedSectors: snapshot.reallocatedSectors,
    pendingSectors: snapshot.pendingSectors,
    offlineUncorrectable: snapshot.offlineUncorrectable,
    crcErrors: snapshot.crcErrors,
    commandTimeouts: snapshot.commandTimeouts
  }
}

// ---------------------------------------------------------------------------
// 上游响应结构（只声明用到的字段，未声明字段按 Go 行为忽略）
// ---------------------------------------------------------------------------

interface SummaryResponse {
  success?: boolean
  data?: { summary?: unknown }
}

interface TemperatureResponse {
  success?: boolean
  data?: { temp_history?: unknown }
}

interface DetailsResponse {
  success?: boolean
  data?: { smart_results?: unknown }
}
