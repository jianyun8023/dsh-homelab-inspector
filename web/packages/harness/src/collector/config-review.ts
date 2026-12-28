/** 配置预览只比较声明与真实执行目标，不运行采集器。 */
import { createHash } from 'node:crypto'
import type { ConfigChange, ConfigImpact, ConfigValidationIssue, Inventory } from '../types.js'
import { EDGE_KINDS, RELATION_KINDS } from '../registry/relations.js'
import { canonicalInventory, InventoryError, parseInventoryText, type LoadedInventory } from './inventory.js'
import { InventoryGenError, renderTargetsFor, resolveInspections } from './inventorygen.js'

interface Review {
  parsed: LoadedInventory | null
  issues: ConfigValidationIssue[]
  impact: ConfigImpact | null
  reviewKeys: string[]
  warnings: string[]
}

type Row = Record<string, unknown>
type Rows = Map<string, Row>

function changes(before: Rows, after: Rows): ConfigChange[] {
  const result: ConfigChange[] = []
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const left = before.get(key)
    const right = after.get(key)
    const fields = Object.keys({ ...left, ...right }).filter(field => JSON.stringify(left?.[field]) !== JSON.stringify(right?.[field]))
    if (!fields.length && left && right) continue
    function summary(row: Row) {
      return fields.map(field => {
        const value = row[field]
        if (value == null) return field + '=—'
        // 参数允许包含本机路径，不在变更摘要或警告中重复原文。
        if (field === 'params') return 'params=' + Object.keys(value).join(', ')
        return field + '=' + (typeof value === 'object' ? JSON.stringify(value) : String(value))
      }).join(' · ')
    }
    result.push({
      key, fields, kind: !left ? 'added' : !right ? 'removed' : 'changed',
      ...(left && { before: summary(left) }), ...(right && { after: summary(right) })
    })
  }
  return result
}

/** 同一对端点可有多条边，按类型和出现次数区分，保留自定义类型。 */
function declarations(canonical: string) {
  const inventory: Inventory = JSON.parse(canonical)
  const resources: Rows = new Map()
  const selectors: Rows = new Map()
  const jobs = new Map((inventory.protectionJobs ?? []).map(job => [job.jobId, job]))
  const links = new Map<string, { path: string, kind: string, custom: boolean }>()
  for (const site of inventory.sites) resources.set('site/' + site.id, { ...site })
  for (const { observability, ...node } of inventory.nodes) {
    resources.set('node/' + node.id, node)
    if (observability) selectors.set('node/' + node.id, { ...observability })
  }
  for (const service of inventory.services ?? []) resources.set('service/' + service.id, { ...service })
  const counts = new Map<string, number>()
  for (const section of ['edges', 'relations'] as const) {
    const kinds = section === 'edges' ? EDGE_KINDS : RELATION_KINDS
    for (const [i, item] of (inventory[section] ?? []).entries()) {
      const name = `${section}/${item.from} → ${item.to} (${item.kind})`
      const count = (counts.get(name) ?? 0) + 1
      counts.set(name, count)
      const key = count === 1 ? name : name + ' #' + count
      resources.set(key, { ...item })
      links.set(key, { path: `${section}[${i}].kind`, kind: item.kind, custom: !kinds.includes(item.kind) })
    }
  }
  return { resources, selectors, links, jobs, jobRows: new Map([...jobs].map(([key, job]) => [key, { ...job }])) }
}

function inspections(inventory: Inventory, issues?: ConfigValidationIssue[]) {
  const targets: Rows = new Map()
  const files = new Map<string, string>()
  for (const { binding, renderer, records } of resolveInspections(inventory, issues)) {
    files.set(binding.conf, binding.module)
    for (const record of records) {
      const row: Row = { identity: record.identity }
      if (renderer === 'kubectl_context_v1') {
        row.role = record.context ? '成员' : '集群'
        row.context = record.context || record.identity
      }
      if (renderer === 'tplink_hosts_v1') row.address = record.address
      if (renderer === 'scrutiny_instances_v1') row.url = record.url
      targets.set(`${binding.module}/${record.id}`, row)
    }
  }
  return { targets, files }
}

/** 仅比较两侧都有的目标相对次序，新增第一项不应使整个模块显示为“重排”。 */
function markOrder(rows: Rows, other: Rows) {
  const positions = new Map<string, number>()
  for (const [key, row] of rows) {
    if (!other.has(key)) continue
    const module = key.split('/')[0]
    const position = (positions.get(module) ?? 0) + 1
    positions.set(module, position)
    row.order = position
  }
}

export function reviewConfig(workspaceDir: string, yaml: string, current: Inventory, sourceYaml: string): Review {
  const issues: ConfigValidationIssue[] = []
  const invalid: Review = { parsed: null, issues, impact: null, warnings: [], reviewKeys: [] }
  try {
    const parsed = parseInventoryText(yaml, workspaceDir, issues)
    if (!parsed) return invalid
    const old = declarations(canonicalInventory(current))
    const next = declarations(parsed.canonical)
    const resources = changes(old.resources, next.resources)
    for (const change of resources) {
      const link = next.links.get(change.key)
      if (link && link.kind !== 'cluster-member' && /^cluster[\s_-]*member$/i.test(link.kind.trim())) {
        issues.push({ code: 'cluster.kind', path: link.path, message: '集群成员关系请使用 cluster-member' })
      }
      if (link?.kind === 'cluster-member' && link.path.startsWith('relations')) {
        issues.push({ code: 'cluster.kind', path: link.path, message: '请在集群成员列表维护 cluster-member 连线' })
      }
    }
    const proposed = inspections(parsed.inventory, issues)
    if (issues.length) return invalid
    const previous = inspections(current)
    markOrder(previous.targets, proposed.targets)
    markOrder(proposed.targets, previous.targets)

    const impact: ConfigImpact = {
      resources, selectors: changes(old.selectors, next.selectors),
      jobs: changes(old.jobRows, next.jobRows), targets: changes(previous.targets, proposed.targets), files: []
    }
    const reviewKeys: string[] = []
    const warnings: string[] = []
    const confirm = (change: ConfigChange, reason: string) => {
      const key = createHash('sha256').update(JSON.stringify([parsed.digest, change, reason])).digest('hex')
      change.reviewKey = key
      reviewKeys.push(key)
      warnings.push(`${change.key} · ${reason}`)
    }
    for (const item of impact.targets) {
      if (item.kind === 'changed') {
        item.kind = item.fields.includes('role') ? 'role' : item.fields.every(field => field === 'order') ? 'order' : 'connection'
      }
      if (item.kind === 'removed') confirm(item, '将停止巡检')
      if (item.kind === 'role') confirm(item, '集群角色将改变')
      if (item.kind === 'connection') confirm(item, '采集连接将改变')
    }
    for (const item of impact.jobs) {
      const prior = old.jobs.get(item.key)
      const job = next.jobs.get(item.key)
      if (!job) confirm(item, '将移除保护任务')
      else if (prior) {
        const ids = new Set((job.included ?? []).map(object => object.id))
        if (prior.included?.some(object => !ids.has(object.id))) confirm(item, '将减少或替换覆盖对象')
        else if (item.fields.some(field => ['source', 'target', 'provider'].includes(field))) confirm(item, '保护来源或目标将改变')
      }
    }
    for (const item of resources) {
      if (next.links.get(item.key)?.custom) confirm(item, '自定义关系类型')
      else if (item.kind === 'removed' && !old.links.has(item.key)) confirm(item, '将删除资源')
    }

    // 执行变化由目标记录决定。只有真实数据行变化才计入文件影响，忽略摘要注释。
    const a = renderTargetsFor(current, workspaceDir, sourceYaml)
    const b = renderTargetsFor(parsed.inventory, workspaceDir, yaml)
    for (const key of new Set([...a.keys(), ...b.keys()])) {
      const left = a.get(key)
      const right = b.get(key)
      if (left?.slice(left.indexOf('\n')) === right?.slice(right.indexOf('\n'))) continue
      const module = proposed.files.get(key) ?? previous.files.get(key)
      const execution = impact.targets.some(item => item.key.startsWith(module + '/'))
      const kind = !left ? 'added' : !right ? 'removed' : execution ? 'changed' : 'display'
      impact.files.push({ key, kind, fields: [execution ? 'targets' : 'display'] })
    }
    return { parsed, impact, issues, reviewKeys, warnings }
  } catch (error) {
    if (!(error instanceof InventoryError || error instanceof InventoryGenError)) throw error
    const path = error instanceof InventoryError && error.code === 'inventory_invalid' ? 'schemaVersion' : ''
    issues.push({ code: error instanceof InventoryError ? error.code : 'generation.invalid', path, message: error.message })
    return invalid
  }
}
