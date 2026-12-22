// 存储详情“累计负载”磁贴的纯视图模型：组件只负责渲染这里产出的字符串，
// 测试直接针对本模块，不需要 DOM。
// NVMe 与 ATA/SATA 的 SMART 口径不同：NVMe 有 dataUnits/寿命/介质错误，
// ATA 有 LBA 读写计数（SMART 241/242，乘 logicalBlockSize 得字节数）与
// 重映射/待处理/CRC 等健康计数器。缺失字段如实显示“—/无可比较历史”，不跨协议冒充。

export function formatCapacity(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '—'
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB']
  let value = bytes
  let unit = 0
  while (value >= 1000 && unit < units.length - 1) { value /= 1000; unit++ }
  return `${value >= 100 || unit === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`
}

export function compactNumber(value) {
  if (!Number.isFinite(value)) return '—'
  return new Intl.NumberFormat('zh-CN', { notation: 'compact', maximumFractionDigits: 1 }).format(value)
}

function deltaOf(first, latest, key) {
  const start = first?.[key]
  const end = latest?.[key]
  return Number.isFinite(start) && Number.isFinite(end) && end >= start ? end - start : null
}

function tile(label, value, delta, unit = '', format = compactNumber) {
  return { label, value, deltaText: delta == null ? '无可比较历史' : `历史增量 +${format(delta)}${unit}` }
}

export function workloadSectionTitle(protocol) {
  return protocol === 'NVMe' ? '累计负载与寿命' : '累计负载与健康'
}

export function workloadTiles(disk, first, latest, logicalBlockSize) {
  if (disk.protocol === 'NVMe') {
    return [
      tile('读取单元', compactNumber(latest.dataUnitsRead), deltaOf(first, latest, 'dataUnitsRead')),
      tile('写入单元', compactNumber(latest.dataUnitsWritten), deltaOf(first, latest, 'dataUnitsWritten')),
      tile('控制器忙碌', compactNumber(latest.controllerBusyTime), deltaOf(first, latest, 'controllerBusyTime'), ' min'),
      tile('寿命已用', Number.isFinite(latest.percentageUsed) ? `${latest.percentageUsed}%` : '—', deltaOf(first, latest, 'percentageUsed'), '%'),
      tile('介质错误', compactNumber(latest.mediaErrors), deltaOf(first, latest, 'mediaErrors')),
      tile('非正常关机', compactNumber(latest.unsafeShutdowns), deltaOf(first, latest, 'unsafeShutdowns'))
    ]
  }
  const blockSize = Number.isFinite(logicalBlockSize) && logicalBlockSize > 0 ? logicalBlockSize : 512
  const toBytes = (value) => (Number.isFinite(value) ? value * blockSize : NaN)
  const deltaBytes = (key) => {
    const delta = deltaOf(first, latest, key)
    return delta == null ? null : delta * blockSize
  }
  return [
    tile('累计读取', formatCapacity(toBytes(latest.sectorsRead)), deltaBytes('sectorsRead'), '', formatCapacity),
    tile('累计写入', formatCapacity(toBytes(latest.sectorsWritten)), deltaBytes('sectorsWritten'), '', formatCapacity),
    tile('重映射扇区', compactNumber(latest.reallocatedSectors), deltaOf(first, latest, 'reallocatedSectors')),
    tile('待处理扇区', compactNumber(latest.pendingSectors), deltaOf(first, latest, 'pendingSectors')),
    tile('离线无法纠正', compactNumber(latest.offlineUncorrectable), deltaOf(first, latest, 'offlineUncorrectable')),
    tile('CRC 错误', compactNumber(latest.crcErrors), deltaOf(first, latest, 'crcErrors')),
    tile('命令超时', compactNumber(latest.commandTimeouts), deltaOf(first, latest, 'commandTimeouts'))
  ]
}
