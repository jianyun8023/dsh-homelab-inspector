import test from 'node:test'
import assert from 'node:assert/strict'
import { panelAddress, panelRoute, createPanelNavigation, analysisPrompt, inventoryDraftPrompt, PANEL_GROUPS, PANEL_PAGES } from '../src/client/panel-routes.js'
import { readToolRecord } from '../src/client/tool-record.js'
import { createHomelabApi } from '../src/client/homelab-api.js'
import { createConfigApi } from '../src/client/config-api.js'
import { createEngineStatusLoader } from '../src/client/engine-status.js'
import { COMPONENTS } from '../src/registry/components.js'
import { Config, HomelabGateway } from '../lib/index.js'
import { apply as applyTools } from '../lib/tools.js'
import fs from 'node:fs'

test('资源地址携带节点身份，恢复不依赖易失的 navigation params', () => {
  assert.deepEqual(panelRoute(panelAddress('node', 'node/a 空格')), { page: 'node', target: 'node/a 空格' })
  assert.deepEqual(panelRoute('dsh-page://nestwatch'), { page: 'overview' })
  assert.equal(panelRoute('https://example.com/node/a'), null)
  assert.equal(panelRoute('dsh-resource://nestwatch/unknown'), null)
  assert.equal(panelRoute('dsh-resource://nestwatch/node/%zz'), null)
})

test('主区导航默认设备，返回对话后保留路由，刷新恢复节点身份', () => {
  const values = new Map()
  const storage = { getItem: (key) => values.get(key), setItem: (key, value) => values.set(key, value) }
  const navigation = createPanelNavigation(storage)
  assert.equal(navigation.getSnapshot().page, 'nodes')
  let updates = 0
  const unsubscribe = navigation.subscribe(() => updates++)
  navigation.open('node', 'node/a 空格')
  assert.equal(updates, 1)
  assert.deepEqual(createPanelNavigation(storage).getSnapshot(), { page: 'node', target: 'node/a 空格' })
  unsubscribe()
  navigation.open('storage')
  assert.equal(updates, 1)
  values.set('nestwatch.main.route', 'https://invalid.example')
  assert.equal(createPanelNavigation(storage).getSnapshot().page, 'nodes')
})

test('分析草稿携带真实证据标识，不包含原始输出或设备写操作建议', () => {
  const detail = { id: 'lab-pve', name: 'PVE', latest: [{ runId: 42, observedAt: '2026-11-16T00:00:00Z', configVersion: 'v2', status: 'warn', checks: [{ checkId: 'proxmox-ve.capacity', status: 'warn' }], rawOutput: 'raw log' }] }
  const prompt = analysisPrompt(detail)
  const evidence = JSON.parse(prompt.slice(prompt.indexOf('{')))
  assert.equal(evidence.target, 'lab-pve')
  assert.equal(evidence.latest[0].runId, 42)
  assert.equal(evidence.latest[0].configVersion, 'v2')
  assert.equal(evidence.latest[0].checks[0].checkId, 'proxmox-ve.capacity')
  assert.equal(prompt.includes('raw log'), false)
  assert.match(prompt, /仅执行只读检查，不执行修复/)
})

const recorded = (name, value, extra = {}) => ({ name, content: [{ type: 'text', text: JSON.stringify(value) }], call: { argsRaw: '{"target":"lab-pve"}' }, ...extra })
test('聊天卡片区分调用阶段、入队、完成、不完整与解析错误', () => {
  assert.equal(readToolRecord('preparing', {}).status, '准备参数')
  assert.equal(readToolRecord('start', {}).status, '读取中')
  const block = recorded('homelab_run_check', { id: 42, configVersion: 'v1' })
  const snapshot = structuredClone(block)
  assert.deepEqual(readToolRecord('result', block), { raw: block.content[0].text, status: '已入队', error: false, incomplete: false, warnings: [], target: 'lab-pve', runId: '42', at: undefined, configVersion: 'v1', nodes: undefined, stale: undefined, anomalies: undefined, checks: [], evidence: [] })
  assert.deepEqual(block, snapshot)
  assert.equal(readToolRecord('result', recorded('homelab_run_status', { id: 42, status: 'finished' })).status, '执行完成')
  assert.equal(readToolRecord('result', recorded('homelab_run_status', { status: 'failed' })).error, true)
  assert.equal(readToolRecord('result', recorded('homelab_run_status', { status: 'finished', valid: false })).incomplete, true)
  const overview = readToolRecord('result', recorded('homelab_overview', { config: { version: 'v2' }, nodes: [{ stale: true }] }))
  assert.equal(overview.configVersion, 'v2')
  assert.equal(overview.stale, 1)
  const partial = readToolRecord('result', recorded('homelab_metrics_read', { complete: false, warnings: ['数据缺口'] }))
  assert.equal(partial.incomplete, true)
  assert.deepEqual(partial.warnings, ['数据缺口'])
  for (const value of [null, [], 'invalid']) assert.equal(readToolRecord('result', recorded('homelab_overview', value)).error, true)
  assert.equal(readToolRecord('result', { content: [{ type: 'text', text: 'broken JSON' }] }).status, '结果无法解析')
  assert.equal(readToolRecord('result', recorded('homelab_overview', {}, { isError: true })).status, '调用失败')
})

/** 只带最小 Context 的网关替身：继承真实原型，才能走到引擎 getter 与 request 分发。 */
function fakeGateway(services) {
  const gateway = Object.create(HomelabGateway.prototype)
  gateway.context = { get: (name) => services[name] }
  return gateway
}

const settingsSource = fs.readFileSync(new URL('../src/client/components/Settings.jsx', import.meta.url), 'utf8')

test('设置页只读引擎状态，不再保存 Collector 地址', async () => {
  const status = {
    state: 'ready',
    repoRoot: '/srv/nestwatch',
    dataDir: '/data/nestwatch',
    databasePath: '/data/nestwatch/collector.db',
    inventoryPath: '/srv/nestwatch/inventory.yaml',
    inventory: { version: 'inventory-v3-sha256-abc', digest: 'sha256:abc', state: 'active', nodes: 11, targets: 23, modules: 9 },
    lastRun: { id: 42, status: 'finished', startedAt: '2026-11-16T00:00:00Z', finishedAt: '2026-11-16T00:00:04Z', error: null },
    nextScheduledAt: '2026-11-16T01:00:00Z',
    error: null
  }
  let calls = 0
  const api = createHomelabApi({ 'engine-status': async () => { calls++; return status } })
  assert.deepEqual(await api.call('homelab/engine-status'), status)
  assert.equal(calls, 1)
  assert.throws(() => api.call('homelab/settings', { endpoint: '/tmp/collector.sock' }), /未知 Homelab Remote/)
  // 连接地址与迁移开关随 HTTP 采集器一起删除，配置里不再有这两个键。
  assert.equal('collectorEndpoint' in Config({}), false)
  assert.equal('engine' in Config({}), false)
  assert.equal(Config({}).repoRoot, '')
  assert.equal(Config({ checkTimeoutSeconds: 90 }).checkTimeoutSeconds, 90)
  // 设置页展示真实路径、inventory 摘要、最近运行、下次计划与错误，并只能刷新状态。
  assert.match(settingsSource, /刷新状态/)
  assert.match(settingsSource, /engineStatus/)
  for (const field of ['state', 'repoRoot', 'dataDir', 'databasePath', 'inventoryPath', 'inventory', 'lastRun', 'nextScheduledAt', 'error']) {
    assert.match(settingsSource, new RegExp(`status\\.${field}`), `设置页应展示 ${field}`)
  }
  assert.doesNotMatch(settingsSource, /collectorEndpoint|onSave|测试已保存连接/)
})

test('Agent 工具与 UI 通过同一个插件内引擎读取数据', async () => {
  const seen = []
  const engine = {
    overview: async () => { seen.push(['overview']); return { generatedAt: '2026-11-16T00:00:00Z', nodes: [] } },
    runStatus: async (request) => { seen.push(['run-status', request]); return { id: request.id, status: 'finished' } },
    engineStatus: async () => { seen.push(['engine-status']); return { state: 'ready' } }
  }
  const gateway = fakeGateway({ nestwatchCollector: engine })
  assert.deepEqual(await HomelabGateway.prototype.overview.call(gateway), { generatedAt: '2026-11-16T00:00:00Z', nodes: [] })
  assert.deepEqual(await HomelabGateway.prototype.engineStatus.call(gateway), { state: 'ready' })
  const definitions = []
  applyTools({ homelab: gateway, tools: { register: (tool) => definitions.push(tool) } })
  const status = definitions.find((tool) => tool.name === 'homelab_run_status')
  assert.deepEqual(JSON.parse(await status.execute({ id: 42 }, {})), { id: 42, status: 'finished' })
  assert.deepEqual(seen, [['overview'], ['engine-status'], ['run-status', { id: 42 }]])
  await assert.rejects(() => gateway.request('unknown-endpoint'), /未知 Homelab RPC/)
})

test('引擎未启动时网关显式失败，不返回空数据', async () => {
  const gateway = fakeGateway({})
  await assert.rejects(() => HomelabGateway.prototype.overview.call(gateway), /采集引擎未启动/)
  await assert.rejects(() => HomelabGateway.prototype.engineStatus.call(gateway), /采集引擎未启动/)
})

test('engine-status 客户端解包 RemoteResult 并显式暴露失败', async () => {
  const status = { state: 'ready', repoRoot: '/srv', dataDir: '/data', databasePath: '/data/db', inventoryPath: '/srv/inventory.yaml', inventory: null, lastRun: null, nextScheduledAt: null, error: null }
  const ok = createEngineStatusLoader({ call: async () => ({ ok: true, value: status }) })
  assert.deepEqual(await ok(), status)
  const failed = createEngineStatusLoader({ call: async () => ({ ok: false, error: { message: 'engine_unavailable' } }) })
  await assert.rejects(() => failed(), /engine_unavailable/)
  const broken = createEngineStatusLoader({ call: async () => undefined })
  await assert.rejects(() => broken(), /读取引擎状态失败/)
})

test('每个工作台视图只归属一个入口，原有资源链接仍可直达', () => {
  assert.deepEqual(PANEL_GROUPS.find((group) => group.label === '硬盘').pages, ['storage'])
  assert.deepEqual(PANEL_GROUPS.find((group) => group.label === '备份与同步').pages, ['protection'])
  const pages = PANEL_GROUPS.flatMap((group) => group.pages)
  assert.deepEqual(pages.sort(), Object.keys(PANEL_PAGES).filter((key) => key !== 'node').sort())
  for (const page of pages) assert.equal(panelRoute(panelAddress(page)).page, page)
})

test('巡检配置是独立驾驶舱页面，路由可持久化且不需要 target', () => {
  assert.equal(PANEL_PAGES.config, '巡检配置')
  assert.deepEqual(panelRoute(panelAddress('config')), { page: 'config', target: undefined })
  const values = new Map()
  const storage = { getItem: (key) => values.get(key), setItem: (key, value) => values.set(key, value) }
  const navigation = createPanelNavigation(storage)
  navigation.open('config')
  assert.deepEqual(createPanelNavigation(storage).getSnapshot(), { page: 'config', target: undefined })
  assert.equal(values.get('nestwatch.main.route'), 'dsh-resource://nestwatch/config')
})

test('AI 草稿提示词要求只读会话输出 inventory v3 草稿，不写文件', () => {
  const prompt = inventoryDraftPrompt('  异地站新增一台 NAS  ')
  assert.match(prompt, /inventory\.yaml v3 草稿/)
  assert.match(prompt, /输出一个 YAML 代码块/)
  assert.match(prompt, /不要调用任何工具/)
  assert.match(prompt, /schemaVersion: 3/)
  assert.doesNotMatch(prompt, /schemaVersion: 2/)
  // v3 没有 checks 分区与 services[].kind，巡检目标由 components 推导。
  assert.match(prompt, /没有 checks 分区，services 没有 kind 字段/)
  assert.match(prompt, /nodes 与 services 用 components 列出运行的组件，巡检目标由此推导/)
  assert.match(prompt, /protectionJobs\.source 必须是声明了对应组件的节点/)
  assert.match(prompt, /protectionJobs\.category 只能是 backup \/ sync \/ telemetry/)
  // 组件 id 列表来自注册表，挂载位置与 attach 一致。
  assert.ok(prompt.includes(`只能使用这些组件 id：${COMPONENTS.map((entry) => entry.id).join(', ')}`))
  assert.match(prompt, /scrutiny 只能写在 services 上，其余只能写在 nodes 上/)
  assert.deepEqual(COMPONENTS.filter((entry) => entry.attach.includes('service')).map((entry) => entry.id), ['scrutiny'])
  assert.ok(COMPONENTS.every((entry) => entry.id === 'scrutiny' || entry.attach.join() === 'node'))
  assert.match(prompt, /高级 YAML/)
  assert.match(prompt, /变更描述：异地站新增一台 NAS$/)
  assert.equal(inventoryDraftPrompt(undefined).endsWith('变更描述：'), true)
  const withYaml = inventoryDraftPrompt('新增 NAS', 'schemaVersion: 3\nsites: []\n')
  assert.match(withYaml, /当前 inventory\.yaml：/)
  assert.match(withYaml, /schemaVersion: 3\nsites: \[\]/)
})

test('config API 解包 RemoteResult，失败与缺值都变成显式异常', async () => {
  const calls = []
  const api = { async call(endpoint, payload) {
    calls.push([endpoint, payload])
    if (endpoint === 'homelab/config-read') return { ok: true, value: { yaml: 'schemaVersion: 3', source: 'bundled', version: 'inventory-v3-sha256-abc', digest: 'sha256:abc', inventoryPath: '/data/workspace/inventory.yaml', workspacePath: '/data/workspace' } }
    if (endpoint === 'homelab/config-validate') return { ok: true, value: { ok: true, issues: [], version: 'v2', digest: 'sha256:def', changed: true, files: [{ path: 'checks/proxmox-ve/hosts.conf', content: 'lab-pve\n' }], warnings: ['配置将生成 1 个文件'] } }
    if (endpoint === 'homelab/config-save') return { ok: false, error: { message: 'invalid_config: module proxmox-ve 没有目标' } }
    if (endpoint === 'homelab/config-reset') return { ok: false, error: { message: 'config_unavailable' } }
    throw new Error(`未知 endpoint：${endpoint}`)
  } }
  const config = createConfigApi(api)
  assert.equal((await config.read()).workspacePath, '/data/workspace')
  const validation = await config.validate('sites: []')
  assert.equal(validation.changed, true)
  assert.equal(validation.files.length, 1)
  assert.deepEqual(calls[1], ['homelab/config-validate', { yaml: 'sites: []' }])
  await assert.rejects(() => config.save('sites: []'), /invalid_config/)
  assert.deepEqual(calls[2], ['homelab/config-save', { yaml: 'sites: []' }])
  await assert.rejects(() => config.reset(), /config_unavailable/)
  await assert.rejects(() => config.validate(null), /yaml 必须是字符串/)
  await assert.rejects(() => config.save(undefined), /yaml 必须是字符串/)
  const broken = createConfigApi({ call: async () => undefined })
  await assert.rejects(() => broken.read(), /Remote 未返回结果/)
  assert.throws(() => createConfigApi(null), /缺少 Remote 客户端/)
})

const configEditorSource = fs.readFileSync(new URL('../src/client/components/ConfigEditor.jsx', import.meta.url), 'utf8')
const panelSource = fs.readFileSync(new URL('../src/client/panel-routes.js', import.meta.url), 'utf8')

test('巡检配置页表单为主、高级 YAML 兜底，并通过 props 调用配置 API', () => {
  assert.match(configEditorSource, /nw-config-page/)
  assert.match(configEditorSource, /CONFIG_SECTIONS\.map/)
  assert.match(configEditorSource, /高级 YAML/)
  assert.match(configEditorSource, /恢复默认/)
  assert.match(configEditorSource, /window\.confirm\(/)
  // 修改后 debounce 400ms 校验；只有 ok && changed 才能保存。
  assert.match(configEditorSource, /VALIDATE_DEBOUNCE_MS = 400/)
  assert.match(configEditorSource, /canSave\(validation\)/)
  assert.match(configEditorSource, /config\.validate\(/)
  assert.match(configEditorSource, /config\.save\(yamlText\)/)
  assert.match(configEditorSource, /config\.reset\(\)/)
  // 解析失败只提示，不覆盖模型。
  assert.match(configEditorSource, /modelFromYaml\(yamlText\)/)
  assert.match(configEditorSource, /未覆盖/)
  // 配置 API 由 props 注入，组件不直接访问 RPC 白名单或 Typert 产物。
  assert.match(configEditorSource, /from '\.\.\/config-model\.js'/)
  assert.doesNotMatch(configEditorSource, /homelab-api|typert|fetch\(|XMLHttpRequest/)
  // demo 模式不调用配置 API。
  assert.match(configEditorSource, /DEMO 模式不支持修改配置/)
  assert.match(configEditorSource, /if \(demoMode\) return/)
  assert.match(configEditorSource, /if \(!demoMode\) void load\(\)/)
  assert.match(configEditorSource, /DEMO 模式不可用/)
  // AI 草稿只启动会话，不写配置。
  assert.match(configEditorSource, /onAiDraft\(description, yamlText\)/)
  assert.match(configEditorSource, /只读 Agent/)
  // 可访问性：表单控件都有 label / aria-label。
  assert.match(configEditorSource, /aria-label=\{label\}/)
  assert.match(configEditorSource, /aria-label="配置编辑模式"/)
})

test('驾驶舱导航接入巡检配置页，主入口注入配置 API 与只读 AI 草稿会话', () => {
  const cockpitSource = fs.readFileSync(new URL('../src/client/components/Cockpit.jsx', import.meta.url), 'utf8')
  const mainSource = fs.readFileSync(new URL('../src/client/main.jsx', import.meta.url), 'utf8')
  assert.match(panelSource, /config: '巡检配置'/)
  assert.match(cockpitSource, /import \{ ConfigEditor \} from '\.\/ConfigEditor\.jsx'/)
  assert.match(cockpitSource, /page === 'config' \|\| hasDraft/)
  assert.match(cockpitSource, /<ConfigEditor config=\{config\} demoMode=\{demoMode\} onAiDraft=\{onAiDraft\} onDraftChange=\{setHasDraft\}/)
  assert.match(mainSource, /import \{ createConfigApi \} from '\.\/config-api\.js'/)
  assert.match(mainSource, /demoMode \? null : createConfigApi\(api\)/)
  assert.match(mainSource, /config=\{configApi\}/)
  assert.match(mainSource, /onAiDraft=\{\(description, yaml\) => ctx\.uiWorkspace\.startSession\(undefined, \{ agentPreset: 'homelab-config-draft', prompt: inventoryDraftPrompt\(description, yaml\), whenDraftExists: 'append' \}\)\}/)
})
