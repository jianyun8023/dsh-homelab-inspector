import { componentById } from '../registry/components.js'
import { appendAt, removeAt, updateAt } from './config-model.js'

export const COLLECTIONS = { node: 'nodes', cluster: 'nodes', site: 'sites', service: 'services', job: 'protectionJobs' }
export const TYPES = { nodes: 'node', sites: 'site', services: 'service', protectionJobs: 'job' }
export const CATEGORIES = { backup: '备份', sync: '同步', telemetry: '遥测' }
export const RPO_UNITS = { 天: 86400, 小时: 3600, 分钟: 60, 秒: 1 }
export const memberOf = (model, id) => model.edges.find(edge => edge.kind === 'cluster-member' && edge.to === id)
export const roots = model => model.nodes.filter(node => node.components?.includes('kubernetes') && !memberOf(model, node.id))

export function duration(seconds) {
  if (!Number.isSafeInteger(seconds) || seconds <= 0) return { amount: '', unit: '小时' }
  const unit = Object.keys(RPO_UNITS).find(key => seconds % RPO_UNITS[key] === 0)
  return { amount: seconds / RPO_UNITS[unit], unit }
}

export function connections(model, node, capabilities) {
  const member = memberOf(model, node.id)
  return (node.components ?? []).map(id => {
    const component = componentById(id)
    const label = component?.label ?? id
    const value = node.access?.value || node.id
    const inspection = capabilities.find(item => item.id === id)?.inspection
    if (!inspection) return { label, target: inspection === false ? '可配置保护任务' : '能力未知' }
    if (component?.access === 'ssh') return { label, target: 'SSH · ' + value }
    if (component?.access === 'kubectl') {
      if (!member) return { label, target: '集群 context · ' + value }
      const parent = model.nodes.find(n => n.id === member.from)
      return { label, target: 'context · ' + (parent?.access?.value || member.from) + ' / 节点 ' + node.id }
    }
    return { label, target: '管理地址 · ' + node.address }
  })
}

export function locate(model, { resource, path = '', tab }) {
  let [type, id] = (resource ?? '').split('/')
  const hit = path.match(/^(\w+)\[(\d+)\]/)
  const row = hit && model[hit[1]]?.[Number(hit[2])]
  if (row && TYPES[hit[1]]) {
    type = TYPES[hit[1]]
    id = row.jobId ?? row.id
    if (type === 'node' && /\.(components|access|observability)/.test(path)) tab = '连接与巡检'
  } else if (row && ['edges', 'relations'].includes(hit[1])) {
    const endpoint = [row.from, row.to].find(key => model.nodes.some(n => n.id === key) || model.services.some(s => s.id === key))
    type = model.nodes.some(n => n.id === endpoint) ? 'node' : 'service'
    id = endpoint
    tab = row.kind === 'cluster-member' ? '成员' : '关联关系'
  }
  return { type, id, tab, index: row && TYPES[hit[1]] ? Number(hit[2]) : undefined }
}

// 只枚举 schema 中的强引用，保留重复边的原始行号，避免误改同名对象与自由文本目标。
export function references(model, forms, type, id) {
  const refs = []
  function add(section, index, field, label, options, remove = true) {
    refs.push({ key: section + '[' + index + '].' + field, section, index, field, label, options, remove })
  }
  const others = (rows) => rows.filter(row => row.id && row.id !== id)
  if (type === 'site') {
    model.nodes.forEach((node, index) => {
      if (node.site === id) add('nodes', index, 'site', '迁移设备 · ' + node.name, others(model.sites), false)
    })
  }
  if (!['node', 'cluster', 'service'].includes(type)) return refs
  if (type !== 'service') model.services.forEach((service, index) => {
    if (service.runsOn === id) add('services', index, 'runsOn', '迁移服务 · ' + service.name, others(model.nodes), false)
  })
  for (const section of ['edges', 'relations']) {
    model[section].forEach((row, index) => {
      for (const field of ['from', 'to']) {
        if (row[field] !== id) continue
        const other = field === 'from' ? row.to : row.from
        const member = row.kind === 'cluster-member'
        const choices = section === 'relations' ? [...model.nodes, ...model.services] : member ? roots(model) : model.nodes
        // 删除成员本身可直接删边。删除根集群时必须迁移成员或先在成员页明确解除。
        const options = member && field === 'to' ? [] : others(choices).filter(n => n.id !== other)
        add(section, index, field, row.kind + ' · ' + row.from + ' → ' + row.to, options, !member || field === 'to')
      }
    })
  }
  model.protectionJobs.forEach((job, index) => {
    const form = forms.find(item => item.id === job.provider)
    if (job.source === id) add('protectionJobs', index, 'source', '保护来源 · ' + job.name,
      others(model.nodes).filter(n => !n.access && form && (!form.sourceComponent || n.components?.includes(form.sourceComponent))))
    if (job.target === id && form?.targetComponent) add('protectionJobs', index, 'target', '保护目标 · ' + job.name,
      others(model.services).filter(s => s.components?.includes(form.targetComponent)))
  })
  return refs
}

// 先按原行修改，最后一次性剔除标记删除的行，保证整组动作可以一步撤销。
export function resolveRemoval(model, section, index, refs, choices) {
  let next = model
  const deleted = new Set([section + ':' + index])
  for (const ref of refs) {
    const choice = choices[ref.key]
    if (ref.remove && choice === 'remove') deleted.add(ref.section + ':' + ref.index)
    else if (ref.options.some(row => choice === 'replace:' + row.id)) {
      next = updateAt(next, [ref.section, ref.index, ref.field], choice.slice(8))
    } else return null
  }
  for (const key of new Set([section, ...refs.map(ref => ref.section)])) {
    next = { ...next, [key]: next[key].filter((_, i) => !deleted.has(key + ':' + i)) }
  }
  return next
}

export function moveMember(model, member, root) {
  const edge = memberOf(model, member)
  const position = model.edges.indexOf(edge)
  if (root) {
    if (!roots(model).some(n => n.id === root) || root === member) return model
    if (edge) return updateAt(model, ['edges', position, 'from'], root)
    const node = model.nodes.find(n => n.id === member)
    if (!node?.components?.includes('kubernetes') || node.access || model.edges.some(e => e.kind === 'cluster-member' && e.from === member)) return model
    return appendAt(model, ['edges'], { from: root, to: member, kind: 'cluster-member' })
  }
  if (!edge) return model
  const next = removeAt(model, ['edges'], position)
  if (root === null) return next
  const index = next.nodes.findIndex(n => n.id === member)
  return updateAt(next, ['nodes', index, 'components'], next.nodes[index].components.filter(id => id !== 'kubernetes'))
}

export function rehost(model, index, runsOn, moveRelations) {
  const service = model.services[index]
  const next = updateAt(model, ['services', index, 'runsOn'], runsOn)
  if (!moveRelations) return next
  return { ...next, relations: next.relations.map(edge =>
    edge.kind === 'hosts' && edge.from === service.runsOn && edge.to === service.id ? { ...edge, from: runsOn } : edge) }
}
