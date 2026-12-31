import { statusRank } from './utils.js'

// 设备与服务都可以是巡检目标，只有设备才有节点详情。
export function eventList(overview, inventory, filter) {
  const nodes = new Map(overview?.nodes.map((node) => [node.id, node]))
  const services = new Map(inventory?.services?.map((service) => [service.id, service]))
  const events = overview?.anomalies || []
  const pending = events.filter((event) => !event.acknowledged).length
  const counts = { all: events.length, pending, deferred: events.length - pending }
  const items = events.filter((event) => filter === 'all' || event.acknowledged === (filter === 'deferred'))
    .sort((a, b) => Number(a.acknowledged) - Number(b.acknowledged)
      || statusRank(b.lastStatus) - statusRank(a.lastStatus) || Date.parse(b.openedAt) - Date.parse(a.openedAt))
    .map((event) => {
      const node = nodes.get(event.target)
      const service = services.get(event.target)
      const bound = node?.modules.includes(event.module) || Boolean(service && inventory.checks.some(
        (binding) => binding.module === event.module && binding.targets.includes(event.target)))
      return { event, node, name: node?.name || service?.name || event.target, service, bound }
    })
  return { counts, items }
}

// 更新页只认该设备的 Core 更新检查，不能靠 “ha core” 标签区分开机设置和版本更新。
export function haCoreUpdateUrl(node, module, checkId, status) {
  if (module !== 'home-assistant' || status !== 'warn' || !node?.modules.includes(module) ||
    checkId !== `${module}.${node.id}.ha core update`) return null

  // 裸主机使用 HA 默认端口，显式的 HTTP(S) 地址保留其协议和端口。
  const address = node.address.trim()
  const match = /^(https?:\/\/)?([a-z0-9-]+(?:\.[a-z0-9-]+)*|\[[a-f0-9:]+\])(:\d{1,5})?\/?$/i.exec(address)
  if (!match) return null
  const [, scheme, host, port] = match
  try {
    return new URL(`${scheme || 'http://'}${host}${port || (scheme ? '' : ':8123')}/config/updates`).href
  } catch { return null }
}

// 保留采集顺序，只把选中的模块或检查项提到最前面。
export function focusFirst(items, matches) {
  const index = items.findIndex(matches)
  return index <= 0 ? items : [items[index], ...items.slice(0, index), ...items.slice(index + 1)]
}

// 巡检只有 finished 与 failed 两种终态；其余状态（queued、running）仍需轮询。
export function isRunFinished(run) {
  return run?.status === 'finished' || run?.status === 'failed'
}

// history 按时间分页，窗口内可能有其他任务。仅汇总这次请求实际返回的记录。
export function runResults(run, history) {
  const results = history.results.filter((item) => item.runId === run.id &&
    (!run.module || run.module === item.module) && (!run.target || run.target === item.target))
  const counts = { ok: 0, warn: 0, fail: 0, error: 0 }
  for (const result of results) counts[result.error ? 'error' : result.status]++
  return { results, counts, truncated: history.truncated || !history.complete }
}

// 目标级采集错误不会关闭原来的异常；检查项消失也不能据此断言恢复。
export function checkEvidence(result, checkId) {
  if (!result) return { status: 'unknown', label: '未找到对应记录' }
  if (result.error) return { status: 'error', label: '采集出错', message: result.error }
  if (checkId === 'target.error') return { status: 'ok', label: '采集成功' }
  const check = result.checks?.find((item) => item.checkId === checkId)
  return check || { status: 'unknown', label: '未返回该检查项' }
}
