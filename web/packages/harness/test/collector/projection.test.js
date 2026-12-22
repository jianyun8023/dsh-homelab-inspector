// 投影层（overview / node / history / graph）测试。
//
// 夹具直接复用 store.test.js 的方式：真实 SQLite（Store.open）+ marker-v2 事件序列，
// 断言移植自 internal/projection/projection_test.go 与 graph 相关用例。
import test from 'node:test'
import assert from 'node:assert/strict'
import { Store } from '../../lib/collector/store.js'
import {
  buildHistoryWindow,
  buildNodeDetail,
  buildOverview,
  buildOverviewWithConfig,
  buildProjectionAt,
  presentAnomaly,
  presentRun
} from '../../lib/collector/projection/overview.js'
import { buildGraph } from '../../lib/collector/projection/graph.js'

// ---- 夹具与工具 ----

function stamp(date) {
  const iso = date.toISOString()
  return iso.endsWith('.000Z') ? `${iso.slice(0, -5)}Z` : iso.replace(/0+Z$/, 'Z')
}

function event(type, fields = {}) {
  return {
    schemaVersion: 2,
    type,
    module: 'adguard-home',
    collectorTarget: 'lab-dns',
    observedAt: '',
    checkId: '',
    label: '',
    message: '',
    status: 'ok',
    exitCode: 0,
    error: null,
    resourceId: '',
    resourceType: '',
    endpoint: null,
    relationFrom: '',
    relationTo: '',
    evidence: null,
    ...fields
  }
}

function parsed(events) {
  return { events, moduleEnd: events[events.length - 1] }
}

/** 构造 marker-v2 module 事件序列；target_end 的 observedAt 决定落库时间。 */
function moduleFixture({
  module = 'adguard-home',
  target = 'lab-dns',
  checks = [],
  graph = [],
  targetStatus = 'ok',
  targetError = null,
  moduleStatus = 'ok',
  exitCode = 0,
  observedAt = ''
} = {}) {
  const events = [
    event('module_start', { module }),
    event('target_start', { module, collectorTarget: target })
  ]
  for (const check of checks) events.push(event('check', { module, collectorTarget: target, ...check }))
  for (const observation of graph) {
    events.push(event(observation.type, { module, collectorTarget: target, ...observation }))
  }
  events.push(
    event('target_end', {
      module,
      collectorTarget: target,
      status: targetStatus,
      error: targetError,
      observedAt
    })
  )
  events.push(event('module_end', { module, status: moduleStatus, exitCode }))
  return parsed(events)
}

/** 建 run → 启动 → 落库 → 结束，返回 runId。 */
function persistRun(store, fixture, options = {}) {
  const at = options.at ?? new Date('2026-09-01T00:00:00Z')
  const runId = store.createRun(
    options.source ?? 'scheduled',
    options.request ?? { module: null, target: null },
    at,
    options.configVersion ?? 'cfg-test'
  )
  store.startRun(runId, at)
  const valid = store.persistModule(
    runId,
    options.module ?? fixture.moduleEnd.module,
    fixture,
    options.rawOutput ?? 'raw',
    options.exitCode ?? 0,
    at
  )
  store.finishRun(runId, 'finished', options.runError ?? null, options.valid ?? valid, at)
  return runId
}

/** 落一条只含图观测的 run（对应 Go 测试的 persistGraphRun）。 */
function persistGraphRun(store, observed, graphEvents, { module = 'docker', target = 'host' } = {}) {
  const at = stamp(observed)
  const events = [
    event('module_start', { module }),
    event('target_start', { module, collectorTarget: target }),
    ...graphEvents.map((observation) => event(observation.type, { module, collectorTarget: target, ...observation })),
    event('target_end', { module, collectorTarget: target, status: 'ok', observedAt: at }),
    event('module_end', { module, status: 'ok', exitCode: 0 })
  ]
  return persistRun(store, parsed(events), { at: observed, module })
}

function node(id, extra = {}) {
  return { id, name: id, site: 'home', address: '192.0.2.10', x: 0, y: 0, ...extra }
}

function configMetadata(version = 'inventory-v2-sha256-projection') {
  return {
    version,
    digest: 'sha256:projection',
    schemaVersion: 2,
    state: 'active',
    loadedAt: '2026-08-30T00:00:00Z',
    source: { kind: 'inventory-file', path: 'inventory.yaml', revision: null },
    error: null
  }
}

function openStore(t) {
  const store = Store.open(':memory:')
  t.after(() => store.close())
  return store
}

// ---- overview：节点状态、stale、unmonitored ----

test('stale 不掩盖 fail：超过 2 小时仍保持 fail 且 stale=true', (t) => {
  const store = openStore(t)
  const now = new Date('2026-08-30T12:00:00Z')
  const observed = new Date(now.getTime() - 3 * 60 * 60 * 1000)
  persistRun(
    store,
    moduleFixture({
      checks: [{ checkId: 'adguard-home.ready', label: 'DNS', message: 'down', status: 'fail' }],
      targetStatus: 'fail',
      moduleStatus: 'fail',
      exitCode: 2,
      observedAt: stamp(observed)
    }),
    { at: observed }
  )
  const inventory = { nodes: [node('lab-dns')], checks: [{ module: 'adguard-home', conf: 'checks/adguard-home/hosts.conf', targets: ['lab-dns'] }] }
  const overview = buildOverview(store, inventory, now, configMetadata())
  assert.equal(overview.nodes.length, 1)
  assert.equal(overview.nodes[0].status, 'fail')
  assert.equal(overview.nodes[0].stale, true)
  assert.equal(overview.nodes[0].updatedAt, stamp(observed))
  assert.deepEqual(overview.counts, { unmonitored: 0, ok: 0, warn: 0, fail: 1 })
})

test('stale 边界：恰好 2 小时不算 stale，超过 1 毫秒算 stale', (t) => {
  const store = openStore(t)
  const now = new Date('2026-08-30T12:00:00Z')
  const boundary = new Date(now.getTime() - 2 * 60 * 60 * 1000)
  const over = new Date(boundary.getTime() - 1)
  persistRun(store, moduleFixture({ target: 'boundary', observedAt: stamp(boundary) }), { at: boundary })
  persistRun(store, moduleFixture({ target: 'over', observedAt: stamp(over) }), { at: over })
  const inventory = {
    nodes: [node('boundary'), node('over')],
    checks: [{ module: 'adguard-home', conf: 'checks/adguard-home/hosts.conf', targets: ['boundary', 'over'] }]
  }
  const overview = buildOverview(store, inventory, now, configMetadata())
  const byId = new Map(overview.nodes.map((item) => [item.id, item]))
  assert.equal(byId.get('boundary').stale, false)
  assert.equal(byId.get('boundary').status, 'ok')
  assert.equal(byId.get('over').stale, true)
  assert.equal(byId.get('over').status, 'warn')
  assert.deepEqual(overview.counts, { unmonitored: 0, ok: 1, warn: 1, fail: 0 })
})

test('未绑定节点是 unmonitored，绑定但无证据是 warn+stale', (t) => {
  const store = openStore(t)
  const now = new Date('2026-08-30T12:00:00Z')
  const inventory = {
    nodes: [node('unbound'), node('waiting')],
    checks: [{ module: 'adguard-home', conf: 'checks/adguard-home/hosts.conf', targets: ['waiting'] }]
  }
  const overview = buildOverview(store, inventory, now, configMetadata())
  assert.deepEqual(overview.nodes[0].modules, [])
  assert.equal(overview.nodes[0].status, 'unmonitored')
  assert.equal(overview.nodes[0].stale, false)
  assert.equal(overview.nodes[0].updatedAt, null)
  assert.equal(overview.nodes[1].status, 'warn')
  assert.equal(overview.nodes[1].stale, true)
  assert.deepEqual(overview.counts, { unmonitored: 1, ok: 0, warn: 1, fail: 0 })
})

test('overview 携带 config 元数据且 anomalies 只含当前 inventory 节点', (t) => {
  const store = openStore(t)
  const now = new Date('2026-08-30T12:00:00Z')
  const observed = new Date(now.getTime() - 60 * 1000)
  for (const target of ['active-device', 'ghost-device']) {
    persistRun(
      store,
      moduleFixture({
        module: 'docker',
        target,
        checks: [{ checkId: 'docker.ready', label: 'ready', message: 'down', status: 'fail' }],
        targetStatus: 'fail',
        moduleStatus: 'fail',
        exitCode: 2,
        observedAt: stamp(observed)
      }),
      { at: observed, module: 'docker' }
    )
  }
  const inventory = {
    nodes: [node('active-device')],
    checks: [{ module: 'docker', conf: 'checks/docker/hosts.conf', targets: ['active-device'] }]
  }
  const config = configMetadata()
  const overview = buildOverviewWithConfig(store, inventory, now, config)
  assert.deepEqual(overview.config, config)
  assert.equal(overview.anomalies.length, 1)
  assert.equal(overview.anomalies[0].target, 'active-device')
  assert.equal(overview.anomalies[0].checkId, 'docker.ready')
  assert.equal(overview.generatedAt, stamp(now))
  // buildOverview 与 buildOverviewWithConfig 语义相同。
  assert.deepEqual(buildOverview(store, inventory, now, config), overview)
})

test('已退役设备的异常只留在历史投影里', (t) => {
  const store = openStore(t)
  const observed = new Date('2026-11-16T07:00:00Z')
  for (const target of ['lab-docker', 'active-device']) {
    persistRun(
      store,
      moduleFixture({
        module: 'docker',
        target,
        checks: [{ checkId: 'docker.ready', label: 'ready', message: 'down', status: 'fail' }],
        targetStatus: 'fail',
        moduleStatus: 'fail',
        exitCode: 2,
        observedAt: stamp(observed)
      }),
      { at: observed, module: 'docker' }
    )
  }
  const inventory = {
    nodes: [node('active-device')],
    checks: [{ module: 'docker', conf: 'checks/docker/hosts.conf', targets: ['active-device'] }]
  }
  const current = buildOverview(store, inventory, new Date(observed.getTime() + 3 * 60 * 60 * 1000), configMetadata())
  assert.equal(current.anomalies.length, 1)
  assert.equal(current.anomalies[0].target, 'active-device')
  assert.equal(current.nodes[0].stale, true)

  const historical = buildProjectionAt(store, inventory, new Date(observed.getTime() + 60 * 1000))
  assert.equal(historical.anomalies.length, 2)

  const stored = store.openAnomalies()
  assert.equal(stored.length, 2)
  for (const anomaly of stored) {
    assert.equal(anomaly.closedAt, null)
    assert.equal(anomaly.acknowledgedAt, null)
    assert.equal(anomaly.lastStatus, 'fail')
  }
})

// ---- 历史新鲜度由 target 事件时间决定 ----

test('target 事件时间驱动历史新鲜度与异常 openedAt', (t) => {
  const store = openStore(t)
  const first = new Date('2026-08-30T00:00:00Z')
  const second = new Date(first.getTime() + 1000)
  const events = [
    event('module_start', { module: 'adguard-home' }),
    event('target_start', { module: 'adguard-home', collectorTarget: 'first', observedAt: stamp(first) }),
    event('check', { module: 'adguard-home', collectorTarget: 'first', checkId: 'adguard-home.ready', label: 'ready', message: 'slow', status: 'warn' }),
    event('target_end', { module: 'adguard-home', collectorTarget: 'first', status: 'warn', observedAt: stamp(first) }),
    event('target_start', { module: 'adguard-home', collectorTarget: 'second', observedAt: stamp(second) }),
    event('check', { module: 'adguard-home', collectorTarget: 'second', checkId: 'adguard-home.ready', label: 'ready', message: 'ready', status: 'ok' }),
    event('target_end', { module: 'adguard-home', collectorTarget: 'second', status: 'ok', observedAt: stamp(second) }),
    event('module_end', { module: 'adguard-home', status: 'warn', exitCode: 1 })
  ]
  persistRun(store, parsed(events), {
    at: new Date(second.getTime() + 30 * 60 * 1000),
    configVersion: 'cfg-event-times',
    module: 'adguard-home',
    exitCode: 1
  })
  const inventory = {
    nodes: [node('first'), node('second')],
    checks: [{ module: 'adguard-home', conf: 'checks/adguard-home/hosts.conf', targets: ['first', 'second'] }]
  }
  for (const [target, observedAt] of [
    ['first', first],
    ['second', second]
  ]) {
    const detail = buildNodeDetail(store, inventory, target)
    assert.equal(detail.latest.length, 1)
    assert.equal(detail.latest[0].observedAt, stamp(observedAt))
    assert.equal(detail.latest[0].configVersion, 'cfg-event-times')

    const history = buildHistoryWindow(store, null, target, observedAt, new Date(observedAt.getTime() + 1000), 3600, 10)
    assert.equal(history.totalCount, 1)
    assert.equal(history.results.length, 1)
    assert.equal(history.results[0].observedAt, stamp(observedAt))
    assert.equal(history.results[0].configVersion, 'cfg-event-times')
  }
  const checkedAt = new Date(first.getTime() + 2 * 60 * 60 * 1000 + 1)
  const overview = buildOverview(store, inventory, checkedAt, configMetadata())
  for (const value of overview.nodes) {
    assert.equal(value.stale, value.id === 'first')
  }
  const anomalies = store.openAnomalies()
  assert.equal(anomalies.length, 1)
  assert.equal(anomalies[0].openedAt, stamp(first))
})

// ---- 节点详情 ----

test('节点详情带 run 的 configVersion、checks 与 rawOutput', (t) => {
  const store = openStore(t)
  const observed = new Date('2026-08-30T09:00:00Z')
  persistRun(
    store,
    moduleFixture({
      module: 'proxmox-ve',
      target: 'lab-pve',
      checks: [{ checkId: 'proxmox-ve.lab-pve.ssh', label: 'SSH', message: 'connected', status: 'ok' }],
      observedAt: stamp(observed)
    }),
    { at: observed, module: 'proxmox-ve', configVersion: 'cfg-v6', rawOutput: 'pve-raw' }
  )
  const inventory = {
    nodes: [node('lab-pve', { name: 'PVE', site: 'home' })],
    checks: [{ module: 'proxmox-ve', conf: 'checks/proxmox-ve/hosts.conf', targets: ['lab-pve'] }]
  }
  const detail = buildNodeDetail(store, inventory, 'lab-pve')
  assert.equal(detail.id, 'lab-pve')
  assert.deepEqual(detail.modules, ['proxmox-ve'])
  assert.equal(detail.latest.length, 1)
  assert.equal(detail.latest[0].configVersion, 'cfg-v6')
  assert.equal(detail.latest[0].rawOutput, 'pve-raw')
  assert.equal(detail.latest[0].checks.length, 1)
  assert.equal(detail.latest[0].checks[0].checkId, 'proxmox-ve.lab-pve.ssh')
  assert.equal(detail.latest[0].observedAt, stamp(observed))
})

test('节点详情：未绑定模块时 latest 为空数组，未知节点返回 null', (t) => {
  const store = openStore(t)
  const inventory = {
    nodes: [node('graph-only'), node('waiting')],
    checks: [{ module: 'adguard-home', conf: 'checks/adguard-home/hosts.conf', targets: ['waiting'] }]
  }
  const unbound = buildNodeDetail(store, inventory, 'graph-only')
  assert.deepEqual(unbound.modules, [])
  assert.deepEqual(unbound.latest, [])
  const waiting = buildNodeDetail(store, inventory, 'waiting')
  assert.deepEqual(waiting.modules, ['adguard-home'])
  assert.deepEqual(waiting.latest, [])
  assert.equal(buildNodeDetail(store, inventory, 'missing'), null)
})

// ---- 历史窗口与分桶 ----

test('历史窗口分桶、证据与 complete/truncated 语义', (t) => {
  const store = openStore(t)
  const base = new Date('2026-08-30T00:00:00Z')
  const statuses = ['ok', 'fail']
  for (let index = 0; index < statuses.length; index += 1) {
    const observed = new Date(base.getTime() + index * 60 * 60 * 1000)
    const status = statuses[index]
    persistRun(
      store,
      moduleFixture({
        checks: [{ checkId: 'adguard-home.ready', label: 'ready', message: 'observed', status }],
        targetStatus: status,
        moduleStatus: status,
        exitCode: status === 'fail' ? 2 : 0,
        observedAt: stamp(observed)
      }),
      { at: observed, configVersion: 'cfg-v1', rawOutput: 'raw' }
    )
  }
  const history = buildHistoryWindow(
    store,
    null,
    null,
    new Date(base.getTime() - 60 * 60 * 1000),
    new Date(base.getTime() + 3 * 60 * 60 * 1000),
    3600,
    1
  )
  assert.equal(history.totalCount, 2)
  assert.equal(history.returnedCount, 1)
  assert.equal(history.truncated, true)
  assert.equal(history.complete, false)
  assert.equal(history.bucketsComplete, true)
  assert.equal(history.granularity, '1h')
  assert.equal(history.bucketSeconds, 3600)
  assert.equal(history.buckets.length, 2)
  assert.equal(history.results[0].configVersion, 'cfg-v1')
  assert.equal(history.results[0].rawOutput, null)
  assert.equal(history.results[0].checks.length, 1)
  assert.equal(history.buckets[0].evidenceMode, 'representative')
  assert.equal(history.buckets[0].evidence.length, 1)
  assert.equal(history.buckets[0].evidence[0].checkId, 'adguard-home.ready')
  assert.equal(history.buckets[0].status, 'ok')
  assert.equal(history.buckets[1].status, 'fail')
  assert.deepEqual(history.buckets[0].statusCounts, { ok: 1, warn: 0, fail: 0 })
  assert.deepEqual(history.buckets[1].statusCounts, { ok: 0, warn: 0, fail: 1 })
  assert.equal(history.buckets[0].start, stamp(base))
  assert.equal(history.buckets[0].end, stamp(new Date(base.getTime() + 60 * 60 * 1000)))
  assert.equal(history.buckets[1].end, stamp(new Date(base.getTime() + 2 * 60 * 60 * 1000)))
})

test('历史窗口未截断时 complete=true 且 granularity 按桶长映射', (t) => {
  const store = openStore(t)
  const base = new Date('2026-08-30T00:00:00Z')
  persistRun(store, moduleFixture({ observedAt: stamp(base) }), { at: base })
  const since = new Date(base.getTime() - 60 * 60 * 1000)
  const end = new Date(base.getTime() + 60 * 60 * 1000)
  const hourly = buildHistoryWindow(store, null, null, since, end, 3600, 10)
  assert.equal(hourly.complete, true)
  assert.equal(hourly.truncated, false)
  assert.equal(hourly.granularity, '1h')
  assert.equal(hourly.start, stamp(since))
  assert.equal(hourly.end, stamp(end))
  assert.equal(buildHistoryWindow(store, null, null, since, end, 86_400, 10).granularity, '1d')
  assert.equal(buildHistoryWindow(store, null, null, since, end, 604_800, 10).granularity, '1w')
  const custom = buildHistoryWindow(store, null, null, since, end, 5400, 10)
  assert.equal(custom.granularity, '1h30m0s')
  assert.equal(custom.bucketSeconds, 5400)
})

// ---- 异常 ack 展示与到期 ----

test('ack 到期按评估时刻判定，到期后仍展示到期时间与备注', () => {
  const now = new Date('2026-08-28T12:00:00Z')
  const opened = new Date(now.getTime() - 60 * 60 * 1000)
  const acked = new Date(now.getTime() - 30 * 60 * 1000)
  const expires = new Date(now.getTime() + 30 * 60 * 1000)
  const value = {
    id: 1,
    module: 'adguard-home',
    target: 'lab-dns',
    checkId: 'adguard-home.ready',
    openedAt: stamp(opened),
    closedAt: null,
    lastStatus: 'warn',
    lastRunId: 7,
    acknowledgedAt: stamp(acked),
    ackExpiresAt: stamp(expires),
    ackNote: '暂不处理'
  }
  const active = presentAnomaly(value, now)
  assert.equal(active.acknowledged, true)
  assert.equal(active.ackExpiresAt, stamp(expires))
  assert.equal(active.ackNote, '暂不处理')
  assert.equal(active.lastStatus, 'warn')

  const expired = presentAnomaly(value, new Date(now.getTime() + 60 * 60 * 1000))
  assert.equal(expired.acknowledged, false)
  assert.equal(expired.ackExpiresAt, stamp(expires))
  assert.equal(expired.ackNote, '暂不处理')
  // ack 不改变状态真值。
  assert.equal(expired.lastStatus, 'warn')

  const forever = presentAnomaly({ ...value, ackExpiresAt: null }, new Date(now.getTime() + 24 * 60 * 60 * 1000))
  assert.equal(forever.acknowledged, true)
  assert.equal(forever.ackExpiresAt, null)
})

test('overview 的异常 ack 状态按 now 判定（经 store 持久化）', (t) => {
  const store = openStore(t)
  const now = new Date('2026-08-28T12:00:00Z')
  const observed = new Date(now.getTime() - 60 * 60 * 1000)
  persistRun(
    store,
    moduleFixture({
      checks: [{ checkId: 'adguard-home.ready', label: 'DNS', message: 'slow', status: 'warn' }],
      targetStatus: 'warn',
      moduleStatus: 'warn',
      exitCode: 1,
      observedAt: stamp(observed)
    }),
    { at: observed }
  )
  const inventory = { nodes: [node('lab-dns')], checks: [{ module: 'adguard-home', conf: 'checks/adguard-home/hosts.conf', targets: ['lab-dns'] }] }
  const anomaly = store.openAnomalies()[0]
  assert.equal(store.ackAnomaly(anomaly.id, new Date(now.getTime() + 30 * 60 * 1000), '暂不处理', now), true)

  const current = buildOverview(store, inventory, now, configMetadata())
  assert.equal(current.anomalies.length, 1)
  assert.equal(current.anomalies[0].acknowledged, true)
  assert.equal(current.anomalies[0].ackNote, '暂不处理')

  const later = buildOverview(store, inventory, new Date(now.getTime() + 60 * 60 * 1000), configMetadata())
  assert.equal(later.anomalies[0].acknowledged, false)
  assert.equal(later.anomalies[0].ackExpiresAt, stamp(new Date(now.getTime() + 30 * 60 * 1000)))
  assert.equal(later.anomalies[0].ackNote, '暂不处理')
})

// ---- 历史回放 ----

test('BuildProjectionAt 重建历史状态且不带 config', (t) => {
  const store = openStore(t)
  const now = new Date('2026-08-29T12:00:00Z')
  const inventory = { nodes: [node('lab-dns')], checks: [{ module: 'adguard-home', conf: 'checks/adguard-home/hosts.conf', targets: ['lab-dns'] }] }

  const okObserved = new Date(now.getTime() - 2 * 60 * 60 * 1000)
  persistRun(store, moduleFixture({ observedAt: stamp(okObserved) }), { at: okObserved })
  const failObserved = new Date(now.getTime() - 60 * 60 * 1000)
  persistRun(
    store,
    moduleFixture({
      checks: [{ checkId: 'adguard-home.ready', label: 'DNS', message: 'down', status: 'fail' }],
      targetStatus: 'fail',
      moduleStatus: 'fail',
      exitCode: 2,
      observedAt: stamp(failObserved)
    }),
    { at: failObserved }
  )

  const early = buildProjectionAt(store, inventory, new Date(now.getTime() - 90 * 60 * 1000))
  assert.equal(early.nodes[0].status, 'ok')
  assert.equal(early.nodes[0].stale, false)
  assert.deepEqual(early.anomalies, [])
  assert.equal(early.running, null)
  assert.deepEqual(early.queued, [])
  assert.equal(early.generatedAt, stamp(new Date(now.getTime() - 90 * 60 * 1000)))
  assert.equal('config' in early, false)

  const late = buildProjectionAt(store, inventory, new Date(now.getTime() - 30 * 60 * 1000))
  assert.equal(late.nodes[0].status, 'fail')
  assert.equal(late.nodes[0].stale, false)
  assert.equal(late.anomalies.length, 1)
  assert.equal(late.anomalies[0].checkId, 'adguard-home.ready')
})

test('presentRun 输出形状与时间格式', (t) => {
  const store = openStore(t)
  const queuedAt = new Date('2026-08-30T10:00:00Z')
  const startedAt = new Date('2026-08-30T10:00:01Z')
  const finishedAt = new Date('2026-08-30T10:00:02Z')
  const runId = store.createRun('manual', { module: 'adguard-home', target: 'lab-dns' }, queuedAt, 'cfg-run')
  store.startRun(runId, startedAt)
  store.finishRun(runId, 'finished', null, true, finishedAt)
  const presented = presentRun(store.getRun(runId))
  assert.deepEqual(presented, {
    id: runId,
    source: 'manual',
    module: 'adguard-home',
    target: 'lab-dns',
    status: 'finished',
    queuedAt: stamp(queuedAt),
    startedAt: stamp(startedAt),
    finishedAt: stamp(finishedAt),
    error: null,
    valid: true,
    configVersion: 'cfg-run'
  })
})

// ---- 图投影 ----

test('图声明没有观测时保持 unknown，绝不当作健康', (t) => {
  const store = openStore(t)
  const now = new Date('2026-08-29T12:00:00Z')
  const inventory = {
    nodes: [node('host')],
    services: [
      { id: 'web', name: 'Web', kind: 'container', runsOn: 'host' },
      { id: 'db', name: 'Database', kind: 'container', runsOn: 'host' }
    ],
    relations: [
      { from: 'host', to: 'web', kind: 'hosts' },
      { from: 'host', to: 'db', kind: 'hosts' }
    ],
    checks: [{ module: 'docker', conf: 'checks/docker/hosts.conf', targets: ['host'] }]
  }
  const config = configMetadata()
  const graph = buildGraph(store, inventory, now, config)
  assert.deepEqual(graph.config, config)
  assert.equal(graph.generatedAt, stamp(now))
  assert.equal(graph.nodes.length, 1)
  assert.equal(graph.services[0].status, 'unknown')
  assert.equal(graph.services[0].condition, 'unknown')
  assert.equal(graph.services[0].observation, null)
  assert.equal(graph.relations[0].status, 'unknown')
  assert.equal(graph.relations[0].condition, 'unknown')
  assert.equal(graph.relations[0].observation, null)
  assert.deepEqual(graph.observations, [])
})

test('图过期观测降级 warn 且 condition=stale', (t) => {
  const store = openStore(t)
  const now = new Date('2026-08-29T12:00:00Z')
  const staleAt = new Date(now.getTime() - 2 * 60 * 60 * 1000 - 1)
  persistGraphRun(store, staleAt, [
    { type: 'service_status', resourceId: 'web', status: 'ok' },
    { type: 'relation_observed', resourceId: 'host-web', relationFrom: 'host', relationTo: 'web', status: 'ok' }
  ])
  const inventory = {
    nodes: [node('host')],
    services: [{ id: 'web', name: 'Web', kind: 'container', runsOn: 'host' }],
    relations: [{ from: 'host', to: 'web', kind: 'hosts' }],
    checks: [{ module: 'docker', conf: 'checks/docker/hosts.conf', targets: ['host'] }]
  }
  const graph = buildGraph(store, inventory, now, configMetadata())
  assert.equal(graph.services[0].status, 'warn')
  assert.equal(graph.services[0].condition, 'stale')
  assert.equal(graph.services[0].stale, true)
  assert.equal(graph.relations[0].status, 'warn')
  assert.equal(graph.relations[0].condition, 'stale')
  assert.equal(graph.relations[0].stale, true)
})

test('图最新观测覆盖旧状态，未观测关系保持 unknown', (t) => {
  const store = openStore(t)
  const now = new Date('2026-08-29T12:00:00Z')
  const latestAt = new Date(now.getTime() - 60 * 60 * 1000)
  persistGraphRun(store, latestAt, [
    { type: 'service_status', resourceId: 'web', status: 'fail' },
    { type: 'relation_observed', resourceId: 'host-web', relationFrom: 'host', relationTo: 'web', status: 'fail' }
  ])
  const inventory = {
    nodes: [node('host')],
    services: [
      { id: 'web', name: 'Web', kind: 'container', runsOn: 'host' },
      { id: 'db', name: 'Database', kind: 'container', runsOn: 'host' }
    ],
    relations: [
      { from: 'host', to: 'web', kind: 'hosts' },
      { from: 'host', to: 'db', kind: 'hosts' }
    ],
    checks: [{ module: 'docker', conf: 'checks/docker/hosts.conf', targets: ['host'] }]
  }
  const graph = buildGraph(store, inventory, now, configMetadata())
  assert.equal(graph.services[0].status, 'fail')
  assert.equal(graph.services[0].condition, 'ok')
  assert.equal(graph.services[0].stale, false)
  assert.notEqual(graph.services[0].observation.runId, 0)
  assert.equal(graph.relations[0].status, 'fail')
  assert.equal(graph.relations[0].condition, 'ok')
  assert.equal(graph.services[1].status, 'unknown')
  assert.equal(graph.relations[1].status, 'unknown')
  assert.equal(graph.relations[1].condition, 'unknown')
})

test('图移除声明后不再投影历史观测', (t) => {
  const store = openStore(t)
  const now = new Date('2026-08-29T12:00:00Z')
  persistGraphRun(store, now, [
    { type: 'service_status', resourceId: 'web', status: 'ok' },
    { type: 'relation_observed', resourceId: 'host-web', relationFrom: 'host', relationTo: 'web', status: 'ok' },
    { type: 'service_status', resourceId: 'ghost', status: 'fail' },
    { type: 'relation_observed', resourceId: 'host-ghost', relationFrom: 'host', relationTo: 'ghost', status: 'fail' }
  ])
  const inventory = {
    nodes: [node('host')],
    services: [{ id: 'web', name: 'Web', kind: 'container', runsOn: 'host' }],
    relations: [{ from: 'host', to: 'web', kind: 'hosts' }],
    checks: [{ module: 'docker', conf: 'checks/docker/hosts.conf', targets: ['host'] }]
  }
  const declared = buildGraph(store, inventory, now, configMetadata())
  assert.equal(declared.services.length, 1)
  assert.equal(declared.relations.length, 1)
  assert.equal(declared.services[0].status, 'ok')

  const removed = buildGraph(store, { ...inventory, services: [], relations: [] }, now, configMetadata())
  assert.deepEqual(removed.services, [])
  assert.deepEqual(removed.relations, [])
  // 观测历史仍然存在，只是不再投影。
  assert.equal(removed.observations.length, 4)
})

test('图 docker 容器观测与证据合并', (t) => {
  const store = openStore(t)
  const now = new Date('2026-08-30T00:00:00Z')
  const events = [
    { type: 'service_observed', resourceId: 'docker-lab-docker-web', resourceType: 'container', evidence: { container: 'web', state: 'running' } },
    {
      type: 'service_status',
      resourceId: 'docker-lab-docker-web',
      resourceType: 'container',
      status: 'ok',
      evidence: { container: 'web', state: 'running' }
    },
    {
      type: 'relation_observed',
      resourceId: 'docker-lab-docker-web-hosts',
      relationFrom: 'lab-docker',
      relationTo: 'docker-lab-docker-web',
      status: 'ok',
      evidence: { container: 'web' }
    }
  ]
  persistGraphRun(store, now, events, { module: 'docker', target: 'lab-docker' })
  const inventory = {
    nodes: [node('lab-docker', { address: '192.0.2.13' })],
    services: [{ id: 'docker-lab-docker-web', name: 'web', kind: 'container', runsOn: 'lab-docker' }],
    relations: [{ from: 'lab-docker', to: 'docker-lab-docker-web', kind: 'hosts', protocol: 'docker' }],
    checks: [{ module: 'docker', conf: 'checks/docker/hosts.conf', targets: ['lab-docker'] }]
  }
  const graph = buildGraph(store, inventory, now, configMetadata())
  assert.equal(graph.services.length, 1)
  assert.equal(graph.services[0].status, 'ok')
  assert.equal(graph.services[0].observation.evidence.container, 'web')
  assert.equal(graph.relations.length, 1)
  assert.equal(graph.relations[0].status, 'ok')
  assert.equal(graph.relations[0].observation.evidence.container, 'web')
})

test('图 nginx endpoint 证据、stale 条件与未知关系', (t) => {
  const store = openStore(t)
  const now = new Date('2026-08-30T00:00:00Z')
  const resourceId = 'gateway-lab-proxy-upstream-k3s-192.0.2.10-80'
  const inventory = {
    nodes: [node('lab-proxy', { address: '192.0.2.6' })],
    services: [{ id: resourceId, name: 'k3s upstream', kind: 'gateway_endpoint', runsOn: 'lab-proxy' }],
    relations: [{ from: 'lab-proxy', to: resourceId, kind: 'proxy' }],
    checks: [{ module: 'nginx', conf: 'checks/nginx/hosts.conf', targets: ['lab-proxy'] }]
  }
  const unknown = buildGraph(store, inventory, now, configMetadata())
  assert.equal(unknown.relations[0].status, 'unknown')
  assert.equal(unknown.relations[0].observation, null)

  const observed = new Date(now.getTime() - 2 * 60 * 60 * 1000 - 1)
  persistGraphRun(
    store,
    observed,
    [
      {
        type: 'endpoint_observed',
        resourceId,
        resourceType: 'gateway_endpoint',
        endpoint: { protocol: 'http', host: '192.0.2.10', port: 80 },
        evidence: { url: 'http://192.0.2.10:80', state: 'up' }
      },
      {
        type: 'relation_observed',
        resourceId: `${resourceId}-via`,
        relationFrom: 'lab-proxy',
        relationTo: resourceId,
        status: 'ok',
        evidence: { name: 'k3s', state: 'up' }
      }
    ],
    { module: 'nginx', target: 'lab-proxy' }
  )
  const stale = buildGraph(store, inventory, now, configMetadata())
  assert.equal(stale.relations[0].status, 'warn')
  assert.equal(stale.relations[0].condition, 'stale')
  assert.equal(stale.relations[0].stale, true)
  const endpoint = stale.observations.find(
    (observation) => observation.type === 'endpoint_observed' && observation.resourceId === resourceId
  )
  assert.notEqual(endpoint, undefined)
  assert.equal(endpoint.endpoint.host, '192.0.2.10')
  assert.equal(endpoint.evidence.url, 'http://192.0.2.10:80')
  assert.equal(endpoint.condition, 'stale')
})

test('未绑定节点在 overview、回放与图中都保持 unmonitored', (t) => {
  const store = openStore(t)
  const now = new Date('2026-08-30T12:00:00Z')
  const inventory = {
    nodes: [node('unbound'), node('waiting')],
    checks: [{ module: 'adguard-home', conf: 'checks/adguard-home/hosts.conf', targets: ['waiting'] }]
  }
  for (const build of [buildOverview, (s, i, at) => buildProjectionAt(s, i, at)]) {
    const value = build(store, inventory, now, configMetadata())
    assert.equal(value.nodes[0].status, 'unmonitored')
    assert.equal(value.nodes[0].stale, false)
    assert.equal(value.nodes[0].updatedAt, null)
    assert.equal(value.nodes[1].status, 'warn')
    assert.equal(value.nodes[1].stale, true)
    assert.equal(value.counts.unmonitored, 1)
    assert.equal(value.counts.warn, 1)
    assert.equal(value.counts.ok, 0)
  }
  const graph = buildGraph(store, inventory, now, configMetadata())
  assert.equal(graph.nodes[0].status, 'unmonitored')
  assert.equal(graph.nodes[0].stale, false)
})

test('service 目标的未恢复异常进入总览，已退役 service 只留历史', (t) => {
  const store = openStore(t)
  const observed = new Date('2026-11-16T08:00:00Z')
  for (const target of ['smart', 'retired-service']) {
    persistRun(
      store,
      moduleFixture({
        module: 'scrutiny',
        target,
        checks: [{ checkId: 'scrutiny.api', label: 'api', message: 'upload failed', status: 'fail' }],
        targetStatus: 'fail',
        moduleStatus: 'fail',
        exitCode: 2,
        observedAt: stamp(observed)
      }),
      { at: observed, module: 'scrutiny' }
    )
  }
  const inventory = {
    nodes: [node('home-nas')],
    services: [{ id: 'smart', name: 'Scrutiny', kind: 'app', runsOn: 'home-nas', endpoints: [] }],
    checks: [{ module: 'scrutiny', conf: 'checks/scrutiny/instances.conf', targets: ['smart', 'retired-service'] }]
  }
  const overview = buildOverviewWithConfig(store, inventory, new Date('2026-11-16T08:05:00Z'), configMetadata())
  const targets = overview.anomalies.map((value) => value.target)
  assert.ok(targets.includes('smart'), 'service 目标的未恢复异常不能被过滤')
  assert.ok(!targets.includes('retired-service'), '已退役 service 的异常只留在历史投影')
})
