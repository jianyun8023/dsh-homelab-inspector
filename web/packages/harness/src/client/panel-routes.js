import { COMPONENTS } from '../registry/components.js'

export const PANEL_PAGES = {
  nodes: '设备', overview: '异常', sites: '站点', topology: '拓扑',
  storage: '硬盘', protection: '备份与同步', dns: 'DNS', time: '巡检历史',
  config: '巡检配置', node: '节点详情'
}

// 一级入口只负责组织视图，资源地址和历史书签仍然指向原来的页面。
export const PANEL_GROUPS = [
  { label: '设备', pages: ['nodes', 'sites'] },
  { label: '巡检', pages: ['overview', 'time'] },
  { label: '拓扑', pages: ['topology'] },
  { label: '硬盘', pages: ['storage'] },
  { label: '备份与同步', pages: ['protection'], more: true },
  { label: 'DNS', pages: ['dns'], more: true },
  { label: '巡检配置', pages: ['config'], more: true }
]

export function createPanelNavigation(storage) {
  const key = 'nestwatch.main.route'
  let route = panelRoute(storage.getItem(key)) || { page: 'nodes' }
  const listeners = new Set()
  return {
    getSnapshot: () => route,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    open(page, target) {
      route = { page, target }
      storage.setItem(key, panelAddress(page, target))
      for (const listener of listeners) listener()
    }
  }
}

export function analysisPrompt(detail, review) {
  const evidence = {
    target: detail.id,
    name: detail.name,
    focus: review && { module: review.module, checkId: review.checkId, lastRunId: review.lastRunId, lastStatus: review.lastStatus },
    latest: (detail.latest || []).map(({ module, runId, observedAt, configVersion, status, error, checks }) => ({ module, runId, observedAt, configVersion, status, error, checks }))
  }
  return `请分析 ${detail.name || detail.id} 的巡检结果。${review ? '先核对 focus 指定的异常和最新检查项，说明变化及仍缺少的证据。' : ''}以下是打开详情时的证据，请先核对当前状态，引用 runId、采集时间和 checkId；缺失或过期数据不得当作正常。仅执行只读检查，不执行修复。\n\n${JSON.stringify(evidence, null, 2)}`
}

/**
 * AI 辅助生成 inventory 草稿的提示词。
 *
 * 只启动只读 Agent 会话：模型在对话里输出 YAML 草稿，用户自己粘贴到高级 YAML 再
 * 校验保存，因此提示词必须禁止模型写文件或执行命令，并给出 v2 的引用约束。
 */
export function inventoryDraftPrompt(description, currentYaml = '') {
  const lines = [
    '请基于下面的当前 inventory 与变更描述，生成一份完整的 inventory.yaml v3 草稿。',
    '本会话是只读的，没有写权限；不要调用任何工具，直接基于当前 inventory 输出一个 YAML 代码块，不要解释。缺失的字符串字段用 TODO 占位并在注释里标出，不要编造真实地址；坐标 x/y 等整数字段未知时用 0。',
    '结构约束：schemaVersion: 3；分区为 sites / nodes / edges / services / relations / protectionJobs；没有 checks 分区，services 没有 kind 字段。',
    '约束：node.site 必须引用已存在的 site id；service.runsOn 必须是节点 id；nodes 与 services 用 components 列出运行的组件，巡检目标由此推导；protectionJobs.category 只能是 backup / sync / telemetry；protectionJobs.source 必须是声明了对应组件的节点；可观测性只用显式 selector，不按地址猜测。',
    `组件约束：只能使用这些组件 id：${COMPONENTS.map((entry) => entry.id).join(', ')}；scrutiny 只能写在 services 上，其余只能写在 nodes 上。不要猜测或新增描述未要求的组件；不确定时保留原有 components 不动。`,
    '我会把草稿粘贴到驾驶舱「巡检配置 → 高级 YAML」里校验后保存。',
    '',
    `变更描述：${String(description ?? '').trim()}`
  ]
  if (String(currentYaml ?? '').trim() !== '') {
    lines.push('', '当前 inventory.yaml：', '```yaml', String(currentYaml).trimEnd(), '```')
  }
  return lines.join('\n')
}

export function panelAddress(page, target) {
  return `dsh-resource://nestwatch/${page}${target ? `/${encodeURIComponent(target)}` : ''}`
}

export function panelRoute(address) {
  try {
    const url = new URL(address)
    if (url.protocol === 'dsh-page:' && url.hostname === 'nestwatch') return { page: 'overview' }
    if (url.protocol !== 'dsh-resource:' || url.hostname !== 'nestwatch') return null
    const [, page, target] = url.pathname.split('/')
    if (!Object.hasOwn(PANEL_PAGES, page) || (page === 'node' && !target)) return null
    return { page, target: target ? decodeURIComponent(target) : undefined }
  }
  catch { return null }
}
