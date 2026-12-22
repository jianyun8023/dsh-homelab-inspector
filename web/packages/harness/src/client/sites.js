// 站点分组派生：只消费 overview 节点与 inventory 站点清单，不新增任何 Collector/JSONL 契约。
export function groupNodesBySite(nodes = [], sites = []) {
  const names = new Map((sites || []).map((site) => [site.id, site.name || site.id]))
  const groups = new Map()
  for (const node of nodes || []) {
    const key = node.site || 'unknown'
    if (!groups.has(key)) {
      groups.set(key, { id: key, name: names.get(key) || key, nodes: [], counts: { ok: 0, warn: 0, fail: 0, unknown: 0, unmonitored: 0, stale: 0 } })
    }
    const group = groups.get(key)
    group.nodes.push(node)
    const status = ['ok', 'warn', 'fail', 'unmonitored'].includes(node.status) ? node.status : 'unknown'
    group.counts[status] += 1
    if (node.stale) group.counts.stale += 1
  }
  return [...groups.values()].sort((left, right) => right.counts.fail - left.counts.fail
    || right.counts.warn - left.counts.warn
    || left.name.localeCompare(right.name, 'zh-Hans-CN')
    || left.id.localeCompare(right.id))
}
