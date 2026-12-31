/**
 * Protection 计划时间计算，移植 `internal/protection/schedule.go` 的 `NextAt`。
 *
 * 采集与投影共用时刻解析，投影还支持每周指定日。schedule 支持「每天固定时刻」（如 `02:00`、
 * `01:00,13:00`）与「固定间隔」（如 `1800s`、`15m`、`2h`）；其它形式（manual、
 * event-driven）没有可计算的下一次时间，返回 `null`，不得伪造计划时间。
 *
 * Go 用 `time.LoadLocation` + `time.Date` 处理时区；这里用 `Intl.DateTimeFormat`
 * 取目标时区的墙上时间，再把墙上时间换算回 UTC。
 */

const CLOCK_PATTERN = /(?:^|[^0-9])([0-9]|[01][0-9]|2[0-3]):([0-5][0-9])(?=$|[^0-9])/g
const INTERVAL_PATTERN = /([0-9]+)\s*(s|m|h)\b/i

interface WallClock {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
}

/** 时区解析结果；`null` 表示时区非法（对应 Go `time.LoadLocation` 报错）。 */
type Zone = string | null

function resolveZone(timezone: string): Zone {
  if (timezone === '' || timezone === 'UTC') return 'UTC'
  if (timezone === 'Local') return Intl.DateTimeFormat().resolvedOptions().timeZone
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone })
    return timezone
  } catch {
    return null
  }
}

const formatters = new Map<string, Intl.DateTimeFormat>()

function formatterFor(zone: string): Intl.DateTimeFormat {
  const cached = formatters.get(zone)
  if (cached !== undefined) return cached
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  })
  formatters.set(zone, formatter)
  return formatter
}

function wallClockAt(instant: number, zone: string): WallClock {
  const parts = formatterFor(zone).formatToParts(new Date(instant))
  const values: Record<string, number> = {}
  for (const part of parts) {
    if (part.type === 'literal') continue
    values[part.type] = Number(part.value)
  }
  return {
    year: values.year,
    month: values.month,
    day: values.day,
    hour: values.hour,
    minute: values.minute,
    second: values.second
  }
}

/** 目标时区在给定时刻的 UTC 偏移（毫秒）。 */
function zoneOffsetMilliseconds(instant: number, zone: string): number {
  const wall = wallClockAt(instant, zone)
  const asUtc = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second)
  return asUtc - (instant - (((instant % 1000) + 1000) % 1000))
}

/** 把目标时区的墙上时间换算成 UTC 时刻；两次迭代即可覆盖常规 DST 偏移。 */
function wallClockToInstant(wall: WallClock, zone: string): number {
  const guess = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second)
  let instant = guess - zoneOffsetMilliseconds(guess, zone)
  const offset = zoneOffsetMilliseconds(instant, zone)
  if (offset !== zoneOffsetMilliseconds(guess, zone)) instant = guess - offset
  return instant
}

/** 按登记时区解释 `YYYY-MM-DD HH:MM:SS` 墙上时间；格式或时区无效时返回 `null`。 */
export function zonedInstant(value: string, timezone: string): Date | null {
  const zone = resolveZone(timezone)
  const match = /^(\d{4})-(\d\d)-(\d\d)[ T](\d\d):(\d\d):(\d\d)$/.exec(value)
  if (zone === null || match === null) return null
  const [year, month, day, hour, minute, second] = match.slice(1).map(Number)
  return new Date(wallClockToInstant({ year, month, day, hour, minute, second }, zone))
}

export function scheduleTimes(schedule: string): Array<[number, number]> {
  // PVE 的 2,22:30 代表两个小时共用 :30。普通列表的分隔符不能被前一项吃掉。
  const sharedMinute = /^([0-9]{1,2}(?:,[0-9]{1,2})+):([0-5][0-9])$/.exec(schedule)
  if (sharedMinute) schedule = sharedMinute[1].split(',').map(hour => hour + ':' + sharedMinute[2]).join(',')
  const result: Array<[number, number]> = []
  const seen = new Set<string>()
  for (const match of schedule.matchAll(CLOCK_PATTERN)) {
    const key = `${Number(match[1])}:${match[2]}`
    if (seen.has(key)) continue
    seen.add(key)
    result.push([Number(match[1]), Number(match[2])])
  }
  result.sort((a, b) => (a[0] === b[0] ? a[1] - b[1] : a[0] - b[0]))
  return result
}

function addDays(wall: WallClock, days: number): WallClock {
  const shifted = new Date(Date.UTC(wall.year, wall.month - 1, wall.day + days))
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: wall.hour,
    minute: wall.minute,
    second: wall.second
  }
}

/** 「每周X HH:MM」写法中的星期，0 表示周日；不是每周写法时返回 `null`。 */
export function scheduleWeekday(schedule: string): number | null {
  const weekly = /^每周([日一二三四五六])\s/.exec(schedule)
  return weekly ? '日一二三四五六'.indexOf(weekly[1]) : null
}

/**
 * 下一次计划时间（对应 Go `protection.NextAt`）。
 * 返回 `null` 表示 schedule 无法解析、时区非法，或没有可计算的下一次时间。
 */
export function nextProtectionAt(schedule: string, timezone: string, after: Date): Date | null {
  const zone = resolveZone(timezone)
  if (zone === null) return null
  const interval = INTERVAL_PATTERN.exec(schedule)
  if (interval !== null && scheduleTimes(schedule).length === 0) {
    const amount = Number(interval[1])
    const unit = interval[2].toLowerCase()
    const milliseconds = unit === 's' ? 1000 : unit === 'm' ? 60 * 1000 : 60 * 60 * 1000
    return new Date(after.getTime() + amount * milliseconds)
  }
  const times = scheduleTimes(schedule)
  if (times.length === 0) return null
  const instant = after.getTime()
  const local = wallClockAt(instant, zone)
  const weekday = scheduleWeekday(schedule)
  for (let dayOffset = 0; dayOffset <= (weekday !== null ? 7 : 1); dayOffset += 1) {
    const date = addDays(local, dayOffset)
    if (weekday !== null && new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay() !== weekday) continue
    for (const [hour, minute] of times) {
      const candidate = wallClockToInstant({ ...date, hour, minute, second: 0 }, zone)
      if (candidate > instant) return new Date(candidate)
    }
  }
  return null
}
