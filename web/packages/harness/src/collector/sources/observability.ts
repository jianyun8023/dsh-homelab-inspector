/**
 * Prometheus / Loki 只读查询客户端，对应 Go `internal/observability`（client.go）。
 *
 * 语义与 Go 保持一致：
 * - selector 必须是 inventory 已登记的显式标签；labels 只能补充，不能覆盖 selector。
 * - metric 名只允许单指标名，禁止任意 PromQL/LogQL；查询语句由本模块生成。
 * - 时间范围、step、bucket、limit 上限照搬：metrics 最长 365 天、step 至少 15s、
 *   每序列最多 5,000 点；logs trend 最长 30 天、raw 最长 6 小时、最多 200 行。
 * - `warnings`、`truncated`、`complete` 原样透传：trend 只有无截断且无 warning 才 complete，
 *   raw 永远不 complete（`limit` 命中即可能被截断）。
 * - 上游错误分类：invalid / unconfigured（503 语义）/ query / timeout / upstream / unavailable。
 *
 * HTTP 使用全局 fetch，单次查询超时 10s，上游响应上限 2 MiB；请求体上限 16 KiB
 * 由 `decodeReadRequest` 校验（对应 Go API 层 `MaxRequestBytes`）。
 */
import type {
  LogsReadRequest,
  LogsReadResult,
  MetricPoint,
  MetricSummary,
  MetricsReadRequest,
  MetricsReadResult,
  NumberRange,
  ReadMode
} from '../../types.js'

/** 请求体上限，对应 Go `MaxRequestBytes`（API 层 413 语义）。 */
export const MAX_REQUEST_BYTES = 16 * 1024
/** 生成查询上限，对应 Go `MaxQueryBytes`。 */
export const MAX_QUERY_BYTES = 8 * 1024
/** 单次上游查询超时，对应 Go `QueryTimeout`。 */
export const QUERY_TIMEOUT_MS = 10_000
export const MAX_METRICS_WINDOW_MS = 365 * 24 * 60 * 60 * 1000
export const MIN_METRICS_STEP_MS = 15_000
export const MAX_METRIC_SERIES = 20
export const MAX_METRIC_POINTS = 5000
export const MAX_LOG_TREND_WINDOW_MS = 30 * 24 * 60 * 60 * 1000
export const MAX_LOG_RAW_WINDOW_MS = 6 * 60 * 60 * 1000
export const MAX_LOG_LINES = 200
export const MAX_LOG_LINE_BYTES = 2 * 1024
export const MAX_LOG_RESULT_BYTES = 128 * 1024
export const MAX_UPSTREAM_BYTES = 2 * 1024 * 1024
export const DEFAULT_READ_LIMIT = 200
export const MAX_READ_LIMIT = 500

const MAX_METRICS_WINDOW_NANOS = BigInt(MAX_METRICS_WINDOW_MS) * 1_000_000n
const MAX_LOG_TREND_WINDOW_NANOS = BigInt(MAX_LOG_TREND_WINDOW_MS) * 1_000_000n
const MAX_LOG_RAW_WINDOW_NANOS = BigInt(MAX_LOG_RAW_WINDOW_MS) * 1_000_000n
const MIN_METRICS_STEP_NANOS = BigInt(MIN_METRICS_STEP_MS) * 1_000_000n
const NANOS_PER_SECOND = 1_000_000_000n
const NANOS_PER_MINUTE = 60n * NANOS_PER_SECOND
const NANOS_PER_HOUR = 60n * NANOS_PER_MINUTE
const NANOS_PER_DAY = 24n * NANOS_PER_HOUR

const METRIC_NAME_PATTERN = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/
const LABEL_NAME_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/
const RFC3339_PATTERN = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?([Zz]|[+-]\d{2}:\d{2})$/

/** 错误分类供引擎映射到 API 状态码（见 `observabilityStatus`）。 */
export type ObservabilityErrorKind = 'invalid' | 'unconfigured' | 'query' | 'timeout' | 'upstream' | 'unavailable'

export class ObservabilityError extends Error {
  constructor(
    readonly kind: ObservabilityErrorKind,
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options)
    this.name = 'ObservabilityError'
  }
}

/** 与 Go API 层 `writeObservabilityError` 的状态码映射一致。 */
export function observabilityStatus(kind: ObservabilityErrorKind): number {
  switch (kind) {
    case 'invalid':
      return 400
    case 'unconfigured':
      return 503
    case 'query':
      return 422
    case 'timeout':
      return 504
    default:
      return 502
  }
}

export interface ObservabilityConfig {
  prometheusUrl?: string
  prometheusBearerToken?: string
  lokiUrl?: string
  lokiBearerToken?: string
  lokiTenantId?: string
}

export interface ObservabilityClientOptions {
  timeoutMs?: number
  now?: () => Date
}

interface RawMetricSeries {
  labels: Record<string, string>
  points: MetricPoint[]
}

interface NormalizedMetricsRead {
  start: bigint
  end: bigint
  step: bigint
  bucket: bigint
  mode: ReadMode
  transform: 'raw' | 'rate' | 'increase'
  order: 'asc' | 'desc'
  query: string
  limit: number
}

interface NormalizedLogsRead {
  start: bigint
  end: bigint
  bucket: bigint
  mode: 'trend' | 'raw'
  direction: 'forward' | 'backward'
  query: string
  limit: number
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

// ---------------------------------------------------------------------------
// RFC3339Nano 与 Go duration 处理
// ---------------------------------------------------------------------------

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

const DURATION_UNITS: Record<string, bigint> = {
  ns: 1n,
  us: 1_000n,
  'µs': 1_000n,
  'μs': 1_000n,
  ms: 1_000_000n,
  s: NANOS_PER_SECOND,
  m: NANOS_PER_MINUTE,
  h: NANOS_PER_HOUR
}

const DURATION_PATTERN = /(\d+(?:\.\d*)?|\.\d+)(ns|us|µs|μs|ms|s|m|h)/g
const MAX_DURATION_NANOS = 9_223_372_036_854_775_807n

/** 解析 Go `time.ParseDuration` 支持的格式（`5m`、`1h30m`、`15.5s`、`0`）。 */
function parseGoDuration(raw: string): bigint | null {
  if (raw === '0') return 0n
  if (raw === '' || raw === '+' || raw === '-') return null
  let sign = 1n
  let rest = raw
  if (rest[0] === '+' || rest[0] === '-') {
    if (rest[0] === '-') sign = -1n
    rest = rest.slice(1)
  }
  if (rest === '') return null
  let total = 0n
  let matched = false
  let index = 0
  while (index < rest.length) {
    DURATION_PATTERN.lastIndex = index
    const match = DURATION_PATTERN.exec(rest)
    if (!match || match.index !== index) return null
    total += durationSegment(match[1], match[2])
    matched = true
    index = DURATION_PATTERN.lastIndex
  }
  if (!matched) return null
  const signed = sign * total
  if (signed > MAX_DURATION_NANOS || signed < -MAX_DURATION_NANOS) return null
  return signed
}

function durationSegment(numberText: string, unit: string): bigint {
  const unitNanos = DURATION_UNITS[unit]
  const [wholeText, fractionText = ''] = numberText.split('.')
  let value = BigInt(wholeText === '' ? '0' : wholeText) * unitNanos
  if (fractionText !== '') {
    const scale = 10n ** BigInt(fractionText.length)
    value += (BigInt(fractionText) * unitNanos) / scale
  }
  return value
}

/** 复刻 Go `time.Duration.String()`，用于结果里的 `step`/`bucket` 与查询语句。 */
function formatGoDuration(nanos: bigint): string {
  const negative = nanos < 0n
  const value = negative ? -nanos : nanos
  if (value === 0n) return '0s'
  let body: string
  if (value < NANOS_PER_SECOND) {
    let unit: bigint
    let suffix: string
    let precision: number
    if (value < 1_000n) {
      unit = 1n
      suffix = 'ns'
      precision = 0
    } else if (value < 1_000_000n) {
      unit = 1_000n
      suffix = 'µs'
      precision = 3
    } else {
      unit = 1_000_000n
      suffix = 'ms'
      precision = 6
    }
    body = `${formatScaled(value, unit, precision)}${suffix}`
  } else {
    const totalSeconds = value / NANOS_PER_SECOND
    const fraction = value % NANOS_PER_SECOND
    const hours = totalSeconds / 3600n
    const minutes = (totalSeconds % 3600n) / 60n
    const seconds = totalSeconds % 60n
    const secondsText =
      fraction === 0n
        ? `${seconds}`
        : `${seconds}.${fraction.toString().padStart(9, '0').replace(/0+$/, '')}`
    if (hours > 0n) body = `${hours}h${minutes}m${secondsText}s`
    else if (minutes > 0n) body = `${minutes}m${secondsText}s`
    else body = `${secondsText}s`
  }
  return negative ? `-${body}` : body
}

function formatScaled(value: bigint, unit: bigint, precision: number): string {
  const whole = value / unit
  const remainder = value % unit
  if (precision === 0 || remainder === 0n) return `${whole}`
  const scale = 10n ** BigInt(precision)
  const digits = ((remainder * scale) / unit).toString().padStart(precision, '0').replace(/0+$/, '')
  return digits === '' ? `${whole}` : `${whole}.${digits}`
}

/** 复刻 Go `strconv.FormatFloat(seconds, 'f', -1, 64)`。 */
function formatSeconds(nanos: bigint): string {
  return String(Number(nanos) / 1e9)
}

// ---------------------------------------------------------------------------
// 客户端
// ---------------------------------------------------------------------------

export class ObservabilityClient {
  private readonly fetchImpl: (input: string, init: RequestInit) => Promise<Response>
  private readonly timeoutMs: number
  private readonly now: () => Date

  constructor(
    private readonly config: ObservabilityConfig = {},
    options: ObservabilityClientOptions = {}
  ) {
    this.fetchImpl = (input, init) => globalThis.fetch(input, init)
    this.timeoutMs = options.timeoutMs ?? QUERY_TIMEOUT_MS
    this.now = options.now ?? (() => new Date())
  }

  private nowInstant(): bigint {
    return BigInt(this.now().getTime()) * 1_000_000n
  }

  /** 类型化指标查询；对应 Go `Client.MetricsRead`。 */
  async metricsRead(request: MetricsReadRequest): Promise<MetricsReadResult> {
    const normalized = normalizeMetricsRead(request, this.nowInstant())
    const baseUrl = sourceUrl(this.config.prometheusUrl, 'prometheus')
    const { data, warnings } = await this.query(
      baseUrl,
      '/api/v1/query_range',
      {
        query: normalized.query,
        start: formatInstant(normalized.start),
        end: formatInstant(normalized.end),
        step: formatSeconds(normalized.step)
      },
      this.config.prometheusBearerToken ?? '',
      ''
    )
    const parsed = parseMetricMatrix(data, MAX_METRIC_SERIES, MAX_METRIC_POINTS)
    if (normalized.mode === 'raw' && parsed.truncated) {
      throw new ObservabilityError(
        'invalid',
        'raw 指标查询超过 20 个序列或 5,000 个点，请缩小标签或增大 step'
      )
    }
    const result: MetricsReadResult = {
      source: 'prometheus',
      target: request.target,
      selector: request.selector ?? {},
      mode: normalized.mode,
      query: normalized.query,
      start: formatInstant(normalized.start),
      end: formatInstant(normalized.end),
      step: formatGoDuration(normalized.step),
      range: numberRange(request.min, request.max),
      matchedCount: 0,
      returnedCount: 0,
      series: [],
      warnings,
      truncated: parsed.truncated,
      queriedAt: formatInstant(this.nowInstant())
    }
    if (normalized.mode === 'summary') result.bucket = formatGoDuration(normalized.bucket)

    let remaining = normalized.limit
    for (const item of parsed.series) {
      const filtered = filterMetricPoints(item.points, request.min, request.max)
      result.matchedCount += filtered.length
      if (normalized.mode === 'summary') {
        result.series.push({ labels: item.labels, summary: summarizeMetric(filtered, normalized.bucket) })
        continue
      }
      if (remaining <= 0) {
        if (filtered.length > 0) result.truncated = true
        continue
      }
      const ordered = normalized.order === 'desc' ? [...filtered].reverse() : filtered
      let limited = ordered
      if (limited.length > remaining) {
        limited = limited.slice(0, remaining)
        result.truncated = true
      }
      if (limited.length > 0) result.series.push({ labels: item.labels, samples: limited })
      result.returnedCount += limited.length
      remaining -= limited.length
    }
    if (normalized.mode === 'summary') result.returnedCount = result.series.length
    return result
  }

  /** 类型化日志查询；对应 Go `Client.LogsRead`。 */
  async logsRead(request: LogsReadRequest): Promise<LogsReadResult> {
    const normalized = normalizeLogsRead(request, this.nowInstant())
    const baseUrl = sourceUrl(this.config.lokiUrl, 'loki')
    const params: Record<string, string> = {
      query: normalized.query,
      start: normalized.start.toString(),
      end: normalized.end.toString()
    }
    if (normalized.mode === 'trend') {
      params.step = formatSeconds(normalized.bucket)
    } else {
      params.limit = String(normalized.limit)
      params.direction = normalized.direction
    }
    const { data, warnings } = await this.query(
      baseUrl,
      '/loki/api/v1/query_range',
      params,
      this.config.lokiBearerToken ?? '',
      this.config.lokiTenantId ?? ''
    )
    const result: LogsReadResult = {
      source: 'loki',
      target: request.target,
      selector: request.selector ?? {},
      mode: normalized.mode,
      query: normalized.query,
      start: formatInstant(normalized.start),
      end: formatInstant(normalized.end),
      returnedCount: 0,
      complete: false,
      warnings,
      truncated: false,
      queriedAt: formatInstant(this.nowInstant())
    }
    if (normalized.mode === 'trend') {
      const parsed = parseMetricMatrix(data, MAX_METRIC_SERIES, MAX_METRIC_POINTS)
      result.bucket = formatGoDuration(normalized.bucket)
      result.truncated = parsed.truncated
      result.complete = !parsed.truncated && warnings.length === 0
      result.trend = []
      for (const item of parsed.series) {
        let total = 0
        for (const point of item.points) total += point.value
        result.trend.push({ labels: item.labels, points: item.points, total })
        result.returnedCount += item.points.length
      }
      return result
    }
    const parsed = parseLogStreams(data, normalized.limit)
    result.direction = normalized.direction
    result.entries = parsed.entries
    result.returnedCount = parsed.entries.length
    result.truncated = parsed.truncated || parsed.entries.length >= normalized.limit
    result.complete = false
    return result
  }

  private async query(
    baseUrl: string,
    pathname: string,
    params: Record<string, string>,
    bearer: string,
    tenant: string
  ): Promise<{ data: unknown; warnings: string[] }> {
    const endpoint = `${baseUrl.replace(/\/+$/, '')}${pathname}?${new URLSearchParams(params).toString()}`
    const headers: Record<string, string> = { Accept: 'application/json' }
    if (bearer !== '') headers.Authorization = `Bearer ${bearer}`
    if (tenant !== '') headers['X-Scope-OrgID'] = tenant
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    let raw: string
    let status = 0
    let statusText = ''
    try {
      let response: Response
      try {
        response = await this.fetchImpl(endpoint, { method: 'GET', headers, signal: controller.signal })
      } catch (error) {
        if (controller.signal.aborted) throw new ObservabilityError('timeout', '查询上游超时', { cause: error })
        throw new ObservabilityError('unavailable', `查询上游失败：${describeError(error)}`, { cause: error })
      }
      status = response.status
      statusText = response.statusText
      try {
        raw = await readCappedText(response, MAX_UPSTREAM_BYTES + 1)
      } catch (error) {
        if (error instanceof ResponseTooLargeError) {
          throw new ObservabilityError('upstream', '上游响应超过 2 MiB')
        }
        if (controller.signal.aborted) throw new ObservabilityError('timeout', '查询上游超时', { cause: error })
        throw new ObservabilityError('unavailable', `读取上游响应失败：${describeError(error)}`, { cause: error })
      }
    } finally {
      clearTimeout(timer)
    }
    if (byteLength(raw) > MAX_UPSTREAM_BYTES) {
      throw new ObservabilityError('upstream', '上游响应超过 2 MiB')
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (error) {
      throw new ObservabilityError('upstream', `上游响应不是合法 JSON：${describeError(error)}`, { cause: error })
    }
    const envelope = parseEnvelope(parsed)
    if (status < 200 || status >= 300 || envelope.status !== 'success') {
      const message =
        envelope.error !== ''
          ? envelope.error
          : statusText !== ''
            ? `${status} ${statusText}`
            : `HTTP ${status}`
      let kind: ObservabilityErrorKind = 'unavailable'
      if (status === 400 || status === 422 || envelope.status === 'error') kind = 'query'
      else if (status === 504) kind = 'timeout'
      throw new ObservabilityError(kind, message)
    }
    return { data: envelope.data, warnings: envelope.warnings }
  }
}

interface ResponseEnvelope {
  status: string
  data: unknown
  error: string
  warnings: string[]
}

function parseEnvelope(parsed: unknown): ResponseEnvelope {
  if (parsed === null) return { status: '', data: null, error: '', warnings: [] }
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ObservabilityError('upstream', '上游响应不是 JSON 对象')
  }
  const record = parsed as Record<string, unknown>
  const status = record.status
  if (status !== null && status !== undefined && typeof status !== 'string') {
    throw new ObservabilityError('upstream', '上游响应的 status 必须是字符串')
  }
  const error = record.error
  if (error !== null && error !== undefined && typeof error !== 'string') {
    throw new ObservabilityError('upstream', '上游响应的 error 必须是字符串')
  }
  let warnings: string[] = []
  if (record.warnings !== null && record.warnings !== undefined) {
    if (!Array.isArray(record.warnings)) {
      throw new ObservabilityError('upstream', '上游响应的 warnings 必须是数组')
    }
    warnings = record.warnings.map((warning) => {
      if (typeof warning !== 'string') throw new ObservabilityError('upstream', '上游响应的 warnings 必须是字符串数组')
      return warning
    })
  }
  return {
    status: typeof status === 'string' ? status : '',
    data: record.data ?? null,
    error: typeof error === 'string' ? error : '',
    warnings
  }
}

function sourceUrl(raw: string | undefined, name: 'prometheus' | 'loki'): string {
  const trimmed = raw?.trim() ?? ''
  if (trimmed === '') throw new ObservabilityError('unconfigured', `${name} URL 未配置`)
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new ObservabilityError('invalid', `${name} URL 无效`)
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    parsed.hostname === '' ||
    parsed.username !== '' ||
    parsed.password !== ''
  ) {
    throw new ObservabilityError('invalid', `${name} URL 无效`)
  }
  return parsed.toString().replace(/\/+$/, '')
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

class ResponseTooLargeError extends Error {}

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
      throw new ResponseTooLargeError(`上游响应超过 ${limit} 字节`)
    }
    text += decoder.decode(value, { stream: true })
  }
  return text + decoder.decode()
}

function invalid(message: string): ObservabilityError {
  return new ObservabilityError('invalid', message)
}

// ---------------------------------------------------------------------------
// 查询参数规范化（normalize*.go 的逐条移植）
// ---------------------------------------------------------------------------

function normalizeMetricsRead(request: MetricsReadRequest, now: bigint): NormalizedMetricsRead {
  if (typeof request.target !== 'string') throw invalid('target 必须是字符串')
  if (typeof request.metric !== 'string' || !METRIC_NAME_PATTERN.test(request.metric)) {
    throw invalid('metric 名称无效')
  }
  validateLabels(request.selector, request.labels)
  const { start, end } = parseRange(request.start, request.end, now, MAX_METRICS_WINDOW_NANOS)
  const mode = request.mode ?? 'summary'
  if (mode !== 'summary' && mode !== 'raw') throw invalid('mode 必须是 summary 或 raw')
  const transform = request.transform ?? 'raw'
  if (transform !== 'raw' && transform !== 'rate' && transform !== 'increase') {
    throw invalid('transform 必须是 raw、rate 或 increase')
  }
  let lookback = 5n * NANOS_PER_MINUTE
  if (request.lookback !== undefined && request.lookback !== null && request.lookback !== '') {
    if (typeof request.lookback !== 'string') throw invalid('lookback 必须在 1m 到 24h 之间')
    const parsed = parseGoDuration(request.lookback)
    if (parsed === null || parsed < NANOS_PER_MINUTE || parsed > NANOS_PER_DAY) {
      throw invalid('lookback 必须在 1m 到 24h 之间')
    }
    lookback = parsed
  }
  let step = automaticStep(end - start)
  if (request.step !== undefined && request.step !== null && request.step !== '') {
    if (typeof request.step !== 'string') throw invalid('step 至少 15s')
    const parsed = parseGoDuration(request.step)
    if (parsed === null || parsed < MIN_METRICS_STEP_NANOS) throw invalid('step 至少 15s')
    step = parsed
  }
  if (Number((end - start) / step) + 1 > MAX_METRIC_POINTS) {
    throw invalid('step 会导致每个序列超过 5,000 个点')
  }
  const bucket = normalizeBucket(request.bucket, end - start)
  validateNumberField(request.min, 'min')
  validateNumberField(request.max, 'max')
  if (request.min !== null && request.min !== undefined && request.max !== null && request.max !== undefined) {
    if (request.min > request.max) throw invalid('min 不得大于 max')
  }
  const limit = request.limit ?? DEFAULT_READ_LIMIT
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_READ_LIMIT) {
    throw invalid('limit 必须在 1 到 500 之间')
  }
  const order = request.order ?? 'asc'
  if (order !== 'asc' && order !== 'desc') throw invalid('order 必须是 asc 或 desc')
  const selector = buildSelector(request.metric, request.selector as unknown, request.labels as unknown)
  const query = transform === 'raw' ? selector : `${transform}(${selector}[${formatGoDuration(lookback)}])`
  if (byteLength(query) > MAX_QUERY_BYTES) throw invalid('生成的查询超过 8 KiB')
  return { start, end, step, bucket, mode, transform, order, query, limit }
}

function validateNumberField(value: unknown, field: string): void {
  if (value === null || value === undefined) return
  if (typeof value !== 'number' || !Number.isFinite(value)) throw invalid(`${field} 必须是数字`)
}

function normalizeLogsRead(request: LogsReadRequest, now: bigint): NormalizedLogsRead {
  if (typeof request.target !== 'string') throw invalid('target 必须是字符串')
  validateLabels(request.selector, request.labels)
  const mode = request.mode ?? 'trend'
  if (mode !== 'trend' && mode !== 'raw') throw invalid('mode 必须是 trend 或 raw')
  const window = mode === 'raw' ? MAX_LOG_RAW_WINDOW_NANOS : MAX_LOG_TREND_WINDOW_NANOS
  const { start, end } = parseRange(request.start, request.end, now, window)
  if (request.regex !== undefined && request.regex !== null && request.regex !== '') {
    if (typeof request.regex !== 'string' || !isValidRegex(request.regex)) throw invalid('regex 无效')
  }
  if (request.contains !== undefined && request.contains !== null && request.contains !== '' && typeof request.contains !== 'string') {
    throw invalid('contains 必须是字符串')
  }
  const groupBy = request.groupBy ?? []
  if (!Array.isArray(groupBy)) throw invalid('groupBy 必须是数组')
  if (groupBy.length > 3) throw invalid('groupBy 最多 3 个标签')
  const seen = new Set<string>()
  for (const label of groupBy) {
    if (typeof label !== 'string' || !LABEL_NAME_PATTERN.test(label) || seen.has(label)) {
      throw invalid('groupBy 包含无效或重复标签')
    }
    seen.add(label)
  }
  const bucket = normalizeBucket(request.bucket, end - start)
  const limit = request.limit ?? 50
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LOG_LINES) {
    throw invalid('limit 必须在 1 到 200 之间')
  }
  const direction = request.direction ?? 'backward'
  if (direction !== 'forward' && direction !== 'backward') {
    throw invalid('direction 必须是 forward 或 backward')
  }
  let stream = buildSelector('', request.selector as unknown, request.labels as unknown)
  if (request.contains !== undefined && request.contains !== null && request.contains !== '') {
    stream += ` |= ${quote(request.contains as string)}`
  }
  if (request.regex !== undefined && request.regex !== null && request.regex !== '') {
    stream += ` |~ ${quote(request.regex as string)}`
  }
  let query = stream
  if (mode === 'trend') {
    const group = groupBy.length > 0 ? ` by (${groupBy.join(',')})` : ''
    query = `sum${group} (count_over_time(${stream}[${formatGoDuration(bucket)}]))`
  }
  if (byteLength(query) > MAX_QUERY_BYTES) throw invalid('生成的查询超过 8 KiB')
  return { start, end, bucket, mode, direction, query, limit }
}

function validateLabels(selector: unknown, extra: unknown): void {
  const base = asLabelMap(selector, 'selector')
  const labels = asLabelMap(extra, 'labels')
  if (Object.keys(base).length === 0) throw invalid('selector 不能为空')
  if (Object.keys(base).length + Object.keys(labels).length > 20) throw invalid('标签过多（最多 20 个）')
  for (const key of Object.keys(base)) {
    if (!LABEL_NAME_PATTERN.test(key)) throw invalid('selector 标签名无效')
  }
  for (const key of Object.keys(labels)) {
    if (!LABEL_NAME_PATTERN.test(key)) throw invalid('标签名无效')
    if (Object.hasOwn(base, key)) throw invalid('labels 不得覆盖已登记的 selector')
  }
}

function asLabelMap(value: unknown, field: string): Record<string, string> {
  if (value === null || value === undefined) return {}
  if (typeof value !== 'object' || Array.isArray(value)) throw invalid(`${field} 必须是标签对象`)
  const result: Record<string, string> = {}
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (item === null || item === undefined) {
      result[key] = ''
      continue
    }
    if (typeof item !== 'string') throw invalid(`${field} 的标签值必须是字符串`)
    result[key] = item
  }
  return result
}

function buildSelector(metric: string, selector: unknown, extra: unknown): string {
  const labels: Record<string, string> = {}
  for (const [key, value] of Object.entries(asLabelMap(selector, 'selector'))) labels[key] = value
  for (const [key, value] of Object.entries(asLabelMap(extra, 'labels'))) labels[key] = value
  const parts = Object.keys(labels)
    .sort()
    .map((key) => `${key}=${quote(labels[key])}`)
  return `${metric}{${parts.join(',')}}`
}

/** Go `strconv.Quote` 的近似实现：标签值/文本条件统一用双引号包裹。 */
function quote(value: string): string {
  return JSON.stringify(value)
}

function isValidRegex(raw: string): boolean {
  try {
    new RegExp(raw)
    return true
  } catch {
    // RE2 允许内联标志（如 (?i)），JS 只允许在开头用标志组；去掉前置标志组后重试。
    const stripped = raw.replace(/^(?:\(\?[imsU]+\))+/, '')
    if (stripped === raw) return false
    try {
      new RegExp(stripped)
      return true
    } catch {
      return false
    }
  }
}

function parseRange(rawStart: string, rawEnd: string, now: bigint, maximum: bigint): { start: bigint; end: bigint } {
  const start = typeof rawStart === 'string' ? parseInstant(rawStart) : null
  if (start === null) throw invalid('start 必须是 RFC3339')
  const end = typeof rawEnd === 'string' ? parseInstant(rawEnd) : null
  if (end === null) throw invalid('end 必须是 RFC3339')
  const window = end - start
  if (window < 0n || window > maximum || end > now + 60n * NANOS_PER_SECOND) {
    throw invalid(`时间范围必须有序、不在未来且不超过 ${formatGoDuration(maximum)}`)
  }
  return { start, end }
}

function normalizeBucket(raw: string | undefined, window: bigint): bigint {
  if (raw === undefined || raw === null || raw === '' || raw === 'auto') {
    if (window <= 7n * NANOS_PER_DAY) return NANOS_PER_HOUR
    if (window <= 90n * NANOS_PER_DAY) return NANOS_PER_DAY
    return 7n * NANOS_PER_DAY
  }
  switch (raw) {
    case '1h':
      return NANOS_PER_HOUR
    case '1d':
      return NANOS_PER_DAY
    case '1w':
      return 7n * NANOS_PER_DAY
    default:
      throw invalid('bucket 必须是 auto、1h、1d 或 1w')
  }
}

function automaticStep(window: bigint): bigint {
  const divisor = 2000n * NANOS_PER_SECOND
  let seconds = (window + divisor - 1n) / divisor
  if (seconds * NANOS_PER_SECOND < MIN_METRICS_STEP_NANOS) seconds = 15n
  return seconds * NANOS_PER_SECOND
}

function numberRange(minimum: number | undefined, maximum: number | undefined): NumberRange {
  const range: NumberRange = {}
  if (minimum !== null && minimum !== undefined) range.min = minimum
  if (maximum !== null && maximum !== undefined) range.max = maximum
  return range
}

// ---------------------------------------------------------------------------
// 上游结果解析（Prometheus matrix / Loki streams）
// ---------------------------------------------------------------------------

function parseMetricMatrix(data: unknown, seriesLimit: number, pointLimit: number): { series: RawMetricSeries[]; truncated: boolean } {
  const payload = data === null || data === undefined ? {} : data
  if (typeof payload !== 'object' || Array.isArray(payload)) {
    throw new ObservabilityError('upstream', '上游响应不是 JSON 对象')
  }
  const record = payload as Record<string, unknown>
  const resultType = typeof record.resultType === 'string' ? record.resultType : ''
  if (resultType !== 'matrix') throw new ObservabilityError('upstream', `期望 matrix 结果，实际为 ${resultType}`)
  const rawResult = record.result
  let items: unknown[]
  if (rawResult === null || rawResult === undefined) items = []
  else if (Array.isArray(rawResult)) items = rawResult
  else throw new ObservabilityError('upstream', 'matrix.result 必须是数组')
  let truncated = items.length > seriesLimit
  const series: RawMetricSeries[] = []
  let points = 0
  for (const item of items.slice(0, seriesLimit)) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw new ObservabilityError('upstream', 'matrix.result 元素必须是对象')
    }
    const entry = item as Record<string, unknown>
    const labels = parseStringMap(entry.metric, 'matrix.result[].metric')
    const rawValues = entry.values
    let values: unknown[]
    if (rawValues === null || rawValues === undefined) values = []
    else if (Array.isArray(rawValues)) values = rawValues
    else throw new ObservabilityError('upstream', 'matrix.result[].values 必须是数组')
    const current: RawMetricSeries = { labels, points: [] }
    for (const pair of values) {
      if (!Array.isArray(pair)) throw new ObservabilityError('upstream', 'matrix values 必须是数组')
      if (pair.length < 2) continue
      if (points >= pointLimit) {
        truncated = true
        break
      }
      const timestamp = pair[0]
      const rawValue = pair[1]
      if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) continue
      if (typeof rawValue !== 'string') continue
      const value = Number(rawValue)
      if (rawValue.trim() === '' || !Number.isFinite(value)) continue
      current.points.push({ time: formatInstant(BigInt(Math.trunc(timestamp * 1e9))), value })
      points += 1
    }
    series.push(current)
  }
  return { series, truncated }
}

function parseStringMap(value: unknown, context: string): Record<string, string> {
  if (value === null || value === undefined) return {}
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new ObservabilityError('upstream', `${context} 必须是对象`)
  }
  const result: Record<string, string> = {}
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (item === null || item === undefined) {
      result[key] = ''
      continue
    }
    if (typeof item !== 'string') throw new ObservabilityError('upstream', `${context}.${key} 必须是字符串`)
    result[key] = item
  }
  return result
}

function filterMetricPoints(points: MetricPoint[], minimum: number | undefined, maximum: number | undefined): MetricPoint[] {
  return points.filter((point) => {
    if (minimum !== null && minimum !== undefined && point.value < minimum) return false
    if (maximum !== null && maximum !== undefined && point.value > maximum) return false
    return true
  })
}

function summarizeMetric(points: MetricPoint[], bucket: bigint): MetricSummary {
  const summary: MetricSummary = {
    first: null,
    last: null,
    delta: null,
    min: null,
    max: null,
    avg: null,
    validCount: points.length,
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
    if (index > 0 && point.value < points[index - 1].value) summary.regressions += 1
  }
  summary.first = first
  summary.last = last
  summary.delta = last - first
  summary.min = minimum
  summary.max = maximum
  summary.avg = total / points.length
  summary.buckets = metricBuckets(points, bucket)
  const seen = new Set<number>()
  const evidence: MetricPoint[] = []
  for (const index of [0, minIndex, maxIndex, points.length - 1]) {
    if (seen.has(index)) continue
    seen.add(index)
    evidence.push(points[index])
  }
  evidence.sort((left, right) => (left.time < right.time ? -1 : left.time > right.time ? 1 : 0))
  summary.evidence = evidence
  return summary
}

function metricBuckets(points: MetricPoint[], bucket: bigint): MetricSummary['buckets'] {
  const groups = new Map<bigint, BucketAggregate>()
  for (const point of points) {
    const instant = parseInstant(point.time)
    if (instant === null) continue
    const key = instant / NANOS_PER_SECOND / (bucket / NANOS_PER_SECOND)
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

function parseLogStreams(
  data: unknown,
  limit: number
): { entries: NonNullable<LogsReadResult['entries']>; truncated: boolean } {
  const payload = data === null || data === undefined ? {} : data
  if (typeof payload !== 'object' || Array.isArray(payload)) {
    throw new ObservabilityError('upstream', '上游响应不是 JSON 对象')
  }
  const record = payload as Record<string, unknown>
  const resultType = typeof record.resultType === 'string' ? record.resultType : ''
  if (resultType !== 'streams') throw new ObservabilityError('upstream', `期望 streams 结果，实际为 ${resultType}`)
  const rawResult = record.result
  let items: unknown[]
  if (rawResult === null || rawResult === undefined) items = []
  else if (Array.isArray(rawResult)) items = rawResult
  else throw new ObservabilityError('upstream', 'streams.result 必须是数组')
  const entries: NonNullable<LogsReadResult['entries']> = []
  let truncated = false
  let size = 0
  for (const stream of items) {
    if (stream === null || typeof stream !== 'object' || Array.isArray(stream)) {
      throw new ObservabilityError('upstream', 'streams.result 元素必须是对象')
    }
    const streamRecord = stream as Record<string, unknown>
    const labels = parseStringMap(streamRecord.stream, 'streams.result[].stream')
    const rawValues = streamRecord.values
    let values: unknown[]
    if (rawValues === null || rawValues === undefined) values = []
    else if (Array.isArray(rawValues)) values = rawValues
    else throw new ObservabilityError('upstream', 'streams.result[].values 必须是数组')
    for (const pair of values) {
      if (!Array.isArray(pair)) throw new ObservabilityError('upstream', 'streams values 必须是数组')
      if (pair.length < 2) continue
      if (entries.length >= limit) {
        truncated = true
        break
      }
      if (typeof pair[0] !== 'string' || typeof pair[1] !== 'string') {
        throw new ObservabilityError('upstream', 'streams values 必须是字符串对')
      }
      if (!/^[+-]?\d+$/.test(pair[0])) continue
      const nanoseconds = BigInt(pair[0])
      if (nanoseconds > 9_223_372_036_854_775_807n || nanoseconds < -9_223_372_036_854_775_808n) continue
      const line = truncateUtf8(pair[1], MAX_LOG_LINE_BYTES)
      truncated = truncated || line.cut
      const lineBytes = byteLength(line.value)
      if (size + lineBytes > MAX_LOG_RESULT_BYTES) {
        truncated = true
        break
      }
      size += lineBytes
      entries.push({ time: formatInstant(nanoseconds), labels, line: line.value })
    }
    if (entries.length >= limit || size >= MAX_LOG_RESULT_BYTES) break
  }
  entries.sort((left, right) => (left.time < right.time ? -1 : left.time > right.time ? 1 : 0))
  return { entries, truncated }
}

const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder()

function byteLength(value: string): number {
  return utf8Encoder.encode(value).byteLength
}

/** Go `truncateUTF8`：按字节截断，并回退到完整 UTF-8 边界。 */
function truncateUtf8(value: string, limit: number): { value: string; cut: boolean } {
  const bytes = utf8Encoder.encode(value)
  if (bytes.byteLength <= limit) return { value, cut: false }
  let end = limit
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1
  return { value: utf8Decoder.decode(bytes.subarray(0, end)), cut: true }
}

// ---------------------------------------------------------------------------
// 请求体解码（Go API 层 `decodeObservabilityBody` + `MaxRequestBytes`）
// ---------------------------------------------------------------------------

export type ObservabilityReadKind = 'metrics' | 'logs'

export type ObservabilityRequestErrorCode = 'body_too_large' | 'invalid_json'

export class ObservabilityRequestError extends Error {
  constructor(
    readonly code: ObservabilityRequestErrorCode,
    message: string
  ) {
    super(message)
    this.name = 'ObservabilityRequestError'
  }
}

type RequestFieldKind = 'string' | 'number' | 'string-map' | 'string-list'

const METRICS_REQUEST_FIELDS: Record<string, RequestFieldKind> = {
  target: 'string',
  selector: 'string-map',
  metric: 'string',
  labels: 'string-map',
  transform: 'string',
  lookback: 'string',
  mode: 'string',
  start: 'string',
  end: 'string',
  step: 'string',
  bucket: 'string',
  min: 'number',
  max: 'number',
  limit: 'number',
  order: 'string'
}

const LOGS_REQUEST_FIELDS: Record<string, RequestFieldKind> = {
  target: 'string',
  selector: 'string-map',
  labels: 'string-map',
  contains: 'string',
  regex: 'string',
  groupBy: 'string-list',
  mode: 'string',
  start: 'string',
  end: 'string',
  bucket: 'string',
  limit: 'number',
  direction: 'string'
}

/**
 * 解析并校验可观测性查询请求体：上限 16 KiB、必须是单个 JSON 对象、拒绝未知字段。
 * 对应 Go API 层 `decodeObservabilityBody`（Content-Type 检查由 HTTP 适配层负责）。
 */
export function decodeReadRequest(
  kind: ObservabilityReadKind,
  raw: string | Uint8Array
): MetricsReadRequest | LogsReadRequest {
  const bytes = typeof raw === 'string' ? utf8Encoder.encode(raw) : raw
  if (bytes.byteLength > MAX_REQUEST_BYTES) {
    throw new ObservabilityRequestError('body_too_large', '请求体超过 16 KiB')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(typeof raw === 'string' ? raw : utf8Decoder.decode(raw))
  } catch {
    throw new ObservabilityRequestError('invalid_json', '请求体不是合法 JSON')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ObservabilityRequestError('invalid_json', '请求体必须是 JSON 对象')
  }
  const schema = kind === 'metrics' ? METRICS_REQUEST_FIELDS : LOGS_REQUEST_FIELDS
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    const expected = schema[key]
    if (expected === undefined) {
      throw new ObservabilityRequestError('invalid_json', `请求体包含未知字段：${key}`)
    }
    validateRequestField(key, value, expected)
  }
  return parsed as MetricsReadRequest | LogsReadRequest
}

function validateRequestField(key: string, value: unknown, kind: RequestFieldKind): void {
  if (value === null || value === undefined) return
  switch (kind) {
    case 'string':
      if (typeof value !== 'string') throw new ObservabilityRequestError('invalid_json', `${key} 必须是字符串`)
      return
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new ObservabilityRequestError('invalid_json', `${key} 必须是数字`)
      }
      return
    case 'string-list':
      if (!Array.isArray(value)) throw new ObservabilityRequestError('invalid_json', `${key} 必须是数组`)
      for (const item of value) {
        if (typeof item !== 'string') throw new ObservabilityRequestError('invalid_json', `${key} 必须是字符串数组`)
      }
      return
    case 'string-map':
      if (typeof value !== 'object' || Array.isArray(value)) {
        throw new ObservabilityRequestError('invalid_json', `${key} 必须是对象`)
      }
      for (const [name, item] of Object.entries(value as Record<string, unknown>)) {
        if (item !== null && item !== undefined && typeof item !== 'string') {
          throw new ObservabilityRequestError('invalid_json', `${key}.${name} 必须是字符串`)
        }
      }
      return
  }
}
