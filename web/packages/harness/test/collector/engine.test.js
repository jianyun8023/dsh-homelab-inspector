import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { createCollectorHost, waitForRun } from '../../scripts/fixtures/collector-host.js'
import { CollectorEngine, PROTECTION_REFRESH_MS } from '../../lib/collector/engine.js'
import { RunQueue } from '../../lib/collector/runner.js'
import { ProtectionCollector } from '../../lib/collector/sources/protection.js'
import { Store } from '../../lib/collector/store.js'
import { HomelabGateway } from '../../lib/index.js'

const FIXTURE_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'engine')

async function mountEngine(ctx, settings) {
  await ctx.plugin(CollectorEngine, settings)
  return ctx.get('nestwatchCollector')
}

function engineSettings(dataDir) {
  return {
    repoRoot: FIXTURE_ROOT,
    workspaceDir: path.join(dataDir, 'workspace'),
    bundledRoot: FIXTURE_ROOT,
    dataDir,
    databasePath: path.join(dataDir, 'collector.db'),
    inventoryPath: path.join(FIXTURE_ROOT, 'inventory.yaml'),
    checkTimeoutMs: 30_000,
    disableScheduler: true,
    disableProtectionRefresh: true
  }
}

function workspaceOf(dataDir) {
  return path.join(dataDir, 'workspace')
}

test('引擎在夹具仓库上跑通 run → 投影 → 详情', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-engine-'))
  const ctx = await createCollectorHost()
  const engine = await mountEngine(ctx, engineSettings(dataDir))
  t.after(async () => {
    await ctx.fiber.dispose()
    fs.rmSync(dataDir, { recursive: true, force: true })
  })

  const status = await engine.engineStatus()
  assert.equal(status.state, 'ready', status.error ?? '')
  assert.equal(status.inventory.nodes, 3)
  assert.equal(status.inventory.modules, 2)
  assert.match(status.inventory.version, /^inventory-v3-sha256-/)

  const enqueued = await engine.run({ module: 'openwrt' })
  assert.equal(enqueued.position, 1)
  assert.match(enqueued.configVersion, /^inventory-v3-sha256-/)
  const run = await waitForRun(engine, enqueued.id)
  assert.equal(run.status, 'finished')
  assert.equal(run.valid, true)

  const overview = await engine.overview()
  assert.equal(overview.config.version, status.inventory.version)
  assert.equal(overview.counts.ok, 1)
  // node-fail 未参与本次 openwrt run，缺证据按 stale 降级为 warn。
  assert.equal(overview.counts.warn, 2)
  const nodeOk = overview.nodes.find((node) => node.id === 'parity-node-ok')
  const nodeWarn = overview.nodes.find((node) => node.id === 'parity-node-warn')
  assert.equal(nodeOk.status, 'ok')
  assert.equal(nodeWarn.status, 'warn')

  const history = await engine.history({ module: 'openwrt', limit: 10 })
  assert.equal(history.results.length, 2)
  assert.ok(history.results.every((value) => value.configVersion === enqueued.configVersion))

  const detail = await engine.target({ target: 'parity-node-ok' })
  assert.equal(detail.id, 'parity-node-ok')
  assert.equal(detail.latest.length, 1)
  assert.equal(detail.latest[0].status, 'ok')
  assert.equal(detail.latest[0].checks.length, 2)

  const graph = await engine.graph()
  assert.equal(graph.config.version, status.inventory.version)
  assert.ok(graph.nodes.length >= 3)

  const projection = await engine.projection({ id: enqueued.id })
  assert.equal(projection.nodes.length, 3)
  assert.equal(projection.running, null)

  const inventory = await engine.inventory()
  assert.equal(inventory.config.version, status.inventory.version)
  // 巡检绑定由夹具节点的 components 推导，按注册表顺序。
  assert.deepEqual(inventory.checks, [
    { module: 'openwrt', conf: 'checks/openwrt/hosts.conf', targets: ['parity-node-ok', 'parity-node-warn'] },
    { module: 'proxmox-ve', conf: 'checks/proxmox-ve/hosts.conf', targets: ['parity-node-fail'] }
  ])

  const after = await engine.engineStatus()
  assert.equal(after.lastRun.id, enqueued.id)
  assert.equal(after.lastRun.status, 'finished')
  assert.equal(after.nextScheduledAt, null)
})

test('引擎把 target.error 记录为异常并支持 ack/unack', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-engine-'))
  const ctx = await createCollectorHost()
  const engine = await mountEngine(ctx, engineSettings(dataDir))
  t.after(async () => {
    await ctx.fiber.dispose()
    fs.rmSync(dataDir, { recursive: true, force: true })
  })

  const enqueued = await engine.run({ module: 'proxmox-ve' })
  await waitForRun(engine, enqueued.id)
  const overview = await engine.overview()
  const anomaly = overview.anomalies.find((value) => value.target === 'parity-node-fail')
  assert.ok(anomaly, 'proxmox-ve 夹具应产生 target.error 异常')
  assert.equal(anomaly.acknowledged, false)

  const acked = await engine.ackAnomaly({ id: anomaly.id, duration: '7d', note: '计划内维护' })
  assert.equal(acked.acknowledged, true)
  assert.equal(acked.ackNote, '计划内维护')
  assert.ok(acked.ackExpiresAt)

  const unacked = await engine.unackAnomaly({ id: anomaly.id })
  assert.equal(unacked.acknowledged, false)
  assert.equal(unacked.ackNote, null)
})

test('gateway 始终委托插件内引擎', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-engine-'))
  const ctx = await createCollectorHost()
  const engine = await mountEngine(ctx, engineSettings(dataDir))
  t.after(async () => {
    await ctx.fiber.dispose()
    fs.rmSync(dataDir, { recursive: true, force: true })
  })

  const gateway = Object.create(HomelabGateway.prototype)
  gateway.context = { get: (name) => name === 'nestwatchCollector' ? engine : undefined }
  const overview = await HomelabGateway.prototype.overview.call(gateway)
  assert.equal(overview.nodes.length, 3)
  const inventory = await HomelabGateway.prototype.inventory.call(gateway)
  assert.equal(inventory.checks.length, 2)
  const status = await HomelabGateway.prototype.engineStatus.call(gateway)
  assert.equal(status.state, 'ready')
  assert.equal(status.repoRoot, workspaceOf(dataDir))
  assert.equal(status.inventoryPath, path.join(workspaceOf(dataDir), 'inventory.yaml'))
  assert.equal(status.dataDir, dataDir)
  assert.equal(status.inventory.nodes, 3)
  assert.equal(status.inventory.modules, 2)
})

test('未就绪引擎返回显式错误而不是空数据', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-engine-'))
  const ctx = await createCollectorHost()
  const engine = await mountEngine(ctx, {
    ...engineSettings(dataDir),
    repoRoot: path.join(dataDir, 'missing-repo'),
    inventoryPath: path.join(dataDir, 'missing-repo', 'inventory.yaml')
  })
  t.after(async () => {
    await ctx.fiber.dispose()
    fs.rmSync(dataDir, { recursive: true, force: true })
  })

  const status = await engine.engineStatus()
  assert.equal(status.state, 'failed')
  assert.ok(status.error)
  await assert.rejects(() => engine.overview(), /采集引擎未就绪/)
})

test('workspace 中的 v2 inventory 让引擎进入 failed，错误说明版本且不改写用户文件', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-engine-legacy-'))
  const legacy = [
    'schemaVersion: 2',
    'sites: [{ id: parity-a, name: 站点 A }]',
    'nodes: [{ id: parity-node-ok, name: 稳定节点, site: parity-a, address: 192.0.2.10 }]',
    'edges: []',
    'checks: [{ module: openwrt, conf: checks/openwrt/hosts.conf, targets: [parity-node-ok] }]',
    ''
  ].join('\n')
  fs.mkdirSync(workspaceOf(dataDir), { recursive: true })
  fs.writeFileSync(path.join(workspaceOf(dataDir), 'inventory.yaml'), legacy)
  const ctx = await createCollectorHost()
  const engine = await mountEngine(ctx, engineSettings(dataDir))
  t.after(async () => {
    await ctx.fiber.dispose()
    fs.rmSync(dataDir, { recursive: true, force: true })
  })

  const status = await engine.engineStatus()
  assert.equal(status.state, 'failed')
  assert.match(status.error, /inventory 的 schemaVersion 必须为 3（当前 2）；本版本不兼容旧格式/)
  await assert.rejects(() => engine.overview(), /采集引擎未就绪/)
  assert.equal(fs.readFileSync(path.join(workspaceOf(dataDir), 'inventory.yaml'), 'utf8'), legacy)
})

test('保护来源刷新与巡检调度解耦：关闭调度时启动仍会刷新，可显式关闭', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-engine-'))
  const ctx = await createCollectorHost()
  const engine = await mountEngine(ctx, { ...engineSettings(dataDir), disableProtectionRefresh: true })
  t.after(async () => {
    await ctx.fiber.dispose()
    fs.rmSync(dataDir, { recursive: true, force: true })
  })
  assert.equal((await engine.engineStatus()).state, 'ready')
  const db = new DatabaseSync(path.join(dataDir, 'collector.db'), { readOnly: true })
  try {
    const states = db.prepare('SELECT count(*) AS count FROM protection_job_states').get()
    assert.equal(states.count, 0, 'disableProtectionRefresh 时不应后台刷新保护来源')
  } finally {
    db.close()
  }
})

test('DSH 整点入队并更新下一次计划，卸载引擎后停止巡检和保留策略', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-engine-hourly-'))
  const ctx = await createCollectorHost()
  t.after(async () => {
    await ctx.fiber.dispose()
    fs.rmSync(dataDir, { recursive: true, force: true })
  })
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.parse('2026-01-01T10:59:50Z') })
  const enqueue = t.mock.method(RunQueue.prototype, 'enqueue', async () => {})
  const retention = t.mock.method(Store.prototype, 'applyRetention')
  const fiber = await ctx.plugin(CollectorEngine, { ...engineSettings(dataDir), disableScheduler: false })
  const engine = ctx.get('nestwatchCollector')
  assert.equal((await engine.engineStatus()).nextScheduledAt, '2026-01-01T11:00:00.000Z')
  assert.equal(enqueue.mock.callCount(), 1)
  t.mock.timers.tick(10_000)
  assert.equal(enqueue.mock.callCount(), 2)
  assert.deepEqual(enqueue.mock.calls[1].arguments, [{}, 'scheduled'])
  assert.equal((await engine.engineStatus()).nextScheduledAt, '2026-01-01T12:00:00.000Z')
  await fiber.dispose()
  t.mock.timers.tick(24 * 60 * 60 * 1000)
  assert.equal(enqueue.mock.callCount(), 2)
  assert.equal(retention.mock.callCount(), 1)
})

test('DSH 调度保护刷新，关闭巡检调度仍刷新，卸载引擎后停止', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-engine-timer-'))
  const ctx = await createCollectorHost()
  t.after(async () => {
    await ctx.fiber.dispose()
    fs.rmSync(dataDir, { recursive: true, force: true })
  })
  t.mock.timers.enable({ apis: ['setInterval'] })
  const refresh = t.mock.method(ProtectionCollector.prototype, 'refresh', async () => {})
  const fiber = await ctx.plugin(CollectorEngine, { ...engineSettings(dataDir), disableProtectionRefresh: false })
  const engine = ctx.get('nestwatchCollector')
  assert.equal((await engine.engineStatus()).nextScheduledAt, null)
  assert.equal(refresh.mock.callCount(), 1)
  t.mock.timers.tick(PROTECTION_REFRESH_MS)
  assert.equal(refresh.mock.callCount(), 2)
  await fiber.dispose()
  assert.equal(ctx.get('nestwatchCollector'), undefined)
  t.mock.timers.tick(PROTECTION_REFRESH_MS)
  assert.equal(refresh.mock.callCount(), 2)
})

test('metrics/logs 拒绝未登记的 target 与 selector', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-engine-'))
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-engine-obs-'))
  fs.cpSync(FIXTURE_ROOT, repoRoot, { recursive: true })
  const inventoryPath = path.join(repoRoot, 'inventory.yaml')
  // 只在临时副本里按 id 定位 parity-node-ok 并追加 selector，测试源码不复写夹具地址。
  const inventoryText = fs.readFileSync(inventoryPath, 'utf8').replace(
    /(\{ id: parity-node-ok, [^}\n]*, y: 100) \}/,
    '$1, observability: { prometheus: { selectors: [{ job: node }] }, loki: { selectors: [{ job: node }] } } }'
  )
  assert.match(inventoryText, /\{ id: parity-node-ok, [^}\n]*, observability: \{ prometheus/)
  fs.writeFileSync(inventoryPath, inventoryText)
  const previous = [process.env.NESTWATCH_PROMETHEUS_URL, process.env.NESTWATCH_LOKI_URL]
  delete process.env.NESTWATCH_PROMETHEUS_URL
  delete process.env.NESTWATCH_LOKI_URL
  const ctx = await createCollectorHost()
  const engine = await mountEngine(ctx, {
    ...engineSettings(dataDir),
    repoRoot,
    inventoryPath,
    disableProtectionRefresh: true
  })
  t.after(async () => {
    await ctx.fiber.dispose()
    fs.rmSync(dataDir, { recursive: true, force: true })
    fs.rmSync(repoRoot, { recursive: true, force: true })
    for (const [index, name] of ['NESTWATCH_PROMETHEUS_URL', 'NESTWATCH_LOKI_URL'].entries()) {
      if (previous[index] === undefined) delete process.env[name]
      else process.env[name] = previous[index]
    }
  })

  const unregistered = await engine.metricsRead({ target: 'parity-node-ok', selector: { job: 'attacker' }, metric: 'up' }).then(() => null, (error) => error)
  assert.equal(unregistered.code, 'invalid_observability_selector')
  const unknownTarget = await engine.logsRead({ target: 'not-in-inventory', selector: { job: 'node' } }).then(() => null, (error) => error)
  assert.equal(unknownTarget.code, 'invalid_observability_selector')
  // 已登记 selector 通过校验后才会走到“数据源未配置”，证明校验没有误杀合法请求。
  const registered = await engine.metricsRead({ target: 'parity-node-ok', selector: { job: 'node' }, metric: 'up' }).then(() => null, (error) => error)
  assert.notEqual(registered.code, 'invalid_observability_selector')
})

test('run 拒绝带空格或空的 module，不退化成全量巡检', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-engine-'))
  const ctx = await createCollectorHost()
  const engine = await mountEngine(ctx, engineSettings(dataDir))
  t.after(async () => {
    await ctx.fiber.dispose()
    fs.rmSync(dataDir, { recursive: true, force: true })
  })
  await assert.rejects(() => engine.run({ module: ' openwrt ' }), /invalid_run_request|未知 module/)
  await assert.rejects(() => engine.run({ module: '' }), /invalid_run_request|未知 module/)
})

test('可视化配置：读取、校验、保存并热重载', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-engine-'))
  const ctx = await createCollectorHost()
  const engine = await mountEngine(ctx, engineSettings(dataDir))
  t.after(async () => {
    await ctx.fiber.dispose()
    fs.rmSync(dataDir, { recursive: true, force: true })
  })

  const read = await engine.configRead()
  assert.equal(read.source, 'bundled')
  assert.match(read.yaml, /schemaVersion: 3/)
  assert.equal(read.workspacePath, workspaceOf(dataDir))
  const form = read.providerForms.find(item => item.id === 'dsm-cloud')
  assert.deepEqual(form, { id: 'dsm-cloud', sourceComponent: 'dsm', targetComponent: null,
    minObjects: 1, maxObjects: null, params: [{ key: 'database', label: '数据库路径', kind: 'text' }] })
  assert.doesNotMatch(JSON.stringify(read.providerForms), /credentials|helpers|NESTWATCH_/)

  const invalid = await engine.configValidate({ yaml: 'schemaVersion: 3\nsites: []\n' })
  assert.equal(invalid.ok, false)
  assert.ok(invalid.issues.length > 0 && invalid.issues[0].message)
  assert.equal(invalid.changed, false)

  // v2 文档（带 checks）校验失败，问题说明版本不兼容。
  const legacy = await engine.configValidate({
    yaml: `${read.yaml.replace('schemaVersion: 3', 'schemaVersion: 2').replaceAll(/, components: \[[a-z-]+\]/g, '')}
checks:
  - { module: openwrt, conf: checks/openwrt/hosts.conf, targets: [parity-node-ok, parity-node-warn] }
`
  })
  assert.equal(legacy.ok, false)
  assert.match(legacy.issues.map((issue) => issue.message).join('; '), /schemaVersion 必须为 3（当前 2）/)

  const changed = read.yaml.replace('name: 对拍站点 A', 'name: 对拍站点 A2')
  assert.notEqual(changed, read.yaml)
  const validated = await engine.configValidate({ yaml: changed })
  assert.equal(validated.ok, true, validated.issues.map((issue) => issue.message).join('; '))
  assert.equal(validated.changed, true)
  assert.ok(validated.files.some((file) => file.path.startsWith('checks/')))

  const saved = await engine.configSave({ yaml: changed })
  assert.equal(saved.saved, true)
  assert.notEqual(saved.version, read.version)
  const after = await engine.configRead()
  assert.equal(after.source, 'user')
  assert.match(after.yaml, /对拍站点 A2/)

  // 无效配置不落盘：保存失败后当前配置与上次保存一致。
  await assert.rejects(() => engine.configSave({ yaml: 'schemaVersion: 3\nsites: []\n' }), /inventory|config/)
  assert.equal((await engine.configRead()).digest, saved.digest)

  const reset = await engine.configReset()
  assert.equal(reset.saved, true)
  assert.equal((await engine.configRead()).source, 'bundled')
})

test('引擎关闭时终止运行中的 run，重启后不残留 running/queued', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-engine-'))
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-engine-repo-'))
  fs.cpSync(FIXTURE_ROOT, repoRoot, { recursive: true })
  fs.writeFileSync(path.join(repoRoot, 'checks', 'openwrt', 'check.sh'), '#!/bin/sh\nsleep 30\n', { mode: 0o755 })

  const ctx1 = await createCollectorHost()
  const engine1 = await mountEngine(ctx1, {
    ...engineSettings(dataDir),
    repoRoot,
    bundledRoot: repoRoot,
    inventoryPath: path.join(repoRoot, 'inventory.yaml')
  })
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true })
    fs.rmSync(repoRoot, { recursive: true, force: true })
  })
  const enqueued = await engine1.run({ module: 'openwrt' })
  for (let i = 0; i < 200; i++) {
    const run = await engine1.runStatus({ id: enqueued.id })
    if (run.status === 'running') break
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  await ctx1.fiber.dispose()

  const db = new DatabaseSync(path.join(dataDir, 'collector.db'), { readOnly: true })
  try {
    const row = db.prepare('SELECT status,error FROM runs WHERE id=?').get(enqueued.id)
    assert.equal(row.status, 'failed')
    assert.match(row.error, /collector_shutdown/)
  } finally {
    db.close()
  }

  const ctx2 = await createCollectorHost()
  const engine2 = await mountEngine(ctx2, engineSettings(dataDir))
  t.after(() => ctx2.fiber.dispose())
  assert.equal((await engine2.engineStatus()).state, 'ready')
  const check = new DatabaseSync(path.join(dataDir, 'collector.db'), { readOnly: true })
  try {
    const active = check.prepare("SELECT count(*) AS count FROM runs WHERE status IN ('queued','running')").get()
    assert.equal(active.count, 0, '重启后不应残留 queued/running')
  } finally {
    check.close()
  }
})

test('调度开启时启动补跑一次；已有新鲜结果时重启不再补跑', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-engine-sched-'))
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  const settings = { ...engineSettings(dataDir), disableScheduler: false }
  const countRuns = () => {
    const db = new DatabaseSync(path.join(dataDir, 'collector.db'))
    try {
      return db.prepare('SELECT count(*) AS count FROM runs').get().count
    } finally {
      db.close()
    }
  }

  const ctx1 = await createCollectorHost()
  const engine1 = await mountEngine(ctx1, settings)
  t.after(() => ctx1.fiber.dispose())
  assert.equal((await engine1.engineStatus()).state, 'ready')
  const waitForCount = async (count, timeoutMs = 10_000) => {
    const deadline = Date.now() + timeoutMs
    while (countRuns() < count) {
      if (Date.now() > deadline) throw new Error(`等待 run 数达到 ${count} 超时`)
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }
  await waitForCount(1)
  const first = (() => {
    const db = new DatabaseSync(path.join(dataDir, 'collector.db'))
    try {
      return db.prepare('SELECT id,source,status FROM runs ORDER BY id LIMIT 1').get()
    } finally {
      db.close()
    }
  })()
  assert.equal(first.source, 'scheduled')
  await waitForRun(engine1, first.id)
  await ctx1.fiber.dispose()
  const afterFirst = countRuns()
  assert.equal(afterFirst, 1)

  const ctx2 = await createCollectorHost()
  const engine2 = await mountEngine(ctx2, settings)
  t.after(() => ctx2.fiber.dispose())
  assert.equal((await engine2.engineStatus()).state, 'ready')
  await new Promise((resolve) => setTimeout(resolve, 500))
  assert.equal(countRuns(), afterFirst, '已有新鲜有效结果时不应再次补跑')
  await ctx2.fiber.dispose()
})

test('两个引擎共享同一数据库：并发读正常，run 并发写入都能完成', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-engine-shared-'))
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  const ctx1 = await createCollectorHost()
  const ctx2 = await createCollectorHost()
  const engine1 = await mountEngine(ctx1, engineSettings(dataDir))
  const engine2 = await mountEngine(ctx2, engineSettings(dataDir))
  t.after(async () => {
    await ctx1.fiber.dispose()
    await ctx2.fiber.dispose()
  })
  assert.equal((await engine1.engineStatus()).state, 'ready')
  assert.equal((await engine2.engineStatus()).state, 'ready')
  const [first, second] = await Promise.all([
    engine1.run({ module: 'openwrt' }),
    engine2.run({ module: 'openwrt' })
  ])
  const statuses = await Promise.all([
    waitForRun(engine1, first.id),
    waitForRun(engine2, second.id)
  ])
  assert.deepEqual(statuses.map((run) => run.status), ['finished', 'finished'])
  const overviews = await Promise.all(
    Array.from({ length: 20 }, (_, index) => (index % 2 === 0 ? engine1 : engine2).overview())
  )
  assert.equal(overviews.length, 20)
  assert.equal(overviews[0].nodes.length, 3)
})

test('Scrutiny 数据源只由声明了 scrutiny 组件的服务与遥测任务创建', async (t) => {
  const ctx = await createCollectorHost()
  t.after(() => ctx.fiber.dispose())
  // 夹具没有 scrutiny 服务：存储接口显式报“未配置”，不猜测数据源。
  const plainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-engine-scrutiny-none-'))
  t.after(() => fs.rmSync(plainDir, { recursive: true, force: true }))
  const plain = await mountEngine(ctx, engineSettings(plainDir))
  await assert.rejects(plain.storage(), (error) => error.code === 'storage_unavailable')

  // 声明 scrutiny 服务与遥测任务后，引擎按 scrutiny 组件的绑定创建客户端；
  // 地址不可达，所以读取以上游错误失败，而不是“未配置”。
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-engine-scrutiny-repo-'))
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-engine-scrutiny-data-'))
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(dataDir, { recursive: true, force: true })
  })
  fs.cpSync(FIXTURE_ROOT, root, { recursive: true })
  fs.mkdirSync(path.join(root, 'checks', 'scrutiny'))
  fs.writeFileSync(path.join(root, 'checks', 'scrutiny', 'check.sh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const inventoryFile = path.join(root, 'inventory.yaml')
  fs.writeFileSync(inventoryFile, `${fs.readFileSync(inventoryFile, 'utf8')}
services:
  - { id: smart, name: Scrutiny, runsOn: parity-node-ok, components: [scrutiny], endpoints: [{ protocol: http, host: "127.0.0.1", port: 9 }] }
protectionJobs:
  - jobId: smart-upload
    provider: scrutiny
    category: telemetry
    name: Scrutiny 上传
    source: parity-node-fail
    target: smart
    timezone: Asia/Shanghai
    schedule: 15m
    included: [{ id: "host:parity-node-fail", kind: host, name: 失败节点硬盘 }]
    excluded: []
`)
  const host = await createCollectorHost()
  t.after(() => host.fiber.dispose())
  const engine = await mountEngine(host, { ...engineSettings(dataDir), repoRoot: root, bundledRoot: root, inventoryPath: inventoryFile })
  const status = await engine.engineStatus()
  assert.equal(status.state, 'ready', status.error ?? '')
  await assert.rejects(engine.storage(), (error) => error.code !== 'storage_unavailable')
  // 同一个服务换地址后，存储查询、保护来源与重置均需读取新绑定。
  const { yaml } = await engine.configRead()
  const requests = []
  t.mock.method(globalThis, 'fetch', async url => {
    requests.push(url.port)
    throw new Error('offline fixture')
  })
  await engine.configSave({ yaml: yaml.replace('port: 9', 'port: 8081') })
  await assert.rejects(engine.storage())
  await engine.protection({ refresh: true })
  assert.deepEqual(requests, ['8081', '8081'])
  await engine.configReset()
  await assert.rejects(engine.storage())
  await engine.protection({ refresh: true })
  assert.deepEqual(requests, ['8081', '8081', '9', '9'])
  // 生成的实例清单来自 scrutiny 组件的绑定。
  assert.match(fs.readFileSync(path.join(workspaceOf(dataDir), 'checks', 'scrutiny', 'instances.conf'), 'utf8'), /^smart\thttp:\/\/127\.0\.0\.1:9$/m)
})

test('保存后排队任务按旧快照读取目标，后续任务使用新清单，临时目录回收', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-queue-snapshot-'))
  const ctx = await createCollectorHost()
  t.after(async () => {
    await ctx.fiber.dispose()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  // 暂缓消费队列，让保存严格发生在入队与脚本启动之间。
  const start = RunQueue.prototype.start
  let queue
  t.mock.method(RunQueue.prototype, 'start', function () { queue = this })
  const engine = await mountEngine(ctx, engineSettings(dir))
  const { yaml, version } = await engine.configRead()
  const old = await engine.run({ module: 'openwrt' })
  const saved = await engine.configSave({ yaml: yaml.replace('parity-node-warn', 'new-router') })
  const next = await engine.run({ module: 'openwrt' })
  assert.notEqual(saved.version, version)
  start.call(queue)
  for (const [entry, expected] of [[old, version], [next, saved.version]]) {
    const run = await waitForRun(engine, entry.id)
    assert.equal(run.configVersion, expected)
    assert.equal(run.status, 'finished', run.error)
    assert.equal(run.valid, true)
  }
  const db = new DatabaseSync(path.join(dir, 'collector.db'), { readOnly: true })
  try {
    const targets = id => db.prepare('SELECT target FROM target_results WHERE run_id=? ORDER BY target').all(id).map(row => row.target)
    assert.deepEqual(targets(old.id), ['parity-node-ok', 'parity-node-warn'])
    assert.deepEqual(targets(next.id), ['new-router', 'parity-node-ok'])
  } finally {
    db.close()
  }
  assert.equal(fs.readdirSync(workspaceOf(dir)).some(name => name.startsWith('.run-')), false)
})

test('重启时损坏的配置保留原文，快照降级只读，恢复同一版本后重新允许巡检', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-recovery-'))
  const first = await createCollectorHost()
  const original = await mountEngine(first, engineSettings(dir))
  const { yaml, version, inventoryPath } = await original.configRead()
  await first.fiber.dispose()
  const invalid = 'schemaVersion: 3\nnodes: ['
  fs.writeFileSync(inventoryPath, invalid)
  const second = await createCollectorHost()
  t.after(async () => {
    await second.fiber.dispose()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const refresh = t.mock.method(ProtectionCollector.prototype, 'refresh', async () => {})
  const engine = await mountEngine(second, { ...engineSettings(dir), disableScheduler: false, disableProtectionRefresh: false })
  const status = await engine.engineStatus()
  assert.equal(status.state, 'ready', status.error)
  assert.equal(status.inventory.state, 'degraded')
  assert.ok(status.error)
  assert.equal(status.lastRun, null)
  assert.equal((await engine.overview()).config.version, version)
  assert.equal((await engine.configRead()).yaml, invalid)
  await assert.rejects(engine.run(), { code: 'config_degraded' })
  await engine.protection({ refresh: true })
  assert.equal(refresh.mock.callCount(), 0)
  assert.equal((await engine.configValidate({ yaml })).changed, true)
  await engine.configSave({ yaml })
  assert.equal((await engine.engineStatus()).inventory.state, 'active')
  assert.equal((await engine.engineStatus()).error, null)
  await engine.protection({ refresh: true })
  assert.equal(refresh.mock.callCount(), 1)
  const run = await engine.run({ module: 'openwrt' })
  assert.equal((await waitForRun(engine, run.id)).status, 'finished')
})
