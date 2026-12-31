import { moduleLabel } from './utils.js'

export const DEVICE_STATUS = { ok: '正常', warn: '警告', fail: '失败', unmonitored: '未覆盖', unknown: '未知' }
// 引擎之外的状态值一律按未知处理，不能当作正常。
export function nodeStatus(node) {
  return Object.hasOwn(DEVICE_STATUS, node?.status) ? node.status : 'unknown'
}

export function statusLabel(status) {
  return DEVICE_STATUS[status] || '未知'
}

export const DEVICE_FILTERS = { query: '', site: '', status: 'all', staleOnly: false }

// 引擎同时用 stale 表示超时和缺项。多模块设备的 updatedAt 只代表最新的那一项。
export function freshnessLabel(node) {
  if (!node?.stale) return ''
  if (!node.updatedAt) return '缺少数据'
  return node.modules?.length > 1 ? '过期或缺项' : '已过期'
}

export function matchesDevice(node, query, siteName) {
  const fields = [node.name, node.id, node.address, node.site, siteName, ...(node.components || []).flatMap((component) => [component, moduleLabel(component)])]
  const text = fields.join(' ').toLowerCase()
  return query.toLowerCase().trim().split(/\s+/).every((part) => text.includes(part))
}

export function deviceList(overview, sites, { query, site, status, staleOnly }) {
  const names = new Map(sites?.map((s) => [s.id, s.name]))
  const anomalies = new Map()
  for (const anomaly of overview?.anomalies || []) {
    if (!anomalies.has(anomaly.target)) anomalies.set(anomaly.target, [])
    anomalies.get(anomaly.target).push(anomaly)
  }
  const options = new Map()
  const counts = { all: 0, ok: 0, warn: 0, fail: 0, unknown: 0, unmonitored: 0, stale: 0 }
  const filtered = []
  for (const node of overview?.nodes || []) {
    const siteName = names.get(node.site) || node.site
    options.set(node.site, siteName)
    if ((site && node.site !== site) || !matchesDevice(node, query, siteName)) continue
    if (node.stale) counts.stale++
    if (staleOnly && !node.stale) continue
    const health = nodeStatus(node)
    counts.all++
    counts[health]++
    if (status !== 'all' && status !== health) continue
    const events = anomalies.get(node.id) || []
    // 失败优先，同级先显示尚待处理的检查项。
    const failures = events.filter((event) => event.lastStatus === 'fail')
    const priorityEvents = failures.length ? failures : events
    const first = priorityEvents.find((event) => !event.acknowledged) || priorityEvents[0]
    filtered.push({ ...node, status: health, siteName, checkId: first?.checkId, anomalyCount: events.length })
  }
  // 同一优先级保留清单顺序，过期只影响新鲜度，不能盖掉失败、警告。
  const priority = (node) => node.status === 'fail' ? 0 : node.status === 'warn' ? 1 : node.stale ? 2 : node.status === 'ok' ? 4 : 3
  filtered.sort((a, b) => priority(a) - priority(b))
  return { filtered, counts, options: [...options] }
}
