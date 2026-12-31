import test from 'node:test'
import assert from 'node:assert/strict'
import { createProjectionStore } from '../src/client/projection-store.js'

test('projection store 并行加载 graph，并保留 graph 失败状态', async () => {
  const endpoints = []
  const api = { async call(endpoint) {
    endpoints.push(endpoint)
    if (endpoint === 'homelab/overview') return { ok: true, value: { generatedAt: '2026-08-29T00:00:00.000Z', nodes: [] } }
    if (endpoint === 'homelab/inventory') return { ok: true, value: { sites: [], nodes: [], edges: [] } }
    if (endpoint === 'homelab/graph') return { ok: false, error: { message: 'graph unavailable' } }
    throw new Error(`unexpected endpoint: ${endpoint}`)
  } }
  const store = createProjectionStore(api, { overviewPollMs: 60_000 })
  const stop = store.start()
  await new Promise((resolve) => setImmediate(resolve))
  const snapshot = store.getSnapshot()
  assert.deepEqual(endpoints.slice(0, 3).sort(), ['homelab/graph', 'homelab/inventory', 'homelab/overview'])
  assert.equal(snapshot.graph, null)
  assert.equal(snapshot.graphLoading, false)
  assert.equal(snapshot.graphError, 'graph unavailable')
  stop()
})

test('overview 检测配置版本变化并刷新 inventory/graph', async () => {
  let version = 'v1'
  const endpoints = []
  const api = { async call(endpoint) {
    endpoints.push(endpoint)
    if (endpoint === 'homelab/overview') return { ok: true, value: { config: { version }, nodes: [] } }
    if (endpoint === 'homelab/inventory') return { ok: true, value: { config: { version }, sites: [], nodes: [], edges: [] } }
    if (endpoint === 'homelab/graph') return { ok: true, value: { config: { version }, nodes: [], services: [], relations: [], observations: [] } }
    throw new Error(`unexpected endpoint: ${endpoint}`)
  } }
  const store = createProjectionStore(api, { overviewPollMs: 60_000 })
  const stop = store.start()
  await new Promise((resolve) => setImmediate(resolve))
  version = 'v2'
  await store.refresh()
  const snapshot = store.getSnapshot()
  assert.equal(snapshot.data.config.version, 'v2')
  assert.equal(snapshot.inventory.config.version, 'v2')
  assert.equal(snapshot.graph.config.version, 'v2')
  assert.deepEqual(endpoints, ['homelab/overview', 'homelab/inventory', 'homelab/graph', 'homelab/overview', 'homelab/inventory', 'homelab/graph'])
  stop()
})

test('配置版本变化时刷新失败保留旧 projection 并暴露错误', async () => {
  let version = 'v1'
  let failRefresh = false
  const api = { async call(endpoint) {
    if (endpoint === 'homelab/overview') return { ok: true, value: { config: { version }, nodes: [] } }
    if (endpoint === 'homelab/inventory') return failRefresh ? { ok: false, error: { message: 'inventory refresh failed' } } : { ok: true, value: { config: { version }, sites: [], nodes: [], edges: [] } }
    if (endpoint === 'homelab/graph') return failRefresh ? { ok: false, error: { message: 'graph refresh failed' } } : { ok: true, value: { config: { version }, nodes: [], services: [], relations: [], observations: [] } }
    throw new Error(`unexpected endpoint: ${endpoint}`)
  } }
  const store = createProjectionStore(api, { overviewPollMs: 60_000 })
  const stop = store.start()
  await new Promise((resolve) => setImmediate(resolve))
  version = 'v2'
  failRefresh = true
  await store.refresh()
  const snapshot = store.getSnapshot()
  assert.equal(snapshot.data.config.version, 'v2')
  assert.equal(snapshot.inventory.config.version, 'v1')
  assert.equal(snapshot.graph.config.version, 'v1')
  assert.equal(snapshot.inventoryError, 'inventory refresh failed')
  assert.equal(snapshot.graphError, 'graph refresh failed')
  stop()
})

test('inventoryToFlowModel 优先使用 graph 节点状态覆盖 Overview', async () => {
  const { inventoryToFlowModel } = await import('../src/client/topology-model.js')
  const inventory = { sites: [{ id: 's1', name: '站点' }], nodes: [{ id: 'n1', name: '节点', site: 's1', address: 'host', x: 0, y: 0 }], edges: [] }
  const overview = { nodes: [{ ...inventory.nodes[0], status: 'ok', stale: false, modules: [] }] }
  const graph = { nodes: [{ ...inventory.nodes[0], status: 'warn', stale: true, modules: ['proxmox-ve'] }] }
  const model = inventoryToFlowModel(inventory, overview, graph)
  assert.equal(model.nodes.find((node) => node.id === 'n1').data.status, 'warn')
  assert.equal(model.nodes.find((node) => node.id === 'n1').data.stale, true)
})

test('切换或退出回放后忽略先前请求的迟到响应', async () => {
  const pending = new Map()
  const store = createProjectionStore({ call: (_, { id }) => new Promise((resolve) => pending.set(id, resolve)) })
  const first = store.loadProjection(1)
  assert.equal(store.getSnapshot().projectionRunId, 1)
  assert.equal(store.getSnapshot().projectionLoading, true)
  const second = store.loadProjection(2)
  pending.get(2)({ ok: true, value: { generatedAt: 'second' } })
  await second
  pending.get(1)({ ok: false, error: { message: 'late failure' } })
  await first
  assert.equal(store.getSnapshot().projectionRunId, 2)
  assert.equal(store.getSnapshot().projection.generatedAt, 'second')
  assert.equal(store.getSnapshot().projectionError, null)
  const third = store.loadProjection(3)
  store.clearProjection()
  pending.get(3)({ ok: true, value: { generatedAt: 'third' } })
  await third
  assert.equal(store.getSnapshot().projectionRunId, null)
  assert.equal(store.getSnapshot().projection, null)
})

test('回放抛出传输异常仍保留请求的 run 与可见错误', async () => {
  const store = createProjectionStore({ async call() { throw new Error('socket closed') } })
  await store.loadProjection(5)
  assert.equal(store.getSnapshot().projectionRunId, 5)
  assert.equal(store.getSnapshot().projectionLoading, false)
  assert.equal(store.getSnapshot().projectionError, 'socket closed')
})

test('加载失败按投影区分：概览、清单与图保留旧值，其余投影清空，异常与 RPC 失败同样显示消息', async () => {
  let fail = false
  const values = {
    'homelab/overview': { generatedAt: '2026-08-24T00:00:00Z', nodes: [] },
    'homelab/inventory': { sites: [], nodes: [], edges: [] },
    'homelab/graph': { nodes: [], services: [], relations: [] },
    'homelab/history': { results: [{ runId: 1 }], totalCount: 1 },
    'homelab/storage': { devices: [] },
    'homelab/protection-job': { job: { jobId: 'a' } }
  }
  const store = createProjectionStore({
    async call(endpoint) {
      if (!fail) return { ok: true, value: values[endpoint] }
      if (endpoint === 'homelab/graph' || endpoint === 'homelab/storage') throw new Error(`${endpoint} 断开`)
      return { ok: false, error: { message: `${endpoint} 失败` } }
    }
  })
  await store.refresh()
  await store.refreshInventory()
  await store.loadGraph()
  assert.deepEqual(await store.loadHistory(), [{ runId: 1 }])
  await store.loadStorage()
  await store.loadProtectionDetail('a')
  assert.equal(store.getSnapshot().historyMeta.totalCount, 1)

  fail = true
  await store.refresh()
  await store.refreshInventory()
  assert.equal(await store.loadGraph(), null)
  assert.deepEqual(await store.loadHistory(), [])
  assert.equal(await store.loadStorage(), null)
  assert.equal(await store.loadProtectionDetail('a'), null)
  const snapshot = store.getSnapshot()
  assert.equal(snapshot.data, values['homelab/overview'])
  assert.equal(snapshot.error, 'homelab/overview 失败')
  assert.equal(snapshot.inventory, values['homelab/inventory'])
  assert.equal(snapshot.inventoryError, 'homelab/inventory 失败')
  assert.equal(snapshot.graph, values['homelab/graph'])
  assert.equal(snapshot.graphError, 'homelab/graph 断开')
  assert.deepEqual([snapshot.history, snapshot.historyMeta, snapshot.historyError], [[], null, 'homelab/history 失败'])
  assert.deepEqual([snapshot.storage, snapshot.storageError], [null, 'homelab/storage 断开'])
  assert.deepEqual([snapshot.protectionDetail, snapshot.protectionDetailError], [null, 'homelab/protection-job 失败'])
})
