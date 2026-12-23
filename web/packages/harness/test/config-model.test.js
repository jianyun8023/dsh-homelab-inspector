import { providerForms, PROVIDERS, providerRule } from '../lib/registry/runtime.js'
import fs from 'node:fs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  CONFIG_SECTIONS,
  protectionFields,
  switchProvider,
  SCHEMA_VERSION,
  appendAt,
  appendSelectorLabel,
  canSave,
  createEmptyModel,
  fieldInputValue,
  formatList,
  formatSelector,
  generatedFileCount,
  issueSection,
  issuesBySection,
  modelFromYaml,
  nestedFields,
  normalizeModel,
  optionValues,
  parseList,
  removeAt,
  removeSelectorLabel,
  saveDisabledReason,
  sectionById,
  sectionLabel,
  selectorEntries,
  tableFields,
  updateAt,
  updateField,
  updateSelectorLabel,
  updateSelectorValue,
  validationSummary,
  yamlFromModel
} from '../src/client/config-model.js'

// 覆盖 inventory v2 的全部可编辑分区，包含多标签 selector、服务端点与保护任务扩展字段。
const SAMPLE = `schemaVersion: 3
sites:
  - id: main
    name: 主站
    cidrs: [192.0.2.0/24, 203.0.113.0/24]
nodes:
  - id: lab-switch
    name: 主站交换机
    site: main
    address: 192.0.2.254
    x: 120
    y: 120
  - id: lab-pve
    name: 主站 PVE
    site: main
    address: 192.0.2.2
    components: [proxmox-ve]
    x: 120
    y: 260
    observability:
      prometheus:
        selectors:
          - { job: pve-exporter, id: node/pve }
      loki:
        selectors: [{ host: lab-pve }]
edges:
  - { from: lab-switch, to: lab-pve, kind: lan, label: 10GbE }
services:
  - id: smart
    name: Scrutiny
    runsOn: lab-pve
    components: [scrutiny]
    endpoints:
      - { protocol: https, host: smart.example.com, port: 443 }
relations:
  - { from: lab-pve, to: smart, kind: hosts, protocol: kubernetes }
protectionJobs:
  - jobId: pve-main-pbs
    provider: proxmox-pbs
    category: backup
    name: 主站 PVE → PBS
    source: lab-pve
    target: pbs
    timezone: Asia/Shanghai
    schedule: "02:00"
    rpoSeconds: 86400
    included:
      - { id: "100", kind: ct, name: CT 100 PostgreSQL }
`

const model = () => modelFromYaml(SAMPLE)

test('YAML ↔ 模型往返保留全部 v3 分区、组件与保护任务扩展字段', () => {
  const parsed = model()
  assert.equal(parsed.schemaVersion, 3)
  assert.deepEqual(parsed.nodes[1].components, ['proxmox-ve'])
  assert.deepEqual(parsed.services[0].components, ['scrutiny'])
  assert.equal('checks' in parsed, false)
  assert.equal(parsed.sites[0].cidrs.length, 2)
  assert.deepEqual(parsed.nodes[1].observability.prometheus.selectors[0], { job: 'pve-exporter', id: 'node/pve' })
  assert.equal(parsed.services[0].endpoints[0].port, 443)
  assert.equal(parsed.protectionJobs[0].included[0].name, 'CT 100 PostgreSQL')
  assert.deepEqual(modelFromYaml(yamlFromModel(parsed)), parsed)
})

test('解析失败与结构非法都显式报错，不返回半成品模型', () => {
  assert.throws(() => modelFromYaml('nodes: [1'), /YAML 解析失败/)
  assert.throws(() => modelFromYaml('- 1\n- 2'), /inventory 必须是 YAML 映射/)
  assert.throws(() => modelFromYaml(''), /inventory 必须是 YAML 映射/)
})

test('normalizeModel 补齐缺失分区、默认 schemaVersion 并保留未知分区', () => {
  const normalized = normalizeModel({ sites: [{ id: 'a', name: 'A' }], extra: { keep: true } })
  assert.equal(normalized.schemaVersion, SCHEMA_VERSION)
  for (const section of ['sites', 'nodes', 'edges', 'services', 'relations', 'protectionJobs']) {
    assert.ok(Array.isArray(normalized[section]), `${section} 应为数组`)
  }
  assert.deepEqual(normalized.extra, { keep: true })
  assert.equal('checks' in createEmptyModel(), false)
  assert.equal(createEmptyModel().schemaVersion, 3)
})

test('分区 schema 的表格字段都能由 createRow 提供，嵌套字段单独渲染', () => {
  for (const section of CONFIG_SECTIONS) {
    const row = section.createRow()
    for (const field of tableFields(section)) assert.ok(field.key in row, `${section.id}.${field.key} 应有默认值`)
    assert.ok(section.label && section.singular, `${section.id} 需要中文标签`)
  }
  assert.deepEqual(nestedFields(sectionById('nodes')).map((field) => field.key), ['observability'])
  assert.deepEqual(nestedFields(sectionById('services')).map((field) => field.key), ['endpoints'])
  assert.equal(sectionById('missing'), null)
  assert.equal(sectionLabel('protectionJobs'), '保护任务')
  assert.equal(sectionLabel('unknown'), '全局')
})

test('表单字段写入是不可变的，并支持嵌套 selector 路径', () => {
  const before = model()
  const renamed = updateField(before, 'nodes', 0, 'name', '主站核心交换机')
  assert.equal(renamed.nodes[0].name, '主站核心交换机')
  assert.equal(before.nodes[0].name, '主站交换机')
  assert.notEqual(renamed.nodes, before.nodes)
  assert.equal(renamed.sites, before.sites, '未触及的分区保持同一引用')
  const relabeled = updateAt(before, ['nodes', 1, 'observability', 'prometheus', 'selectors', 0, 'job'], 'node-exporter')
  assert.equal(relabeled.nodes[1].observability.prometheus.selectors[0].job, 'node-exporter')
  assert.equal(before.nodes[1].observability.prometheus.selectors[0].job, 'pve-exporter')
})

test('增删行覆盖分区与嵌套数组', () => {
  const before = model()
  const withSite = appendAt(before, ['sites'], { id: 'edge', name: '异地站', cidrs: [] })
  assert.equal(withSite.sites.length, 2)
  assert.equal(before.sites.length, 1)
  const withoutRelation = removeAt(before, ['relations'], 0)
  assert.deepEqual(withoutRelation.relations, [])
  const withEndpoint = appendAt(before, ['services', 0, 'endpoints'], { protocol: 'http', host: 'smart.local', port: 80 })
  assert.equal(withEndpoint.services[0].endpoints.length, 2)
  assert.equal(before.services[0].endpoints.length, 1)
  const removedEndpoint = removeAt(withEndpoint, ['services', 0, 'endpoints'], 0)
  assert.deepEqual(removedEndpoint.services[0].endpoints.map((endpoint) => endpoint.port), [80])
})

test('selector 按标签键值对增删改，保持多标签与顺序', () => {
  const selectors = [{ job: 'pve-exporter', id: 'node/pve' }]
  assert.deepEqual(selectorEntries(selectors[0]), [['job', 'pve-exporter'], ['id', 'node/pve']])
  assert.equal(formatSelector(selectors[0]), 'job=pve-exporter, id=node/pve')
  assert.deepEqual(selectorEntries(null), [])
  const relabeled = updateSelectorLabel(selectors, 0, 0, 'export_job')
  assert.deepEqual(Object.keys(relabeled[0]), ['export_job', 'id'])
  const revalued = updateSelectorValue(selectors, 0, 1, 'node/edge-pve')
  assert.equal(revalued[0].id, 'node/edge-pve')
  assert.equal(selectors[0].id, 'node/pve', '原数组不被修改')
  const appended = appendSelectorLabel(selectors, 0)
  assert.deepEqual(Object.keys(appended[0]), ['job', 'id', ''])
  assert.deepEqual(removeSelectorLabel(selectors, 0, 0), [{ id: 'node/pve' }])
})

test('列表字段与控件输入按字段类型转换', () => {
  assert.deepEqual(parseList(' a, b ,, c '), ['a', 'b', 'c'])
  assert.deepEqual(parseList(''), [])
  assert.equal(formatList(['a', 'b']), 'a, b')
  assert.equal(formatList(undefined), '')
  const listField = { key: 'cidrs', kind: 'list' }
  const numberField = { key: 'x', kind: 'number' }
  const textField = { key: 'name', kind: 'text' }
  assert.deepEqual(fieldInputValue(listField, '192.0.2.0/24, 198.51.100.0/24'), ['192.0.2.0/24', '198.51.100.0/24'])
  assert.equal(fieldInputValue(numberField, ''), undefined)
  assert.equal(fieldInputValue(numberField, '12'), 12)
  assert.equal(fieldInputValue(numberField, 12), 12)
  assert.equal(fieldInputValue(textField, '主站'), '主站')
})

test('下拉选项来自模型本身，缺 id 的行不进入候选', () => {
  const current = model()
  current.services.push({ id: 'no-id-service' }, { name: '缺 id 的服务' })
  assert.deepEqual(optionValues(current, 'sites'), ['main'])
  assert.deepEqual(optionValues(current, 'nodes'), ['lab-switch', 'lab-pve'])
  assert.deepEqual(optionValues(current, 'targets'), ['lab-switch', 'lab-pve', 'smart', 'no-id-service'])
  assert.deepEqual(optionValues(current, 'categories'), ['backup', 'sync', 'telemetry'])
  // 组件选项来自注册表：scrutiny 只出现在服务的选项里。
  assert.ok(optionValues(current, 'nodeComponents').includes('proxmox-ve'))
  assert.equal(optionValues(current, 'nodeComponents').includes('scrutiny'), false)
  assert.deepEqual(optionValues(current, 'serviceComponents'), ['scrutiny'])
  assert.deepEqual(optionValues(current, 'unknown'), [])
  assert.deepEqual(optionValues(null, 'nodes'), [])
})

test('只有 ok 且 changed 才允许保存，并给出禁用原因', () => {
  assert.equal(canSave(null), false)
  assert.equal(canSave({ ok: false, changed: true }), false)
  assert.equal(canSave({ ok: true, changed: false }), false)
  assert.equal(canSave({ ok: true, changed: true }), true)
  assert.equal(saveDisabledReason(null), '等待校验结果')
  assert.equal(saveDisabledReason({ ok: false, changed: false }), '校验未通过，不能保存')
  assert.equal(saveDisabledReason({ ok: true, changed: false }), '与当前生效配置一致，没有需要保存的变更')
  assert.equal(saveDisabledReason({ ok: true, changed: true }), null)
  assert.equal(saveDisabledReason({ ok: true, changed: true }, true), 'DEMO 模式不支持修改配置')
})

test('校验摘要展示 issues 数、生成文件数与 warnings 无关的保存状态', () => {
  assert.deepEqual(validationSummary(null), { tone: 'gray', label: '尚未校验', detail: '' })
  const failed = validationSummary({ ok: false, issues: [{ path: '', message: 'x' }, { path: '', message: 'y' }], files: [], warnings: [], changed: false })
  assert.equal(failed.tone, 'red')
  assert.equal(failed.label, '校验未通过')
  assert.match(failed.detail, /2 个问题/)
  const unchanged = validationSummary({ ok: true, issues: [], files: [{ path: 'a' }], warnings: [], changed: false })
  assert.equal(unchanged.label, '与当前生效配置一致')
  const ready = validationSummary({ ok: true, issues: [], files: [{ path: 'a' }, { path: 'b' }], warnings: ['w'], changed: true })
  assert.equal(ready.tone, 'green')
  assert.equal(ready.label, '校验通过，可保存')
  assert.match(ready.detail, /2 个目标清单文件/)
  assert.equal(generatedFileCount({ files: [{ path: 'a' }] }), 1)
  assert.equal(generatedFileCount(null), 0)
})

test('服务端 issue 消息映射到表单分区，无法归类时为全局', () => {
  const cases = [
    ['node lab-pve 引用了未知 site main', 'nodes'],
    ['node lab-pve 的 prometheus selector 含非法标签 "bad-label"', 'nodes'],
    ['重复的 site：main', 'sites'],
    ['site 的 id 与 name 必填', 'sites'],
    ['service smart 的 endpoint 无效', 'services'],
    ['service smart 引用了未知 node k3s', 'services'],
    ['edge 引用了未知 node home-x', 'edges'],
    ['relation 引用了未知资源 smart', 'relations'],
    ['node lab-pve 声明了未登记的组件 docker', 'nodes'],
    ['组件 scrutiny 不能声明在节点上（node lab-pve）', 'nodes'],
    ['组件 openwrt 不能声明在服务上（service smart）', 'services'],
    ['protection job pve-main-pbs 的 source lab-pve 没有声明组件 proxmox-ve', 'protectionJobs'],
    ['inventory 中没有节点或服务声明可巡检的组件', null],
    ['inventory 的 schemaVersion 必须为 3（当前 2）；本版本不兼容旧格式', null],
    ['protection job pve-main-pbs 定义不完整', 'protectionJobs'],
    ['inventory.yaml 格式无效', null]
  ]
  for (const [message, expected] of cases) assert.equal(issueSection({ path: '', message }), expected, message)
  assert.equal(issueSection({ path: 'nodes[0].site', message: '任意消息' }), 'nodes')
  assert.equal(issueSection({ path: '', message: '' }), null)
  assert.equal(issueSection(null), null)
  const grouped = issuesBySection([
    { path: '', message: '重复的 site：main' },
    { path: '', message: 'site 的 id 与 name 必填' },
    { path: '', message: 'inventory.yaml 格式无效' }
  ])
  assert.equal(grouped.sites.length, 2)
  assert.equal(grouped.nodes, undefined)
})

test('全部 Provider 的表单与注册规则、示例参数类型和来源限制一致', () => {
  const forms = providerForms()
  assert.deepEqual(forms.map(form => form.id), PROVIDERS)
  const model = modelFromYaml(fs.readFileSync(new URL('../../../../inventory.example.yaml', import.meta.url), 'utf8'))
  model.nodes.push({ id: 'custom-access', components: ['dsm'], access: { ssh: 'other' } })
  for (const job of model.protectionJobs) {
    const form = forms.find(item => item.id === job.provider)
    assert.deepEqual(form.params.map(param => param.key), Object.keys(providerRule(job.provider).params))
    for (const param of form.params) {
      const value = job.params[param.key]
      assert.ok(param.label)
      assert.equal(param.kind, Array.isArray(value) ? 'list' : typeof value === 'number' ? 'number' : 'text')
      assert.deepEqual(fieldInputValue(param, Array.isArray(value) ? formatList(value) : String(value)), value)
    }
    const fields = protectionFields(model, forms, form)
    const sources = fields.find(f => f.key === 'source').options
    assert.ok(sources.includes(job.source))
    assert.ok(!sources.includes('custom-access'))
    if (job.provider === 'dsm-cloud') assert.deepEqual(sources, ['lab-dsm'])
    const target = fields.find(f => f.key === 'target')
    if (job.provider === 'scrutiny') assert.deepEqual(target.options, ['smart'])
    else assert.equal(target.kind, 'text')
  }
})

test('切换 Provider 不改原对象，保留通用配置和仍受支持的参数', () => {
  const job = { provider: 'fnos-remote', params: { taskName: 'lab', storageName: 'nas' },
    included: [{ id: '1', kind: 'folder', name: 'lab' }], retention: { daily: 3 } }
  const next = switchProvider(job, providerForms().find(f => f.id === 'dsm-rsync'))
  assert.deepEqual(next, { ...job, provider: 'dsm-rsync', params: { taskName: 'lab' } })
  assert.equal(job.params.storageName, 'nas')
  const changed = switchProvider(next, providerForms().find(f => f.id === 'argocd'))
  assert.equal('params' in changed, false)
  assert.deepEqual(modelFromYaml(yamlFromModel({ protectionJobs: [changed] })).protectionJobs, [changed])
})
