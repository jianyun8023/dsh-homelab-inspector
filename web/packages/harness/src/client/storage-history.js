const DAY = 24 * 60 * 60 * 1000
const RANGE_DAYS = { week: 7, month: 30, year: 365 }

export function diskKey({ source, id }) {
  return JSON.stringify([source, id])
}

// 按采样时间定位，空档保留对应的横向距离。恒温时把线放在图中央。
export function temperaturePlot(points, smartCount = 0) {
  if (points.length < 2) return null
  const start = Date.parse(points[0].date)
  const span = Date.parse(points.at(-1).date) - start
  if (span <= 0) return null
  let min = Infinity
  let max = -Infinity
  for (const { temp } of points) {
    min = Math.min(min, temp)
    max = Math.max(max, temp)
  }
  const samples = points.map(({ temp, date }) => ({
    date, temp,
    x: (Date.parse(date) - start) / span * 100,
    y: max === min ? 50 : 10 + (max - temp) / (max - min) * 80
  }))
  const line = section => section.map(({ x, y }, index) => `${index ? 'L' : 'M'}${x.toFixed(3)},${y.toFixed(2)}`).join(' ')
  const path = line(samples.slice(smartCount))
  const historyPath = smartCount ? line(samples.slice(0, smartCount + 1)) : null
  return { samples, min, max, path, historyPath }
}

// 汇总可能只有近一周。早期补同盘的 SMART 实测点，重叠区间保留更密集的汇总。
export function storageTemperatureHistory(disk, detail, duration, generatedAt) {
  const end = Date.parse(generatedAt)
  const start = duration === 'forever' ? -Infinity : end - RANGE_DAYS[duration] * DAY
  const validPoints = (points = []) => {
    const readings = new Map()
    for (const { date, temp } of points) {
      const time = Date.parse(date)
      if (!Number.isFinite(temp) || !(time >= start && time <= end)) continue
      // Scrutiny 同一时刻可能有两条拆分的记录，其中一条温度为 0。
      if (!readings.has(time) || readings.get(time).temp === 0) readings.set(time, { date, temp })
    }
    return [...readings.values()].sort((a, b) => Date.parse(a.date) - Date.parse(b.date))
  }
  const summary = validPoints(disk.temperatureHistory ?? [])
  const fromSummary = { points: summary, source: '温度汇总' }
  if (detail?.source !== disk.source || detail?.id !== disk.id) return fromSummary
  if (duration === 'week' && summary.length >= 2) return fromSummary
  const snapshots = validPoints(detail.snapshots)
  if (summary.length < 2 && snapshots.length > summary.length) return { points: snapshots, source: 'SMART 历史' }
  if (duration === 'week' || !summary.length) return fromSummary
  const first = Date.parse(summary[0].date)
  const earlier = snapshots.filter(point => Date.parse(point.date) < first)
  if (!earlier.length) return fromSummary
  return { points: [...earlier, ...summary], source: 'SMART + 汇总', smartCount: earlier.length }
}
