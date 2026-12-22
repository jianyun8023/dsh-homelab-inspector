/**
 * 巡检配置（inventory.yaml v3）的客户端模型与表单 schema。
 *
 * 这里只放纯函数：YAML ↔ 模型转换、分区/字段 schema、不可变路径更新、selector
 * 键值对编辑与校验结果映射。组件只负责渲染，所有可测行为都在本模块里。
 * 字段结构以 `src/types.ts` 的 Site / InventoryNode / Service / CheckBinding /
 * Edge / Relation / ProtectionDefinition 与 `inventory.example.yaml` 为准，不臆造字段。
 * 巡检绑定由节点与服务的 components 推导，表单不再单独编辑 checks。
 */
import { parse, stringify } from 'yaml'
import { COMPONENTS } from '../registry/components.js'

export const SCHEMA_VERSION = 3

/** `src/collector/inventory.ts` 只接受这三类保护任务分类。 */
export const PROTECTION_CATEGORIES = ['backup', 'sync', 'telemetry']

/** inventory 中可观测性只登记这两类来源。 */
export const SELECTOR_SOURCES = [
  { id: 'prometheus', label: 'Prometheus' },
  { id: 'loki', label: 'Loki' }
]

/** 表单直接编辑的数组分区，顺序与 `inventory.yaml` 一致。 */
export const ARRAY_SECTIONS = ['sites', 'nodes', 'edges', 'services', 'relations', 'protectionJobs']

const ENDPOINT_FIELDS = [
  { key: 'protocol', label: '协议', kind: 'text', placeholder: 'https' },
  { key: 'host', label: '主机', kind: 'text', placeholder: 'smart.example.com' },
  { key: 'port', label: '端口', kind: 'number', min: 1, max: 65535 }
]

const ENDPOINT_ROW = () => ({ protocol: 'https', host: '', port: 443 })

/**
 * 分区 schema。`optionSource` 由 `optionValues()` 解析成下拉选项：
 * `sites` / `nodes` / `targets`（节点 + 服务）/ `categories`。
 */
export const CONFIG_SECTIONS = [
  {
    id: 'sites',
    label: '站点',
    singular: '站点',
    hint: '节点必须引用已存在的站点 id。',
    fields: [
      { key: 'id', label: 'ID', kind: 'text', placeholder: 'main' },
      { key: 'name', label: '名称', kind: 'text', placeholder: '主站' },
      { key: 'cidrs', label: 'CIDR', kind: 'list', placeholder: '192.0.2.0/24, 198.51.100.0/24' }
    ],
    createRow: () => ({ id: '', name: '', cidrs: [] })
  },
  {
    id: 'nodes',
    label: '节点',
    singular: '节点',
    hint: '组件决定巡检目标与保护来源，第一个组件决定图标；坐标用于拓扑布局；可观测性只登记显式 selector，不按地址猜测。',
    fields: [
      { key: 'id', label: 'ID', kind: 'text', placeholder: 'lab-pve' },
      { key: 'name', label: '名称', kind: 'text', placeholder: '主站 PVE' },
      { key: 'site', label: '站点', kind: 'select', optionSource: 'sites' },
      { key: 'address', label: '地址', kind: 'text', placeholder: '192.0.2.10' },
      { key: 'components', label: '组件', kind: 'multi', optionSource: 'nodeComponents', placeholder: '选择组件' },
      { key: 'x', label: 'X', kind: 'number' },
      { key: 'y', label: 'Y', kind: 'number' },
      { key: 'observability', label: '可观测性 selector', kind: 'selectors' }
    ],
    createRow: () => ({ id: '', name: '', site: '', address: '', components: [], x: 0, y: 0 })
  },
  {
    id: 'services',
    label: '服务',
    singular: '服务',
    hint: '服务声明的组件决定它是否被巡检；服务也可作为关系端点。',
    fields: [
      { key: 'id', label: 'ID', kind: 'text', placeholder: 'smart' },
      { key: 'name', label: '名称', kind: 'text', placeholder: 'Scrutiny' },
      { key: 'runsOn', label: '运行于', kind: 'select', optionSource: 'nodes' },
      { key: 'components', label: '组件', kind: 'multi', optionSource: 'serviceComponents', placeholder: '选择组件' },
      { key: 'endpoints', label: '端点', kind: 'rows', singular: '端点', fields: ENDPOINT_FIELDS, createRow: ENDPOINT_ROW }
    ],
    createRow: () => ({ id: '', name: '', runsOn: '', components: [], endpoints: [] })
  },
  {
    id: 'protectionJobs',
    label: '保护任务',
    singular: '保护任务',
    hint: '选择 Provider 后填写来源、参数与覆盖对象。保留策略可在高级 YAML 中维护。',
    fields: [
      { key: 'jobId', label: 'Job ID', kind: 'text', placeholder: 'pve-main-pbs' },
      { key: 'category', label: '分类', kind: 'select', optionSource: 'categories' },
      { key: 'provider', label: 'Provider', kind: 'select' },
      { key: 'name', label: '名称', kind: 'text', placeholder: '主站 PVE → PBS' },
      { key: 'source', label: '来源', kind: 'select' },
      { key: 'target', label: '目标', kind: 'text', placeholder: 'pbs' },
      { key: 'timezone', label: '时区', kind: 'text', placeholder: 'Asia/Shanghai' },
      { key: 'schedule', label: '计划', kind: 'text', placeholder: '02:00' },
      { key: 'rpoSeconds', label: 'RPO 秒', kind: 'number', min: 1 }
    ],
    createRow: () => ({ jobId: '', category: 'backup', provider: '', name: '', source: '', target: '', timezone: 'Asia/Shanghai', schedule: '', rpoSeconds: 86400 })
  },
  {
    id: 'edges',
    label: '连线',
    singular: '连线',
    hint: '连线两端必须是节点；kind 表达物理/虚拟/隧道等真实关系。',
    fields: [
      { key: 'from', label: '起点', kind: 'select', optionSource: 'nodes' },
      { key: 'to', label: '终点', kind: 'select', optionSource: 'nodes' },
      { key: 'kind', label: '类型', kind: 'text', placeholder: 'lan' },
      { key: 'label', label: '标签', kind: 'text', placeholder: '10GbE' }
    ],
    createRow: () => ({ from: '', to: '', kind: '', label: '' })
  },
  {
    id: 'relations',
    label: '关系',
    singular: '关系',
    hint: '关系可连接节点与服务，通常带 protocol。',
    fields: [
      { key: 'from', label: '起点', kind: 'select', optionSource: 'targets' },
      { key: 'to', label: '终点', kind: 'select', optionSource: 'targets' },
      { key: 'kind', label: '类型', kind: 'text', placeholder: 'hosts' },
      { key: 'protocol', label: '协议', kind: 'text', placeholder: 'kubernetes' }
    ],
    createRow: () => ({ from: '', to: '', kind: '', protocol: '' })
  }
]

export function sectionById(id) {
  return CONFIG_SECTIONS.find((section) => section.id === id) || null
}

/** 分区里需要整行渲染的字段（表格列）与嵌套字段（可观测性、端点）。 */
export function tableFields(section) {
  return section.fields.filter((field) => field.kind !== 'selectors' && field.kind !== 'rows')
}

export function nestedFields(section) {
  return section.fields.filter((field) => field.kind === 'selectors' || field.kind === 'rows')
}

/* -------------------------------------------------------------------------- */
/* 列表 / selector 基础工具                                                   */
/* -------------------------------------------------------------------------- */

/** 逗号分隔文本 ↔ 字符串数组（站点 CIDR 等）。 */
export function parseList(text) {
  if (Array.isArray(text)) return text.filter((item) => String(item).trim() !== '')
  return String(text ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '')
}

export function formatList(values) {
  return Array.isArray(values) ? values.join(', ') : ''
}

/** selector 是一个标签映射；表单按「标签 = 值」逐对编辑，保持多标签语义。 */
export function selectorEntries(selector) {
  if (!selector || typeof selector !== 'object' || Array.isArray(selector)) return []
  return Object.entries(selector).map(([label, value]) => [label, value === null || value === undefined ? '' : String(value)])
}

export function formatSelector(selector) {
  return selectorEntries(selector).map(([label, value]) => `${label}=${value}`).join(', ')
}

function selectorList(selectors) {
  return Array.isArray(selectors) ? selectors : []
}

function mapSelector(selectors, index, updater) {
  return selectorList(selectors).map((selector, position) => (position === index ? updater(selector) : selector))
}

export function updateSelectorLabel(selectors, index, labelIndex, label) {
  return mapSelector(selectors, index, (selector) => {
    const entries = selectorEntries(selector)
    return Object.fromEntries(entries.map(([name, value], position) => [position === labelIndex ? label : name, value]))
  })
}

export function updateSelectorValue(selectors, index, labelIndex, value) {
  return mapSelector(selectors, index, (selector) => {
    const entries = selectorEntries(selector)
    return Object.fromEntries(entries.map(([name, current], position) => [name, position === labelIndex ? value : current]))
  })
}

export function appendSelectorLabel(selectors, index) {
  return mapSelector(selectors, index, (selector) => ({ ...(selector || {}), '': '' }))
}

export function removeSelectorLabel(selectors, index, labelIndex) {
  return mapSelector(selectors, index, (selector) => Object.fromEntries(selectorEntries(selector).filter((_, position) => position !== labelIndex)))
}

/* -------------------------------------------------------------------------- */
/* 不可变路径更新                                                             */
/* -------------------------------------------------------------------------- */

/** 按路径写入值，返回新对象；用于 `['nodes', 3, 'site']` 这类表单更新。 */
export function updateAt(target, path, value) {
  const [head, ...rest] = path
  if (head === undefined) return value
  if (Array.isArray(target)) {
    const next = target.slice()
    next[head] = updateAt(target[head], rest, value)
    return next
  }
  const base = target && typeof target === 'object' ? target : {}
  return { ...base, [head]: updateAt(base[head], rest, value) }
}

/** 在路径指向的数组末尾追加一项。 */
export function appendAt(target, path, value) {
  const [head, ...rest] = path
  if (head === undefined) return [...(Array.isArray(target) ? target : []), value]
  if (Array.isArray(target)) {
    const next = target.slice()
    next[head] = appendAt(target[head], rest, value)
    return next
  }
  const base = target && typeof target === 'object' ? target : {}
  return { ...base, [head]: appendAt(base[head], rest, value) }
}

/** 删除路径指向数组中指定下标的一项。 */
export function removeAt(target, path, index) {
  const [head, ...rest] = path
  if (head === undefined) return (Array.isArray(target) ? target : []).filter((_, position) => position !== index)
  if (Array.isArray(target)) {
    const next = target.slice()
    next[head] = removeAt(target[head], rest, index)
    return next
  }
  const base = target && typeof target === 'object' ? target : {}
  return { ...base, [head]: removeAt(base[head], rest, index) }
}

/** 表单字段写入：`updateField(model, 'nodes', 1, 'name', 'x')`。 */
export function updateField(model, sectionId, index, key, value) {
  return updateAt(model, [sectionId, index, key], value)
}

/** 文本/数字控件输入 → 模型值。 */
export function fieldInputValue(field, raw) {
  if (field.kind === 'list') return parseList(raw)
  if (field.kind === 'number') {
    if (raw === '' || raw === undefined || raw === null) return undefined
    const number = typeof raw === 'number' ? raw : Number(raw)
    return Number.isFinite(number) ? number : undefined
  }
  return raw
}

/* -------------------------------------------------------------------------- */
/* 模型 / YAML                                                                */
/* -------------------------------------------------------------------------- */

/** 空模型：只保留 v3 必需分区，用于「新增全部」与测试。 */
export function createEmptyModel() {
  return { schemaVersion: SCHEMA_VERSION, sites: [], nodes: [], edges: [], services: [], relations: [], protectionJobs: [] }
}

/**
 * 把解析结果规范成表单模型：缺失的数组分区补空数组，非映射结构直接报错。
 * 未登记的分区（inventory 后续扩展字段）原样保留，保存时不会丢。
 */
export function normalizeModel(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('inventory 必须是 YAML 映射')
  const model = { ...raw }
  if (typeof model.schemaVersion !== 'number') model.schemaVersion = SCHEMA_VERSION
  for (const section of ARRAY_SECTIONS) if (!Array.isArray(model[section])) model[section] = []
  return model
}

/** 解析 YAML 文本为模型；解析失败抛错，由组件提示且不覆盖现有模型。 */
export function modelFromYaml(text) {
  let parsed
  try {
    parsed = parse(text)
  } catch (error) {
    throw new Error(`YAML 解析失败：${error?.message || error}`)
  }
  return normalizeModel(parsed)
}

/** 模型序列化为 YAML 文本（不折行，保持逐字段一行）。 */
export function yamlFromModel(model) {
  return stringify(model, { lineWidth: 0 })
}

/* -------------------------------------------------------------------------- */
/* 下拉选项                                                                   */
/* -------------------------------------------------------------------------- */

function idsOf(rows) {
  return (Array.isArray(rows) ? rows : []).map((row) => row?.id).filter((id) => typeof id === 'string' && id !== '')
}

/** 下拉选项来源：站点 id、节点 id、节点+服务 id、可挂在节点或服务上的组件、保护任务分类。 */
export function optionValues(model, source) {
  if (source === 'sites') return idsOf(model?.sites)
  if (source === 'nodes') return idsOf(model?.nodes)
  if (source === 'targets') return [...idsOf(model?.nodes), ...idsOf(model?.services)]
  if (source === 'nodeComponents') return COMPONENTS.filter((entry) => entry.attach.includes('node')).map((entry) => entry.id)
  if (source === 'serviceComponents') return COMPONENTS.filter((entry) => entry.attach.includes('service')).map((entry) => entry.id)
  if (source === 'categories') return [...PROTECTION_CATEGORIES]
  return []
}

/* -------------------------------------------------------------------------- */
/* 校验结果                                                                   */
/* -------------------------------------------------------------------------- */

export function protectionFields(model, forms, form) {
  return sectionById('protectionJobs').fields.map(field => {
    if (field.key === 'provider') return { ...field, options: forms.map(item => item.id) }
    if (field.key === 'source') {
      const nodes = model.nodes.filter(node => node && node.access == null &&
        (!form?.sourceComponent || node.components?.includes?.(form.sourceComponent)))
      return { ...field, options: idsOf(nodes) }
    }
    if (field.key === 'target' && form?.targetComponent) {
      const services = model.services.filter(service => service?.components?.includes?.(form.targetComponent))
      return { ...field, kind: 'select', options: idsOf(services) }
    }
    return field
  })
}

// 切换来源时只移除不再支持的专属参数，未在表单显示的保留策略等字段原样保留。
export function switchProvider(job, form) {
  const next = { ...job, provider: form.id }
  const keep = new Set(form.params.map(field => field.key))
  const params = Object.entries(job.params ?? {}).filter(([key]) => keep.has(key))
  if (params.length) next.params = Object.fromEntries(params)
  else delete next.params
  return next
}

export const COVERAGE_FIELDS = ['included', 'excluded'].map(key => ({
  key,
  label: key === 'included' ? '覆盖对象' : '排除对象',
  singular: key === 'included' ? '覆盖对象' : '排除对象',
  createRow: () => ({ id: '', kind: '', name: '' }),
  fields: ['ID', '类型', '名称', '说明'].map((label, i) => ({
    key: ['id', 'kind', 'name', 'reason'][i], label, kind: 'text', placeholder: label
  }))
}))

/** 只有「校验通过且相对当前生效配置有变更」才允许保存。 */
export function canSave(validation) {
  return Boolean(validation && validation.ok && validation.changed)
}

export function generatedFileCount(validation) {
  return Array.isArray(validation?.files) ? validation.files.length : 0
}

/** 保存按钮的禁用原因；返回 null 表示可以保存。 */
export function saveDisabledReason(validation, demoMode = false) {
  if (demoMode) return 'DEMO 模式不支持修改配置'
  if (!validation) return '等待校验结果'
  if (!validation.ok) return '校验未通过，不能保存'
  if (!validation.changed) return '与当前生效配置一致，没有需要保存的变更'
  return null
}

/** 校验状态摘要，供状态条与测试使用。 */
export function validationSummary(validation) {
  if (!validation) return { tone: 'gray', label: '尚未校验', detail: '' }
  if (!validation.ok) {
    const count = Array.isArray(validation.issues) ? validation.issues.length : 0
    return { tone: 'red', label: '校验未通过', detail: `${count} 个问题；无效配置不会落盘` }
  }
  if (!validation.changed) return { tone: 'gray', label: '与当前生效配置一致', detail: '没有需要保存的变更' }
  return { tone: 'green', label: '校验通过，可保存', detail: `将生成 ${generatedFileCount(validation)} 个目标清单文件` }
}

/**
 * 服务端 issue 目前只有 message（path 常为空）。按消息关键字归到分区，
 * 让表单能提示「哪一段有问题」；无法归类时返回 null（全局问题）。
 */
const SECTION_PATTERNS = [
  // 整份清单的问题（版本、缺少可巡检组件）不归到某个分区。
  [null, /schemaVersion|没有节点或服务声明可巡检的组件/],
  ['protectionJobs', /protection|保护任务/i],
  ['services', /service|endpoint|服务/i],
  ['edges', /edge|连线/i],
  ['relations', /relation|关系/i],
  ['nodes', /node|节点|组件|component/i],
  ['sites', /site|站点/i]
]

export function issueSection(issue) {
  const path = typeof issue?.path === 'string' ? issue.path : ''
  if (path) {
    const head = path.split(/[.[\]]/)[0]
    if (ARRAY_SECTIONS.includes(head)) return head
  }
  const message = typeof issue?.message === 'string' ? issue.message : ''
  for (const [section, pattern] of SECTION_PATTERNS) if (pattern.test(message)) return section
  return null
}

/** 分区 → issue 列表；用于在分区标题上标记错误数量。 */
export function issuesBySection(issues) {
  const grouped = {}
  for (const issue of Array.isArray(issues) ? issues : []) {
    const section = issueSection(issue)
    if (!section) continue
    grouped[section] = [...(grouped[section] || []), issue]
  }
  return grouped
}

export function sectionLabel(sectionId) {
  return sectionById(sectionId)?.label || '全局'
}
