/**
 * 采集引擎共用的 RFC3339Nano 时间工具：库内与来源证据统一写 UTC、整秒不带小数、
 * 小数秒去尾零（与 Go `time.RFC3339Nano` 一致）。
 */

/** `Date` → UTC RFC3339Nano（毫秒精度）。 */
export function formatInstant(value: Date): string {
  const iso = value.toISOString()
  if (iso.endsWith('.000Z')) return `${iso.slice(0, -5)}Z`
  return iso.replace(/0+Z$/, 'Z')
}

export function formatOptionalInstant(value: Date | null): string | null {
  return value == null ? null : formatInstant(value)
}

export const NANOS_PER_SECOND = 1_000_000_000n

const RFC3339_PATTERN = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?([Zz]|[+-]\d{2}:\d{2})$/

/** 严格解析 RFC3339（与 Go time.RFC3339Nano 接受的范围一致），返回 Unix 纳秒。 */
export function parseNanos(raw: string): bigint | null {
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
export function formatNanos(nanos: bigint): string {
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
