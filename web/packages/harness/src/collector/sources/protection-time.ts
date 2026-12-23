import { scheduleTimes } from '../projection/schedule.js'

export function formatInstant(value: Date): string {
  const iso = value.toISOString()
  if (iso.endsWith('.000Z')) return `${iso.slice(0, -5)}Z`
  return iso.replace(/0+Z$/, 'Z')
}

export function formatOptionalInstant(value: Date | null): string | null {
  return value == null ? null : formatInstant(value)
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
export function zonedInstant(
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
