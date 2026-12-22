import test from 'node:test'
import assert from 'node:assert/strict'
import { diskKey, storageTemperatureHistory, temperaturePlot } from '../src/client/storage-history.js'

const generatedAt = '2026-09-09T08:00:00Z'
const disk = { id: 'nvme', source: 'smart-test', temp: 42, temperatureHistory: [] }
const snapshots = [
  { date: '2025-08-01T00:00:00Z', temp: 50 },
  { date: '2026-08-01T00:00:00Z', temp: 48 },
  { date: '2026-08-20T00:00:00Z', temp: 44 },
  { date: '2026-09-04T00:00:00Z', temp: 40 },
  { date: '2026-09-09T07:00:00Z', temp: 42 }
]
const detail = { id: disk.id, source: disk.source, snapshots }

test('含分隔符的设备标识和不同来源的同名硬盘保持独立', () => {
  assert.notEqual(diskKey({ source: 'a:b', id: 'c' }), diskKey({ source: 'a', id: 'b:c' }))
  assert.notEqual(diskKey(disk), diskKey({ ...disk, source: 'other' }))
})

test('温度曲线按真实时间间隔绘制，恒温也应可见，同一时刻不绘制趋势', () => {
  const points = [0, 1, 4].map((hour) => ({ date: new Date(hour * 3600000).toISOString(), temp: 40 }))
  const chart = temperaturePlot(points)
  assert.deepEqual(chart.samples.map(({ x, y }) => [x, y]), [[0, 50], [25, 50], [100, 50]])
  assert.equal(temperaturePlot([points[0], points[0]]), null)
  assert.equal(temperaturePlot(points.slice(-1)), null)
  const varying = temperaturePlot(snapshots)
  assert.equal(varying.min, 40)
  assert.equal(varying.max, 50)
  assert.ok(varying.samples[0].y < varying.samples.at(-1).y)
})

test('汇总温度为空时从同一块磁盘的 SMART 历史恢复，并遵守时间范围', () => {
  for (const [duration, count] of [['week', 2], ['month', 3], ['year', 4], ['forever', 5]]) {
    const result = storageTemperatureHistory(disk, detail, duration, generatedAt)
    assert.equal(result.source, 'SMART 历史')
    assert.deepEqual(result.points, snapshots.slice(-count))
  }
})

test('保留可用的温度汇总，汇总不足两个有效点时才使用更完整的 SMART 历史', () => {
  const temperatureHistory = snapshots.slice(-2).map((point) => ({ ...point, temp: 35 }))
  const result = storageTemperatureHistory({ ...disk, temperatureHistory }, detail, 'week', generatedAt)
  assert.equal(result.source, '温度汇总')
  assert.deepEqual(result.points, temperatureHistory)
  assert.deepEqual(storageTemperatureHistory({ ...disk, temperatureHistory: temperatureHistory.slice(0, 1) }, detail, 'week', generatedAt).points, snapshots.slice(-2))
})

test('过滤缺失温度、无效时间和未来数据，排序时不修改原始快照', () => {
  const unordered = [snapshots.at(-1), { date: '2026-09-07T00:00:00Z', temp: null }, { date: 'invalid', temp: 40 }, { date: '2026-09-10T00:00:00Z', temp: 42 }, snapshots.at(-2)]
  const before = structuredClone(unordered)
  assert.deepEqual(storageTemperatureHistory(disk, { ...detail, snapshots: unordered }, 'week', generatedAt).points, snapshots.slice(-2))
  assert.deepEqual(unordered, before)
})

test('加载中、历史缺失或详情属于另一磁盘时，不把当前温度或旧详情补成历史', () => {
  for (const value of [null, { ...detail, snapshots: [] }, { ...detail, source: 'other' }, { ...detail, id: 'other' }]) {
    assert.deepEqual(storageTemperatureHistory(disk, value, 'week', generatedAt).points, [])
  }
  assert.equal(storageTemperatureHistory(disk, { ...detail, snapshots: snapshots.slice(-1) }, 'week', generatedAt).points.length, 1)
})

test('长周期保留近一周汇总，并在时间窗口内补入较早的同盘 SMART 快照', () => {
  const recent = snapshots.slice(-2).map(point => ({ ...point, temp: 35 }))
  const drive = { ...disk, temperatureHistory: recent }
  const history = { ...detail, snapshots: [
    ...snapshots,
    { date: '2026-08-20T08:00:00+08:00', temp: 0 },
    { date: '2026-09-05T00:00:00Z', temp: 54 },
    { date: '2026-08-15T00:00:00Z', temp: null },
    { date: '2026-09-10T00:00:00Z', temp: 99 }
  ] }
  for (const [duration, count] of [['month', 1], ['year', 2], ['forever', 3]]) {
    const result = storageTemperatureHistory(drive, history, duration, generatedAt)
    assert.deepEqual(result.points, [...snapshots.slice(3 - count, 3), ...recent])
    assert.equal(result.smartCount, count)
    assert.equal(result.source, 'SMART + 汇总')
  }
  for (const other of [null, { ...history, source: 'other' }, { ...history, id: 'other' }]) {
    assert.deepEqual(storageTemperatureHistory(drive, other, 'year', generatedAt).points, recent)
  }
})

test('相同时刻的重复 SMART 记录优先保留非零读数，独立零度读数保留', () => {
  const zero = { date: '2026-08-10T08:00:00Z', temp: 0 }
  const duplicate = { ...snapshots[2], temp: 0 }
  for (const pair of [[duplicate, snapshots[2]], [snapshots[2], duplicate]]) {
    const result = storageTemperatureHistory(disk, { ...detail, snapshots: [...pair, zero] }, 'month', generatedAt)
    assert.deepEqual(result.points, [zero, snapshots[2]])
  }
})
