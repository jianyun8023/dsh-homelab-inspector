import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { workloadTiles, workloadSectionTitle, formatCapacity } from '../src/client/storage-tiles.js'

// fixture 为 2026-08-29 经本地 Collector 从 Scrutiny 实采的 DeviceDetail（来源标识已换成示例 smart），
// 快照裁剪为首尾各两条，数值未修改。
function loadFixture(name) {
  const path = fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url))
  const fixture = JSON.parse(readFileSync(path, 'utf8'))
  const snapshots = [...fixture.detail.snapshots].sort((a, b) => Date.parse(a.date) - Date.parse(b.date))
  return { disk: fixture.disk, logicalBlockSize: fixture.detail.logicalBlockSize, first: snapshots[0], latest: snapshots.at(-1) }
}

function tilesByLabel(tiles) {
  return new Map(tiles.map((tile) => [tile.label, tile]))
}

test('NVMe 盘（Samsung 970 EVO 实采）渲染负载与寿命磁贴', () => {
  const { disk, first, latest, logicalBlockSize } = loadFixture('storage-samsung-nvme.json')
  assert.equal(workloadSectionTitle(disk.protocol), '累计负载与寿命')
  const tiles = tilesByLabel(workloadTiles(disk, first, latest, logicalBlockSize))
  assert.equal(tiles.size, 6)
  assert.deepEqual(tiles.get('读取单元'), { label: '读取单元', value: '11.6亿', deltaText: '历史增量 +2.1亿' })
  assert.deepEqual(tiles.get('写入单元'), { label: '写入单元', value: '2.3亿', deltaText: '历史增量 +3573.5万' })
  assert.deepEqual(tiles.get('控制器忙碌'), { label: '控制器忙碌', value: '3.1万', deltaText: '历史增量 +5516 min' })
  assert.deepEqual(tiles.get('寿命已用'), { label: '寿命已用', value: '8%', deltaText: '历史增量 +2%' })
  assert.deepEqual(tiles.get('介质错误'), { label: '介质错误', value: '0', deltaText: '历史增量 +0' })
  assert.deepEqual(tiles.get('非正常关机'), { label: '非正常关机', value: '567', deltaText: '历史增量 +21' })
})

test('ATA 盘（7 年 Seagate 实采）按 LBA×logicalBlockSize 渲染读写量与健康计数器', () => {
  const { disk, first, latest, logicalBlockSize } = loadFixture('storage-seagate-ata.json')
  assert.equal(logicalBlockSize, 512)
  assert.equal(workloadSectionTitle(disk.protocol), '累计负载与健康')
  const tiles = tilesByLabel(workloadTiles(disk, first, latest, logicalBlockSize))
  assert.equal(tiles.size, 7)
  assert.deepEqual(tiles.get('累计读取'), { label: '累计读取', value: '84.8 TB', deltaText: '历史增量 +2.0 GB' })
  assert.deepEqual(tiles.get('累计写入'), { label: '累计写入', value: '154 TB', deltaText: '历史增量 +105 GB' })
  assert.deepEqual(tiles.get('CRC 错误'), { label: 'CRC 错误', value: '5', deltaText: '历史增量 +0' })
  assert.deepEqual(tiles.get('命令超时'), { label: '命令超时', value: '3', deltaText: '历史增量 +0' })
  assert.deepEqual(tiles.get('重映射扇区'), { label: '重映射扇区', value: '0', deltaText: '历史增量 +0' })
  assert.deepEqual(tiles.get('待处理扇区'), { label: '待处理扇区', value: '0', deltaText: '历史增量 +0' })
  assert.deepEqual(tiles.get('离线无法纠正'), { label: '离线无法纠正', value: '0', deltaText: '历史增量 +0' })
  // NVMe 专有磁贴不得出现在 ATA 盘
  assert.equal(tiles.has('读取单元'), false)
  assert.equal(tiles.has('寿命已用'), false)
})

test('ATA 盘部分计数器缺失时如实显示缺失，不伪造数值', () => {
  const { disk, first, latest, logicalBlockSize } = loadFixture('storage-seagate-ata.json')
  // 模拟部分 ATA 盘（如未上报 241/242 的老盘）：最新快照缺 sectorsWritten，首快照缺 crcErrors
  const brokenFirst = { ...first, crcErrors: null }
  const brokenLatest = { ...latest, sectorsWritten: null }
  const tiles = tilesByLabel(workloadTiles(disk, brokenFirst, brokenLatest, logicalBlockSize))
  assert.deepEqual(tiles.get('累计写入'), { label: '累计写入', value: '—', deltaText: '无可比较历史' })
  // 当前值存在但首值缺失：显示当前值，增量如实标记为不可比较
  assert.deepEqual(tiles.get('CRC 错误'), { label: 'CRC 错误', value: '5', deltaText: '无可比较历史' })
  // 未受影响的字段保持完整
  assert.equal(tiles.get('累计读取').value, '84.8 TB')
})

test('logicalBlockSize 缺失或为 0 时按 512 字节兜底换算', () => {
  const { disk, first, latest } = loadFixture('storage-seagate-ata.json')
  for (const blockSize of [0, undefined]) {
    const tiles = tilesByLabel(workloadTiles(disk, first, latest, blockSize))
    assert.equal(tiles.get('累计写入').value, '154 TB')
  }
})

test('formatCapacity 边界：无效值与非正数显示缺失', () => {
  assert.equal(formatCapacity(NaN), '—')
  assert.equal(formatCapacity(0), '—')
  assert.equal(formatCapacity(999), '999 B')
  assert.equal(formatCapacity(1500), '1.5 KB')
})
