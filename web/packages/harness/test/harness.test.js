import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { apply as applyTools } from '../lib/tools.js'
import { grafanaExploreUrl } from '../lib/collector/engine.js'
import { TYPERT } from '../lib/typert.host.js'
import { TYPERT_REMOTE } from '../lib/typert.remote-client.js'
import { createHomelabApi } from '../src/client/homelab-api.js'
import { createProjectionStore } from '../src/client/projection-store.js'
import { inventoryToFlowModel } from '../src/client/topology-model.js'

const dashboardSource = fs.readFileSync(new URL('../src/client/components/Cockpit.jsx', import.meta.url), 'utf8')
const topologySource = fs.readFileSync(new URL('../src/client/components/Topology.jsx', import.meta.url), 'utf8')
const sharedSource = fs.readFileSync(new URL('../src/client/components/shared.jsx', import.meta.url), 'utf8')
const storageSource = fs.readFileSync(new URL('../src/client/components/Storage.jsx', import.meta.url), 'utf8')
const protectionSource = fs.readFileSync(new URL('../src/client/components/Protection.jsx', import.meta.url), 'utf8')
const dnsSource = fs.readFileSync(new URL('../src/client/components/Dns.jsx', import.meta.url), 'utf8')
const browserEntrySource = fs.readFileSync(new URL('../src/client/main.jsx', import.meta.url), 'utf8')

function createClock() {
  let nextId = 1
  const timeouts = new Map()
  const intervals = new Map()
  const options = {
    setTimeout(fn) { const id = nextId++; timeouts.set(id, fn); return id },
    clearTimeout(id) { timeouts.delete(id) },
    setInterval(fn) { const id = nextId++; intervals.set(id, fn); return id },
    clearInterval(id) { intervals.delete(id) }
  }
  return {
    options,
    get pendingTimeouts() { return timeouts.size },
    async runNextTimeout() {
      const entry = timeouts.entries().next().value
      assert.ok(entry, '应存在待执行的轮询')
      timeouts.delete(entry[0])
      entry[1]()
      await new Promise((resolve) => setImmediate(resolve))
    }
  }
}

function lifecycleApi(statuses) {
  const calls = []
  const api = { async call(endpoint, payload) {
    calls.push({ endpoint, payload })
    if (endpoint === 'homelab/overview') return { ok: true, value: { generatedAt: '2026-08-24T00:00:00.000Z' } }
    if (endpoint === 'homelab/inventory') return { ok: true, value: { schemaVersion: 1, sites: [], nodes: [], edges: [], checks: [] } }
    if (endpoint === 'homelab/run') return { ok: true, value: { id: 42, position: 2 } }
    if (endpoint === 'homelab/run-status') {
      const value = statuses.shift()
      return value && Object.hasOwn(value, 'ok') ? value : { ok: true, value }
    }
    throw new Error(`unexpected endpoint: ${endpoint}`)
  } }
  return { api, calls }
}

test('Host 使用官方 Typert Remote，不再抢占 API Gateway 拦截器', () => {
  const hostSource = fs.readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')
  assert.doesNotMatch(hostSource, /rpc\.intercept|connection\.rpc/)
  const expected = ['ack-anomaly', 'config-read', 'config-reset', 'config-save', 'config-validate', 'engine-status', 'graph', 'history', 'inventory', 'logs-read', 'metrics-read', 'observability-context', 'overview', 'projection', 'protection', 'protection-execution', 'protection-history', 'protection-job', 'run', 'run-status', 'storage', 'storage-device', 'storage-read', 'target', 'unack-anomaly']
  assert.deepEqual(TYPERT.invocations.map((item) => item.method), expected)
  assert.deepEqual(TYPERT_REMOTE.descriptors.map((item) => item.id), TYPERT.invocations.map((item) => item.id))
  for (const invocation of TYPERT.invocations) {
    assert.equal(invocation.namespace, 'homelab')
    assert.equal(invocation.service, 'homelab')
    assert.equal(invocation.result.mode, 'strict')
    assert.deepEqual(invocation.cancellation, { parameter: 'signal' })
  }
})

test('只读 preset 仅注册 Homelab 只读工具', () => {
  const names = []
  applyTools({ homelab: { request() {} }, tools: { register: (definition) => names.push(definition.name) } })
  assert.deepEqual(names, ['homelab_overview', 'homelab_inventory', 'homelab_observability_context', 'homelab_metrics_read', 'homelab_logs_read', 'homelab_target', 'homelab_history', 'homelab_storage_overview', 'homelab_storage_read', 'homelab_run_check', 'homelab_run_status'])
})

test('只读 persona 强制摘要优先和范围化原始下钻', () => {
  // preset 声明由产品 bundle 承载；profile 只保留环境与边界覆盖。
  const persona = fs.readFileSync(new URL('../cordis.bundle.yml', import.meta.url), 'utf8')
  // 0.1.5 的 dsh-persona 配置拆分为 prefix/suffix，旧的 text 键不再被读取。
  assert.match(persona, /^\s+prefix: >-/m)
  assert.doesNotMatch(persona, /^\s+text: >-/m)
  assert.match(persona, /先读取 observability context 或 storage overview，再读取 summary/)
  assert.match(persona, /读取 raw 必须明确设置起止时间、字段\/标签/)
  assert.match(persona, /warnings、truncated 或 complete=false/)
})

test('Browser API 白名单转发可观测性 Remote', async () => {
  const calls = []
  const remote = {
    graph: (payload) => { calls.push(['graph', payload]); return 'graph' },
    'observability-context': (payload) => { calls.push(['context', payload]); return 'context' },
    'metrics-read': (payload) => { calls.push(['metrics', payload]); return 'metrics' },
    'logs-read': (payload) => { calls.push(['logs', payload]); return 'logs' },
    'storage-read': (payload) => { calls.push(['storage', payload]); return 'storage' }
  }
  const api = createHomelabApi(remote)
  assert.equal(await api.call('homelab/graph'), 'graph')
  assert.equal(await api.call('homelab/observability-context', { target: 'lab-pve' }), 'context')
  assert.equal(await api.call('homelab/metrics-read', { target: 'lab-pve' }), 'metrics')
  assert.equal(await api.call('homelab/logs-read', { target: 'lab-pve' }), 'logs')
  assert.equal(await api.call('homelab/storage-read', { source: 'smart', id: 'disk-1' }), 'storage')
  assert.deepEqual(calls, [
    ['graph', undefined],
    ['context', { target: 'lab-pve' }],
    ['metrics', { target: 'lab-pve' }],
    ['logs', { target: 'lab-pve' }],
    ['storage', { source: 'smart', id: 'disk-1' }]
  ])
})

test('Browser Bundle 注册原生主区、工具卡片与设置', () => {
  const source = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  assert.match(source, /sidebar\.panellist/)
  assert.match(browserEntrySource, /name: 'main', key: 'nestwatch'/)
  assert.doesNotMatch(source, /shell\.overlay/)
  assert.doesNotMatch(source, /sidebar\.right\.pane\.tab/)
  assert.match(source, /tool\.call\.toolview/)
  assert.match(source, /settings\.section/)
  assert.match(source, /homelab\/overview/)
  assert.match(source, /homelab\/run-status/)
  assert.match(source, /homelab\/inventory/)
  assert.match(source, /homelab\/history/)
})

test('生产 Bundle 不包含 DEMO fixture', () => {
  const source = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /DEMO_FIXTURE_SENTINEL_NESTWATCH/)
  assert.doesNotMatch(source, /demo-router-main/)
})

test('Cockpit 使用 Mantine 组件层并通过现有 style 注入保持单文件 Bundle', () => {
  assert.match(browserEntrySource, /MantineProvider/)
  assert.match(browserEntrySource, /@mantine\/core\/styles\.css/)
  assert.match(dashboardSource, /from '@mantine\/core'/)
  assert.match(dashboardSource, /from '@tabler\/icons-react'/)
})

test('节点详情展示可观测性映射状态，Grafana 跳转只来自 NESTWATCH_GRAFANA_URL', () => {
  assert.match(dashboardSource, /ObservabilityStatus/)
  assert.match(dashboardSource, /exploreUrl=\{detail\.grafanaExploreUrl\}/)
  assert.match(dashboardSource, /不会按地址自动猜测/)
  assert.match(dashboardSource, /未配置 NESTWATCH_GRAFANA_URL/)
  assert.doesNotMatch(dashboardSource, /https?:\/\/grafana\./)
  assert.equal(grafanaExploreUrl('https://grafana.example.com'), 'https://grafana.example.com/explore')
  assert.equal(grafanaExploreUrl('https://example.com/grafana/?orgId=1#x'), 'https://example.com/grafana/explore')
  assert.equal(grafanaExploreUrl(undefined), null)
  assert.equal(grafanaExploreUrl('  '), null)
  assert.equal(grafanaExploreUrl('javascript:alert(1)'), null)
  assert.equal(grafanaExploreUrl('not a url'), null)
})

test('详情容忍 Collector 对无检查项结果省略 checks', () => {
  assert.match(dashboardSource, /Array\.isArray\(result\.checks\)/)
  assert.match(dashboardSource, /无可用检查项；请查看采集错误或原始输出。/)
})

test('驾驶舱状态组件提供稳定的可访问性语义', () => {
  assert.match(sharedSource, /role="status" aria-live="polite"/)
  assert.match(sharedSource, /aria-busy=\{loading \|\| undefined\}/)
  assert.match(sharedSource, /role="alert" aria-live="assertive"/)
  assert.match(dashboardSource, /className="nw-content" aria-busy=\{!data && !error\}/)
  assert.match(dashboardSource, /<NodeList nodes=\{filtered\} loading=\{!overview\}/)
  assert.match(dashboardSource, /EventsPanel .*loading=\{!data\}/)
  assert.match(topologySource, /role="button" tabIndex=\{0\} aria-pressed=\{false\}/)
  assert.match(topologySource, /nodesFocusable=\{false\}/)
  assert.match(topologySource, /setAttribute\('aria-pressed', String\(selected === node.id\)\)/)
  assert.match(sharedSource, /aria-pressed=\{selected === node.id\}/)
  assert.match(storageSource, /aria-pressed=\{selectedKey === key\}/)
  assert.match(protectionSource, /aria-pressed=\{selected\}/)
  assert.match(dnsSource, /role="alert" aria-live="assertive"/)
})

test('Storage 通过独立只读 RPC 加载磁盘列表与设备历史', async () => {
  const calls = []
  const api = { async call(endpoint, payload) {
    calls.push({ endpoint, payload })
    if (endpoint === 'homelab/storage') return { ok: true, value: { generatedAt: '2026-08-25T12:00:00Z', duration: payload.duration, disks: [{ id: 'disk-1', source: 'smart', temperatureHistory: [] }] } }
    if (endpoint === 'homelab/storage-device') return { ok: true, value: { source: payload.source, id: payload.id, snapshots: [] } }
    throw new Error(`unexpected endpoint: ${endpoint}`)
  } }
  const store = createProjectionStore(api)
  await store.loadStorage('month')
  assert.equal(store.getSnapshot().storage.duration, 'month')
  assert.equal(store.getSnapshot().storageLoading, false)
  await store.loadStorageDevice('smart', 'disk-1')
  assert.equal(store.getSnapshot().storageDetail.id, 'disk-1')
  assert.deepEqual(calls, [
    { endpoint: 'homelab/storage', payload: { duration: 'month' } },
    { endpoint: 'homelab/storage-device', payload: { source: 'smart', id: 'disk-1' } }
  ])
})

test('Storage 快速切换磁盘和时间范围，先前请求迟到的结果或错误不能覆盖当前选择', async () => {
  const requests = []
  const store = createProjectionStore({ call: () => new Promise((resolve, reject) => requests.push({ resolve, reject })) })
  const week = store.loadStorage('week')
  const month = store.loadStorage('month')
  const first = store.loadStorageDevice('a', 'disk')
  const second = store.loadStorageDevice('b', 'disk')
  const last = store.loadStorageDevice('b', 'nvme:2')
  requests[1].resolve({ ok: true, value: { duration: 'month', disks: [] } })
  requests[4].resolve({ ok: true, value: { source: 'b', id: 'nvme:2', snapshots: [] } })
  await Promise.all([month, last])
  requests[0].resolve({ ok: true, value: { duration: 'week', disks: [] } })
  requests[2].reject(new Error('第一块硬盘超时'))
  requests[3].resolve({ ok: true, value: { source: 'b', id: 'disk', snapshots: [] } })
  await Promise.all([week, first, second])
  assert.equal(store.getSnapshot().storage.duration, 'month')
  assert.equal(store.getSnapshot().storageDetail.id, 'nvme:2')
  assert.equal(store.getSnapshot().storageDetailError, null)
})

test('Backup & Sync 通过独立只读 RPC 加载窗口、详情和刷新结果', async () => {
  const calls = []
  const api = { async call(endpoint, payload) {
    calls.push({ endpoint, payload })
    if (endpoint === 'homelab/protection') return { ok: true, value: { window: payload.window, counts: { ok: 1, warn: 0, fail: 0, unknown: 0 }, jobs: [], timeline: [], recentFailures: [], coverageGaps: [], recovery: { status: 'unknown', condition: 'never_verified', verificationCount: 0, verifiedCount: 0 } } }
    if (endpoint === 'homelab/protection-job') return { ok: true, value: { job: { jobId: payload.jobId }, executions: [], recovery: [], audit: [] } }
    throw new Error(`unexpected endpoint: ${endpoint}`)
  } }
  const store = createProjectionStore(api)
  await store.loadProtection('7d', true)
  assert.equal(store.getSnapshot().protection.window, '7d')
  assert.equal(store.getSnapshot().protectionError, null)
  await store.loadProtectionDetail('pve-main-pbs', '30d')
  assert.equal(store.getSnapshot().protectionDetail.job.jobId, 'pve-main-pbs')
  assert.deepEqual(calls, [
    { endpoint: 'homelab/protection', payload: { window: '7d', refresh: true } },
    { endpoint: 'homelab/protection-job', payload: { jobId: 'pve-main-pbs', window: '30d', refresh: false } }
  ])
})

test('拓扑使用 React Flow 渲染自定义节点与边，保留 inventory 坐标和容量标注', () => {
  assert.match(topologySource, /ReactFlow/)
  assert.match(topologySource, /inventoryToFlowModel/)
  assert.match(topologySource, /nodeTypes/)
  assert.match(topologySource, /edgeTypes/)
  assert.match(topologySource, /routeTopology/)
  assert.match(topologySource, /EdgeLabelRenderer/)
  const routingSource = fs.readFileSync(new URL('../src/client/topology-routing.js', import.meta.url), 'utf8')
  assert.match(routingSource, /routeOrthogonal/)
  assert.doesNotMatch(topologySource, /getSmoothStepPath|fallbackPath|fallbackLabel|SmartEdgeProvider|useSmartEdgePath/)
  assert.match(topologySource, /配置容量/)
  assert.doesNotMatch(topologySource, /Mbps|Gbps/)
  assert.doesNotMatch(topologySource, /dangerouslySetInnerHTML/)
  assert.doesNotMatch(topologySource, /panZoom/)

  const modelSource = fs.readFileSync(new URL('../src/client/topology-model.js', import.meta.url), 'utf8')
  assert.match(modelSource, /inventoryToFlowModel/)
  assert.match(modelSource, /n\.x/)
  assert.match(modelSource, /n\.y/)
  assert.match(modelSource, /hostGuests/)
  assert.match(modelSource, /guestOf/)
})

test('拓扑模型分离健康与 stale，并按坐标选择连线端口', () => {
  const inventory = {
    sites: [
      { id: 'mixed', name: '混合' },
      { id: 'stale', name: '过期' },
      { id: 'unknown', name: '未知' },
      { id: 'ok', name: '正常' }
    ],
    nodes: [
      { id: 'fail-stale', name: '过期失败', site: 'mixed', x: 0, y: 0 },
      { id: 'warn-stale', name: '过期告警', site: 'mixed', x: 100, y: 0 },
      { id: 'right', name: '右侧节点', site: 'mixed', x: 200, y: 0 },
      { id: 'down', name: '下方节点', site: 'mixed', x: 200, y: 200 },
      { id: 'unknown-stale', name: '过期未知', site: 'stale', x: 0, y: 100 },
      { id: 'unknown-node', name: '未知节点', site: 'unknown', x: 0, y: 300 },
      { id: 'ok-node', name: '正常节点', site: 'ok', x: 200, y: 300 }
    ],
    edges: [
      { from: 'fail-stale', to: 'right', kind: 'lan' },
      { from: 'warn-stale', to: 'unknown-stale', kind: 'lan' },
      { from: 'right', to: 'down', kind: 'lan' },
      { from: 'down', to: 'right', kind: 'lan' }
    ]
  }
  const overview = {
    nodes: [
      { id: 'fail-stale', status: 'fail', stale: true },
      { id: 'warn-stale', status: 'warn', stale: true },
      { id: 'right', status: 'ok', stale: false },
      { id: 'down', status: 'ok', stale: false },
      { id: 'unknown-stale', status: 'unknown', stale: true },
      { id: 'unknown-node', status: 'unknown', stale: false },
      { id: 'ok-node', status: 'ok', stale: false }
    ]
  }
  const model = inventoryToFlowModel(inventory, overview)
  const nodeById = new Map(model.nodes.map((node) => [node.id, node]))
  assert.equal(nodeById.get('site-mixed').data.worst, 'fail')
  assert.equal(nodeById.get('site-stale').data.worst, 'stale')
  assert.equal(nodeById.get('site-unknown').data.worst, 'unknown')
  assert.equal(nodeById.get('site-ok').data.worst, 'ok')
  assert.equal(nodeById.get('warn-stale').data.status, 'warn')
  assert.equal(nodeById.get('warn-stale').data.stale, true)

  const edgeById = new Map(model.edges.map((edge) => [edge.id, edge]))
  const horizontal = edgeById.get('e-fail-stale-right')
  assert.deepEqual({ source: horizontal.sourceHandle, target: horizontal.targetHandle }, { source: 'sr', target: 'tl' })
  assert.equal(horizontal.data.worst, 'fail')
  const staleWarn = edgeById.get('e-warn-stale-unknown-stale')
  assert.deepEqual({ source: staleWarn.sourceHandle, target: staleWarn.targetHandle }, { source: 'sl', target: 'tr' })
  assert.equal(staleWarn.data.worst, 'warn')
  const down = edgeById.get('e-right-down')
  assert.deepEqual({ source: down.sourceHandle, target: down.targetHandle }, { source: 'sb', target: 'tt' })
  const up = edgeById.get('e-down-right')
  assert.deepEqual({ source: up.sourceHandle, target: up.targetHandle }, { source: 'st', target: 'tb' })
})

test('任务生命周期从排队跟踪到完成并刷新 overview', async () => {
  const clock = createClock()
  const { api, calls } = lifecycleApi([
    { id: 42, source: 'manual', module: 'adguard-home', target: 'lab-dns', status: 'running', queuedAt: '2026-08-24T00:00:00.000Z', startedAt: '2026-08-24T00:00:01.000Z', finishedAt: null, error: null, valid: false },
    { id: 42, source: 'manual', module: 'adguard-home', target: 'lab-dns', status: 'finished', queuedAt: '2026-08-24T00:00:00.000Z', startedAt: '2026-08-24T00:00:01.000Z', finishedAt: '2026-08-24T00:00:02.000Z', error: null, valid: true }
  ])
  const store = createProjectionStore(api, { ...clock.options, runPollMs: 1 })
  const stop = store.start()
  await new Promise((resolve) => setImmediate(resolve))
  await store.run('adguard-home', 'lab-dns')
  assert.equal(store.getSnapshot().activeRun.status, 'queued')
  assert.equal(store.getSnapshot().activeRun.position, 2)

  await clock.runNextTimeout()
  assert.equal(store.getSnapshot().activeRun.status, 'running')
  assert.equal(store.getSnapshot().activeRun.startedAt, '2026-08-24T00:00:01.000Z')
  await clock.runNextTimeout()
  assert.equal(store.getSnapshot().activeRun.status, 'finished')
  assert.equal(store.getSnapshot().activeRun.valid, true)
  assert.equal(clock.pendingTimeouts, 0)
  assert.equal(calls.filter((call) => call.endpoint === 'homelab/overview').length, 2)
  assert.equal(calls.filter((call) => call.endpoint === 'homelab/graph').length, 2)
  stop()
})

test('全量巡检省略空作用域，以通过严格 Remote schema', async () => {
  const { api, calls } = lifecycleApi([])
  const store = createProjectionStore(api)
  await store.run(null, null)
  assert.deepEqual(calls, [{ endpoint: 'homelab/run', payload: { module: undefined, target: undefined } }])
})

test('Collector 执行失败作为 failed 生命周期显示，不冒充巡检 FAIL', async () => {
  const clock = createClock()
  const { api } = lifecycleApi([
    { id: 42, source: 'manual', module: 'adguard-home', target: 'lab-dns', status: 'failed', queuedAt: '2026-08-24T00:00:00.000Z', startedAt: '2026-08-24T00:00:01.000Z', finishedAt: '2026-08-24T00:00:02.000Z', error: 'adguard-home:timeout', valid: false }
  ])
  const store = createProjectionStore(api, { ...clock.options, runPollMs: 1 })
  const stop = store.start()
  await store.run('adguard-home', 'lab-dns')
  await clock.runNextTimeout()
  assert.equal(store.getSnapshot().activeRun.status, 'failed')
  assert.equal(store.getSnapshot().activeRun.error, 'adguard-home:timeout')
  assert.equal(store.getSnapshot().activeRun.valid, false)
  assert.equal(clock.pendingTimeouts, 0)
  stop()
})

test('关闭最后一个订阅者会停止任务状态轮询', async () => {
  const clock = createClock()
  const { api, calls } = lifecycleApi([
    { id: 42, status: 'running', error: null, valid: false }
  ])
  const store = createProjectionStore(api, { ...clock.options, runPollMs: 1 })
  const stop = store.start()
  await store.run('adguard-home', 'lab-dns')
  assert.equal(clock.pendingTimeouts, 1)
  stop()
  stop()
  assert.equal(clock.pendingTimeouts, 0)
  assert.equal(calls.filter((call) => call.endpoint === 'homelab/run-status').length, 0)
})

test('活动任务阻止重复触发，状态同步失败后继续重试', async () => {
  const clock = createClock()
  const { api, calls } = lifecycleApi([
    { ok: false, error: { message: 'socket busy' } },
    { id: 42, source: 'manual', module: 'adguard-home', target: 'lab-dns', status: 'running', queuedAt: '2026-08-24T00:00:00.000Z', startedAt: '2026-08-24T00:00:01.000Z', finishedAt: null, error: null, valid: false }
  ])
  const store = createProjectionStore(api, { ...clock.options, runPollMs: 1 })
  const stop = store.start()
  await store.run('adguard-home', 'lab-dns')
  await assert.rejects(store.run('adguard-home', 'lab-dns'), /尚未结束/)
  assert.equal(calls.filter((call) => call.endpoint === 'homelab/run').length, 1)

  await clock.runNextTimeout()
  assert.equal(store.getSnapshot().activeRun.status, 'queued')
  assert.equal(store.getSnapshot().activeRun.pollError, 'socket busy')
  assert.equal(clock.pendingTimeouts, 1)
  await clock.runNextTimeout()
  assert.equal(store.getSnapshot().activeRun.status, 'running')
  assert.equal(store.getSnapshot().activeRun.pollError, null)
  stop()
})

/** 读取 composition 中被显式 `disabled: true` 的行 id。 */
function disabledIds(file) {
  const ids = new Set()
  let currentId = null
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const idMatch = line.trimStart().match(/^- id: (.+)$/)
    if (idMatch) {
      currentId = idMatch[1].trim()
      continue
    }
    if (currentId && /^\s+disabled: true\s*$/.test(line)) ids.add(currentId)
  }
  return ids
}

test('生产 profile 显式禁用 base 工具能力行，维持只读边界', () => {
  // base profile 注册的模型可控能力工具；生产必须逐行禁用 Shell、文件、编辑、
  // Web Fetch、子 Agent 和后台作业，Web Search 是唯一明确放行的外部能力。
  // web-search-deepseek 自 2026-09-19 起作为搜索 provider 启用，不再属于禁用清单。
  // 0.1.5 起模型工具由 agent preset 挂载：tool-web 在 host 层保持禁用，
  // 由 homelab-readonly preset 以仅搜索配置恢复（见下方 Web Search 测试）。
  const banned = [
    'bash-sandbox', 'pwsh-sandbox', 'shell-env', 'tool-bash', 'tool-pwsh',
    'tool-fs', 'tool-fs-search', 'tool-skill', 'skill-filesystem',
    'tool-jobs',
    'tool-subagent', 'tool-subagent-fork', 'tool-subagent-control',
    'tool-workflow', 'tool-web',
    // 0.3 新增：Agent Team 与进程内子 Agent provider。
    'agent-team', 'tool-agent-team', 'subagent-spawn-in-process', 'subagent-fork-in-process'
  ]
  const prod = disabledIds(new URL('../cordis.prod.yml', import.meta.url))
  for (const id of banned) assert.ok(prod.has(id), `生产 profile 应禁用 ${id}`)
  // 除已被禁用的 hmr/client-hmr 和依赖 shell 服务的 permission-presets 外，
  // 生产 profile 不应再出现任何未登记的禁用行。
  const allowed = [
    'hmr', 'client-hmr', 'permission',
    // 0.2.1 起 shipped preset 以显式声明行提供，生产逐个禁用；0.3 新增 preset-chat。
    'preset-standard', 'preset-chat', 'preset-ptc', 'preset-minimal', 'preset-cordis'
  ]
  const unexpected = [...prod].filter((id) => !allowed.includes(id) && !banned.includes(id))
  assert.deepEqual(unexpected, [])

  // 开发 profile 保留完整能力，不受只读边界影响。
  const dev = disabledIds(new URL('../cordis.dev.yml', import.meta.url))
  for (const id of banned) assert.equal(dev.has(id), false, `开发 profile 不应禁用 ${id}`)
})

test('生产 profile 仅开启通用 Web Search，保持 Web Fetch 关闭', () => {
  const prod = fs.readFileSync(new URL('../cordis.prod.yml', import.meta.url), 'utf8')
  assert.match(prod, /^- id: web\n\s+config:\n\s+searchProvider: deepseek-official\n\s+fetchProvider: http/m)
  assert.match(prod, /^- id: web-search-deepseek$/m)
  assert.doesNotMatch(prod, /^- id: web-search-deepseek\n\s+disabled: true/m)
  // host 层 tool-web 保持禁用；0.1.5 起模型工具由 preset 挂载。
  assert.match(prod, /^- id: tool-web\n[\s\S]*?disabled: true/m)
  // 0.1.2 起默认上报已启用插件包名/版本，生产显式关闭。
  assert.match(prod, /^- id: plugin-package-inventory-deepseek\n\s+config:\n\s+enabled: false/m)

  // homelab-readonly preset 以仅搜索配置恢复唯一允许的外部能力。
  const bundle = fs.readFileSync(new URL('../cordis.bundle.yml', import.meta.url), 'utf8')
  assert.match(bundle, /- id: tool-web\n\s+name: '@deepseek-ai\/dsh-tool-web'\n\s+config:\n\s+search: true\n\s+fetch: false\n\s+searchTimeoutMs: 60000/m)
  assert.doesNotMatch(bundle, /fetch: true/)
})

test('生产 preset 名单只含 homelab-readonly，杜绝 preset 切换提权', () => {
  // 0.2.1 的 registry 不扫描目录：默认实例指向 homelab-readonly，shipped
  // preset 逐个禁用，preset 切换面板不存在自带 standard 等全能力备选。
  const prod = fs.readFileSync(new URL('../cordis.prod.yml', import.meta.url), 'utf8')
  assert.match(prod, /^- id: agent-preset-registry\n\s+config:\n\s+default: homelab-readonly/m)
  for (const id of ['preset-standard', 'preset-chat', 'preset-ptc', 'preset-minimal', 'preset-cordis']) {
    const presetId = id.slice('preset-'.length)
    // 0.2.1 的 insert 行 patch 必须重述完整 config：只写 disabled 会被忽略。
    assert.match(prod, new RegExp(
      `^- id: ${id}\\n  name: '@deepseek-ai/dsh-agent-preset'\\n  config:\\n    id: ${presetId}\\n    order: \\d+\\n    plugins: \\[\\]\\n  disabled: true$`, 'm'))
  }
  const bundle = fs.readFileSync(new URL('../cordis.bundle.yml', import.meta.url), 'utf8')
  assert.match(bundle, /- id: preset-homelab-readonly\n\s+name: '@deepseek-ai\/dsh-agent-preset'/m)

  // preset 内联在 profile 中，镜像不再 COPY 目录，也不再依赖已移除的 roots 配置。
  const dockerfile = fs.readFileSync(new URL('../../../deploy/harness.Dockerfile', import.meta.url), 'utf8')
  assert.doesNotMatch(dockerfile, /app\/presets/)
  assert.doesNotMatch(prod, /includeShippedRoot|includeUserRoot|^\s+roots:/m)
})

test('生产 profile 不预置 MiniMax，模型凭据只从 Harness 环境读取', () => {
  const prod = fs.readFileSync(new URL('../cordis.prod.yml', import.meta.url), 'utf8')
  assert.doesNotMatch(prod, /^- id: llm\s*$/m)
  assert.doesNotMatch(prod, /minimax/i)

  const compose = fs.readFileSync(new URL('../../../docker-compose.yml', import.meta.url), 'utf8')
  assert.match(compose, /DEEPSEEK_API_KEY: \$\{DEEPSEEK_API_KEY:-\}/)
  assert.doesNotMatch(compose, /MINIMAX_API_KEY/)
})

test('开发 profile 与生产一致使用 DeepSeek 专用搜索 provider', () => {
  const dev = fs.readFileSync(new URL('../cordis.dev.yml', import.meta.url), 'utf8')
  assert.match(dev, /^- id: web\n\s+config:\n\s+searchProvider: deepseek-official/m)
  assert.doesNotMatch(dev, /minimax/i)
  assert.doesNotMatch(dev, /web-search-minimax/)
})

test('生产 Compose 只有 harness 单服务，凭据只读挂载且复用历史数据卷', () => {
  const compose = fs.readFileSync(new URL('../../../docker-compose.yml', import.meta.url), 'utf8')
  assert.match(compose, /image: \$\{HARNESS_IMAGE:\?/)
  assert.doesNotMatch(compose, /COLLECTOR_IMAGE|NESTWATCH_COLLECTOR_|collector-socket|^\s+collector:/m)
  assert.doesNotMatch(compose, /:main\}/)
  assert.doesNotMatch(compose, /:latest\}/)
  assert.doesNotMatch(compose, /^\s+build:/m)
  // 采集引擎在宿主进程内执行巡检：凭据只读挂载给 harness 用户，历史 DB 挂到 /data/nestwatch。
  assert.match(compose, /\$\{SSH_DIR:\?[^}]*\}:\/home\/harness\/\.ssh:ro/)
  assert.match(compose, /\$\{KUBECONFIG_FILE:\?[^}]*\}:\/home\/harness\/\.kube\/config:ro/)
  assert.match(compose, /collector-data:\/data\/nestwatch/)
  assert.match(compose, /chown -R 10002:10001 \/data/)
  assert.match(compose, /user: "10002:10001"/)
  assert.match(compose, /read_only: true/)
  assert.match(compose, /cap_drop: \[ALL\]/)
  assert.match(compose, /no-new-privileges:true/)

  const build = fs.readFileSync(new URL('../../../docker-compose.build.yml', import.meta.url), 'utf8')
  assert.match(build, /dockerfile: web\/deploy\/harness\.Dockerfile/)
  assert.doesNotMatch(build, /collector\.Dockerfile/)
})

test('preset 通过包 id 引用 Homelab 工具，不依赖镜像绝对路径', () => {
  const preset = fs.readFileSync(new URL('../cordis.bundle.yml', import.meta.url), 'utf8')
  // 只看 preset 声明段，避免把其它插件清单误判为 preset 插件。
  const section = preset.slice(preset.indexOf('- id: preset-homelab-readonly'))
  assert.doesNotMatch(section, /\/app\/web\/packages\/harness\/lib\/tools\.js/)
  assert.match(section, /@homelab\/harness\/tools/)
  // 只读 preset 不得引入任何写入/子 Agent/Web Fetch 能力插件；仅搜索的
  // tool-web 挂载由上方 Web Search 测试单独断言。
  assert.doesNotMatch(section, /dsh-tool-bash|dsh-tool-fs|dsh-subagent|dsh-tool-workflow|dsh-tool-str-replace-editor/i)
})

test('overview 与 inventory 独立失败，history 显式加载且不污染实时投影', async () => {
  const endpoints = []
  const api = { async call(endpoint) {
    endpoints.push(endpoint)
    if (endpoint === 'homelab/overview') return { ok: true, value: { generatedAt: '2026-08-24T00:00:00.000Z', nodes: [] } }
    if (endpoint === 'homelab/inventory') return { ok: false, error: { message: 'inventory invalid' } }
    if (endpoint === 'homelab/graph') return { ok: true, value: { generatedAt: '2026-08-24T00:00:00.000Z', nodes: [], services: [], relations: [], observations: [] } }
    if (endpoint === 'homelab/history') return { ok: true, value: { start: '2026-08-22T00:00:00.000Z', end: '2026-08-24T00:00:00.000Z', granularity: '1d', bucketSeconds: 86400, complete: false, truncated: true, totalCount: 2, returnedCount: 1, results: [{ runId: 7, observedAt: '2026-08-23T00:00:00.000Z' }], buckets: [] } }
    throw new Error(`unexpected endpoint: ${endpoint}`)
  } }
  const store = createProjectionStore(api, { overviewPollMs: 60_000 })
  const stop = store.start()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(store.getSnapshot().data.generatedAt, '2026-08-24T00:00:00.000Z')
  assert.equal(store.getSnapshot().inventory, null)
  assert.equal(store.getSnapshot().inventoryError, 'inventory invalid')
  await store.loadHistory({ limit: 1 })
  assert.equal(store.getSnapshot().history[0].runId, 7)
  assert.equal(store.getSnapshot().historyMeta.granularity, '1d')
  assert.equal(store.getSnapshot().historyMeta.truncated, true)
  assert.equal(store.getSnapshot().data.generatedAt, '2026-08-24T00:00:00.000Z')
  assert.deepEqual(endpoints, ['homelab/overview', 'homelab/inventory', 'homelab/graph', 'homelab/history'])
  stop()
})

test('loadProjection 填充历史投影且不污染实时投影，失败路径显式报错', async () => {
  const endpoints = []
  const api = { async call(endpoint, payload) {
    endpoints.push(endpoint)
    if (endpoint === 'homelab/overview') return { ok: true, value: { generatedAt: '2026-08-24T00:00:00.000Z', nodes: [] } }
    if (endpoint === 'homelab/inventory') return { ok: true, value: { sites: [], nodes: [] } }
    if (endpoint === 'homelab/projection') {
      return payload?.id === 7
        ? { ok: true, value: { generatedAt: '2026-08-23T00:00:00.000Z', nodes: [], anomalies: [] } }
        : { ok: false, error: { message: 'run not found' } }
    }
    throw new Error(`unexpected endpoint: ${endpoint}`)
  } }
  const store = createProjectionStore(api, { overviewPollMs: 60_000 })
  const stop = store.start()
  await new Promise((resolve) => setImmediate(resolve))

  await store.loadProjection(7)
  let snapshot = store.getSnapshot()
  assert.equal(snapshot.projection.generatedAt, '2026-08-23T00:00:00.000Z')
  assert.equal(snapshot.projectionRunId, 7)
  assert.equal(snapshot.projectionError, null)
  assert.equal(snapshot.projectionLoading, false)
  // 历史投影不得改写实时投影真值
  assert.equal(snapshot.data.generatedAt, '2026-08-24T00:00:00.000Z')

  store.clearProjection()
  snapshot = store.getSnapshot()
  assert.equal(snapshot.projection, null)
  assert.equal(snapshot.projectionRunId, null)

  await store.loadProjection(999)
  snapshot = store.getSnapshot()
  assert.equal(snapshot.projection, null)
  assert.equal(snapshot.projectionRunId, 999)
  assert.equal(snapshot.projectionError, 'run not found')
  assert.equal(snapshot.data.generatedAt, '2026-08-24T00:00:00.000Z')
  stop()
})

test('历史投影通过 Typert 契约，实时 Overview 仍要求 config', () => {
  const value = { generatedAt: '2026-08-29T11:00:00Z', counts: { ok: 0, warn: 0, fail: 0, unmonitored: 0 }, nodes: [], running: null, queued: [], anomalies: [] }
  // 0.2.1 的 Typert 描述符把结果 codec 暴露为 create()，不再有 result.schema 字段。
  const schemaFor = (method) => TYPERT.invocations.find((item) => item.method === method).result.create()
  assert.equal(schemaFor('projection').safeParse(value).success, true)
  assert.equal(schemaFor('overview').safeParse(value).success, false)
})
