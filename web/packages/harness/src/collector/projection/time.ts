/**
 * 投影层时间工具：与 Go `time.Time` / `time.RFC3339Nano` 的展示与比较语义对齐。
 *
 * 库内时间按 UTC ISO 字符串保存（见 `store.ts`）；JS `Date` 只有毫秒精度，而 Go
 * 写入纳秒。为了不在投影时丢精度，这里把时间解析成「毫秒 + 毫秒以下纳秒余量」，
 * 展示时保留原始小数位并裁掉尾零（等价于 `Format(time.RFC3339Nano)`）。
 */

export interface TimeValue {
  /** Unix 毫秒；解析含偏移量的时间戳时已经换算到 UTC。 */
  milliseconds: number
  /** 毫秒以下的纳秒余量（0..999999）。 */
  nanoseconds: number
}

const RFC3339 = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?([Zz]|[+-]\d{2}:\d{2})$/

function invalid(value: string): Error {
  return new Error(`时间戳无效：${JSON.stringify(value)}`)
}

/** 解析 RFC3339 时间戳；格式不符时报错（与 Go `time.Parse` 一致，不静默兜底）。 */
export function parseTime(value: string): TimeValue {
  const match = RFC3339.exec(value)
  if (match === null) throw invalid(value)
  const [, year, month, day, hour, minute, second, fraction = '', zone] = match
  const base = Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
    Number(second)
  )
  if (Number.isNaN(base)) throw invalid(value)
  let offsetMilliseconds = 0
  if (zone !== 'Z' && zone !== 'z') {
    const sign = zone.startsWith('-') ? -1 : 1
    offsetMilliseconds = sign * (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(4, 6))) * 60 * 1000
  }
  const digits = fraction.padEnd(9, '0').slice(0, 9)
  return {
    milliseconds: base - offsetMilliseconds + Number(digits.slice(0, 3)),
    nanoseconds: Number(digits.slice(3))
  }
}

/** `Date` 转 `TimeValue`：毫秒精度，纳秒余量为 0。 */
export function timeFromDate(value: Date): TimeValue {
  return { milliseconds: value.getTime(), nanoseconds: 0 }
}

/** 比较两个时间：a 早于 b 返回负数，相等返回 0。 */
export function compareTime(a: TimeValue, b: TimeValue): number {
  if (a.milliseconds !== b.milliseconds) return a.milliseconds - b.milliseconds
  return a.nanoseconds - b.nanoseconds
}

/** `after - before` 的纳秒差（与 Go `Duration` 一致，整秒内精确）。 */
export function subtractTime(after: TimeValue, before: TimeValue): number {
  return (after.milliseconds - before.milliseconds) * 1_000_000 + (after.nanoseconds - before.nanoseconds)
}

/** 把时间格式化成 Go `RFC3339Nano` 风格的 UTC 字符串（整秒/整毫秒不带小数）。 */
export function formatTimestamp(value: TimeValue): string {
  const iso = new Date(value.milliseconds).toISOString()
  const head = iso.slice(0, 19)
  const nanoseconds = `${iso.slice(20, 23)}${String(value.nanoseconds).padStart(6, '0')}`
  const trimmed = nanoseconds.replace(/0+$/, '')
  return trimmed === '' ? `${head}Z` : `${head}.${trimmed}Z`
}

/** 展示库内时间戳：统一成 UTC 并裁掉尾零，保留纳秒精度。 */
export function formatTimeString(value: string): string {
  const match = RFC3339.exec(value)
  if (match === null) throw invalid(value)
  const [, year, month, day, hour, minute, second, fraction = '', zone] = match
  const trimmed = fraction.replace(/0+$/, '')
  const suffix = trimmed === '' ? '' : `.${trimmed}`
  if (zone === 'Z' || zone === 'z') {
    return `${year}-${month}-${day}T${hour}:${minute}:${second}${suffix}Z`
  }
  return formatTimestamp(parseTime(value))
}

/** 可选时间戳展示：`null` 保持 `null`（Go `formatOptionalTime`）。 */
export function formatOptional(value: string | null | undefined): string | null {
  return value == null ? null : formatTimeString(value)
}

/** 可选 `Date` 展示：`null` 保持 `null`。 */
export function formatOptionalDate(value: Date | null | undefined): string | null {
  return value == null ? null : formatTimestamp(timeFromDate(value))
}

/** 整数秒的 Go `time.Duration.String()` 结果（用于非标准分桶粒度）。 */
export function goDurationString(seconds: number): string {
  if (!Number.isFinite(seconds)) return '0s'
  const negative = seconds < 0
  let rest = Math.abs(Math.trunc(seconds))
  const hours = Math.floor(rest / 3600)
  rest -= hours * 3600
  const minutes = Math.floor(rest / 60)
  const remaining = rest - minutes * 60
  let text: string
  if (hours > 0) {
    text = `${hours}h${minutes}m${remaining}s`
  } else if (minutes > 0) {
    text = `${minutes}m${remaining}s`
  } else {
    text = `${remaining}s`
  }
  return negative ? `-${text}` : text
}
