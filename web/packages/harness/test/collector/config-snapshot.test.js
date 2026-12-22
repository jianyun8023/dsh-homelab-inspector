/**
 * config-snapshot.ts 的回归测试：首次发布、重复加载、降级保留 LKG、从库恢复、
 * 审计事件顺序与 retired 状态迁移。
 *
 * fixture inventory 与 golden canonical 沿用 Go 侧 `internal/config/snapshot_test.go`
 * 的结构与编码规则，地址换成 RFC 5737 文档网段；golden version/digest 为该
 * canonical 字节的 sha256，用于证明 canonical/digest 的生成规则不变。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  ConfigSnapshotError,
  SnapshotManager,
  STATE_ACTIVE,
  STATE_DEGRADED
} from '../../lib/collector/config-snapshot.js'
import { Store } from '../../lib/collector/store.js'
import { canonicalInventory, loadInventory } from '../../lib/collector/inventory.js'

// ---- 夹具与工具 ----

/** 对应 Go `internal/config/snapshot_test.go` 的 fixtureInventory（地址已换成文档网段）。 */
const FIXTURE_INVENTORY = `
schemaVersion: 2
sites:
  - id: home
    name: Home
    cidrs: [192.0.2.0/24, 198.51.100.0/24]
nodes:
  - id: target
    name: Target
    site: home
    address: 192.0.2.1
    x: 1
    y: 2
    observability:
      prometheus:
        selectors:
          - job: node
            instance: target
      loki:
        selectors: []
edges: []
services: []
relations: []
checks:
  - module: openwrt
    conf: checks/openwrt/hosts.conf
    targets: [target]
protectionJobs: []
`

/** 同一 fixture 的 canonical JSON 与版本（结构对应 snapshot_test.go:84 的 Go 断言值）。 */
const GOLDEN_CANONICAL =
  '{"checks":[{"conf":"checks/openwrt/hosts.conf","module":"openwrt","targets":["target"]}],' +
  '"edges":[],"nodes":[{"address":"192.0.2.1","id":"target","name":"Target","observability":' +
  '{"loki":{"selectors":[]},"prometheus":{"selectors":[{"instance":"target","job":"node"}]}},' +
  '"site":"home","x":1,"y":2}],"schemaVersion":2,"sites":[{"cidrs":["192.0.2.0/24",' +
  '"198.51.100.0/24"],"id":"home","name":"Home"}]}'
const GOLDEN_VERSION = 'inventory-v2-sha256-b4cec7a3ab85ce60b6dfc74c415e79eb3da68f7445aa23c60de66f4f5c7930a8'
const GOLDEN_DIGEST = `sha256:${GOLDEN_VERSION.split('sha256-')[1]}`

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nestwatch-config-snapshot-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function writeFiles(root, files) {
  for (const [relative, content] of Object.entries(files)) {
    const filename = path.join(root, relative)
    fs.mkdirSync(path.dirname(filename), { recursive: true })
    if (typeof content === 'string') {
      fs.writeFileSync(filename, content)
      continue
    }
    fs.writeFileSync(filename, content.body)
    fs.chmodSync(filename, content.mode)
  }
}

/** 与 Go newInventoryFixture 一致的最小可加载仓库。 */
function repoFixture(t, inventoryText = FIXTURE_INVENTORY) {
  const root = tempDir(t)
  writeFiles(root, {
    'inventory.yaml': inventoryText,
    'checks/openwrt/hosts.conf': 'target\tTarget\n',
    'checks/openwrt/check.sh': { body: '#!/bin/sh\nexit 0\n', mode: 0o755 }
  })
  return root
}

/** 与 Store 落库一致的时间字符串（UTC ISO，整秒不带小数，对应 Go RFC3339Nano）。 */
function stamp(date) {
  const iso = date.toISOString()
  return iso.endsWith('.000Z') ? `${iso.slice(0, -5)}Z` : iso.replace(/0+Z$/, 'Z')
}

function inspect(file, fn) {
  const db = new DatabaseSync(file)
  try {
    return fn(db)
  } finally {
    db.close()
  }
}

/** 手工构造一条 config_snapshots 记录，用于覆盖从库恢复的校验分支。 */
function snapshotRecord(loaded, now, overrides = {}) {
  return {
    version: loaded.version,
    digest: loaded.digest,
    schemaVersion: loaded.inventory.schemaVersion,
    state: STATE_ACTIVE,
    inventoryJson: loaded.canonical,
    loadedAt: stamp(now),
    publishedAt: stamp(now),
    sourceKind: 'inventory-file',
    sourcePath: 'inventory.yaml',
    sourceRevision: null,
    errorCode: null,
    errorMessage: null,
    ...overrides
  }
}

function auditEvent(record, now) {
  return {
    event: 'published',
    occurredAt: stamp(now),
    oldVersion: null,
    newVersion: record.version,
    digest: record.digest,
    schemaVersion: record.schemaVersion,
    sourceRevision: null,
    result: 'success',
    errorCode: null,
    errorMessage: null
  }
}

// ---- 1. 首次加载 ----

test('首次加载发布 active 快照、写库并记录审计事件', (t) => {
  const root = repoFixture(t)
  const store = Store.open(':memory:')
  t.after(() => store.close())
  const now = new Date('2026-08-30T09:00:00Z')
  const manager = new SnapshotManager(root, store, () => now)

  const current = manager.current()
  // canonical 与 golden 字面量一致，digest/version 为其 sha256。
  assert.equal(current.metadata.version, GOLDEN_VERSION)
  assert.equal(current.metadata.digest, GOLDEN_DIGEST)
  assert.equal(current.metadata.schemaVersion, 2)
  assert.equal(current.metadata.state, STATE_ACTIVE)
  assert.equal(current.metadata.loadedAt, stamp(now))
  assert.deepEqual(current.metadata.source, { kind: 'inventory-file', path: 'inventory.yaml', revision: null })
  assert.equal(current.metadata.error, null)
  assert.equal(current.inventory.nodes[0].id, 'target')
  assert.equal(canonicalInventory(current.inventory), GOLDEN_CANONICAL)

  const snapshot = manager.currentSnapshot()
  assert.equal(snapshot.ok, true)
  assert.deepEqual(snapshot.metadata, current.metadata)
  assert.deepEqual(snapshot.inventory, current.inventory)
  assert.deepEqual(manager.currentInventory(), current.inventory)
  const inventorySnapshot = manager.currentInventorySnapshot()
  assert.equal(inventorySnapshot.version, GOLDEN_VERSION)
  assert.equal(inventorySnapshot.ok, true)
  assert.deepEqual(inventorySnapshot.inventory, current.inventory)

  // 库内记录：canonical JSON 原文、source 信息与时间戳。
  assert.deepEqual(store.activeConfigSnapshot(), {
    version: GOLDEN_VERSION,
    digest: GOLDEN_DIGEST,
    schemaVersion: 2,
    state: STATE_ACTIVE,
    inventoryJson: GOLDEN_CANONICAL,
    loadedAt: stamp(now),
    publishedAt: stamp(now),
    sourceKind: 'inventory-file',
    sourcePath: 'inventory.yaml',
    sourceRevision: null,
    errorCode: null,
    errorMessage: null
  })

  const events = store.configAuditEvents()
  assert.deepEqual(
    events.map((event) => event.event),
    ['candidate_loaded', 'validated', 'published']
  )
  assert.deepEqual(
    events.map((event) => event.sequence),
    [1, 2, 3]
  )
  for (const event of events) {
    assert.equal(event.occurredAt, stamp(now))
    assert.equal(event.digest, GOLDEN_DIGEST)
    assert.equal(event.schemaVersion, 2)
    assert.equal(event.sourceRevision, null)
    assert.equal(event.errorCode, null)
    assert.equal(event.errorMessage, null)
  }
  assert.equal(events[0].oldVersion, null)
  assert.equal(events[0].newVersion, GOLDEN_VERSION)
  assert.equal(events[0].result, 'success')
  assert.equal(events[2].oldVersion, null)
  assert.equal(events[2].newVersion, GOLDEN_VERSION)
  assert.equal(events[2].result, 'success')
})

// ---- 2. 重复加载 ----

test('重复加载同版本不重复发布，只追加 unchanged 审计', (t) => {
  const root = repoFixture(t)
  const file = path.join(tempDir(t), 'collector.db')
  const t0 = new Date('2026-08-30T09:00:00Z')
  const t1 = new Date('2026-08-30T10:00:00Z')
  let now = t0
  const store = Store.open(file)
  try {
    const manager = new SnapshotManager(root, store, () => now)
    now = t1
    const reloaded = manager.reloadFromSource()

    // 返回的是当前快照（未重新发布），loadedAt/publishedAt 保持首次加载时间。
    assert.equal(reloaded.metadata.version, GOLDEN_VERSION)
    assert.equal(reloaded.metadata.state, STATE_ACTIVE)
    assert.equal(reloaded.metadata.loadedAt, stamp(t0))
    assert.deepEqual(reloaded.metadata, manager.current().metadata)

    const record = store.activeConfigSnapshot()
    assert.equal(record.version, GOLDEN_VERSION)
    assert.equal(record.loadedAt, stamp(t0))
    assert.equal(record.publishedAt, stamp(t0))

    const events = store.configAuditEvents()
    assert.deepEqual(
      events.map((event) => event.event),
      ['candidate_loaded', 'validated', 'published', 'candidate_loaded', 'validated', 'unchanged']
    )
    assert.equal(events[3].oldVersion, GOLDEN_VERSION)
    assert.equal(events[3].newVersion, GOLDEN_VERSION)
    assert.equal(events[5].oldVersion, GOLDEN_VERSION)
    assert.equal(events[5].newVersion, GOLDEN_VERSION)
    assert.equal(events[5].result, 'unchanged')
    assert.equal(events[5].errorCode, null)
    assert.equal(events[5].errorMessage, null)
    assert.equal(events[5].occurredAt, stamp(t1))
  } finally {
    store.close()
  }

  inspect(file, (db) => {
    assert.equal(db.prepare('SELECT count(*) AS count FROM config_snapshots').get().count, 1)
    assert.equal(
      db.prepare("SELECT value FROM collector_metadata WHERE key='active_config_version'").get().value,
      GOLDEN_VERSION
    )
  })
})

// ---- 3. 降级保留 LKG 与恢复 ----

test('reload 失败保留 last-known-good 并记录 degraded，修复后重新发布', (t) => {
  const root = repoFixture(t)
  const store = Store.open(':memory:')
  t.after(() => store.close())
  const t0 = new Date('2026-08-30T08:00:00Z')
  let now = t0
  const manager = new SnapshotManager(root, store, () => now)
  const initial = manager.current()

  // 派生目标清单与 inventory 不一致 → inventory.Load 校验失败。
  fs.writeFileSync(path.join(root, 'checks/openwrt/hosts.conf'), 'other\tOther\n')
  now = new Date('2026-08-30T08:30:00Z')
  assert.throws(
    () => manager.reloadFromSource(),
    (error) => {
      assert.ok(error instanceof ConfigSnapshotError)
      assert.equal(error.code, 'source_invalid')
      assert.ok(!error.message.includes(root))
      return true
    }
  )

  const degraded = manager.current()
  assert.equal(degraded.metadata.version, initial.metadata.version)
  assert.equal(degraded.metadata.state, STATE_DEGRADED)
  assert.equal(degraded.metadata.error.code, 'source_invalid')
  assert.ok(!degraded.metadata.error.message.includes(root))
  assert.ok(degraded.metadata.error.message.length <= 512)
  // degraded 时 inventory 仍可读，但不得被当成 active 配置。
  assert.equal(manager.currentSnapshot().ok, false)
  const inventorySnapshot = manager.currentInventorySnapshot()
  assert.equal(inventorySnapshot.ok, false)
  assert.equal(inventorySnapshot.version, initial.metadata.version)
  assert.equal(inventorySnapshot.inventory.nodes[0].id, 'target')

  const record = store.activeConfigSnapshot()
  assert.equal(record.state, STATE_DEGRADED)
  assert.equal(record.errorCode, 'source_invalid')
  assert.equal(record.errorMessage, degraded.metadata.error.message)

  const events = store.configAuditEvents()
  assert.deepEqual(
    events.map((event) => event.event),
    ['candidate_loaded', 'validated', 'published', 'rejected']
  )
  const rejected = events[3]
  assert.equal(rejected.oldVersion, initial.metadata.version)
  assert.equal(rejected.newVersion, null)
  assert.equal(rejected.result, 'rejected')
  assert.equal(rejected.errorCode, 'source_invalid')
  assert.equal(rejected.digest, initial.metadata.digest)
  assert.equal(rejected.schemaVersion, 2)

  // 修复源后 reload 重新发布同一版本并清除 degraded。
  fs.writeFileSync(path.join(root, 'checks/openwrt/hosts.conf'), 'target\tTarget\n')
  const recovered = manager.reloadFromSource()
  assert.equal(recovered.metadata.state, STATE_ACTIVE)
  assert.equal(recovered.metadata.version, initial.metadata.version)
  assert.equal(recovered.metadata.error, null)
  assert.equal(manager.currentSnapshot().ok, true)
  assert.deepEqual(
    store.configAuditEvents().map((event) => event.event),
    ['candidate_loaded', 'validated', 'published', 'rejected', 'candidate_loaded', 'validated', 'published']
  )
  const republished = store.activeConfigSnapshot()
  assert.equal(republished.state, STATE_ACTIVE)
  assert.equal(republished.errorCode, null)
  assert.equal(republished.errorMessage, null)
})

// ---- 4. 从库恢复（启动时源无效） ----

test('源无效时启动从库恢复 last-known-good 并标记 degraded', (t) => {
  const root = repoFixture(t)
  const file = path.join(tempDir(t), 'collector.db')
  const now = new Date('2026-08-30T09:00:00Z')
  const store = Store.open(file)
  const first = new SnapshotManager(root, store, () => now)
  const wantVersion = first.current().metadata.version
  store.close()

  // 源被改坏，重启后只能用库内 LKG。
  fs.writeFileSync(path.join(root, 'inventory.yaml'), 'schemaVersion: 999\n')
  const restartedStore = Store.open(file)
  try {
    const restarted = new SnapshotManager(root, restartedStore, () => now)
    const current = restarted.current()
    assert.equal(current.metadata.version, wantVersion)
    assert.equal(current.metadata.digest, GOLDEN_DIGEST)
    assert.equal(current.metadata.state, STATE_DEGRADED)
    assert.equal(current.metadata.error.code, 'source_invalid')
    assert.ok(!current.metadata.error.message.includes(root))
    assert.equal(current.inventory.nodes[0].id, 'target')
    assert.equal(restarted.currentSnapshot().ok, false)
    assert.equal(restarted.currentInventorySnapshot().ok, false)

    const events = restartedStore.configAuditEvents()
    assert.deepEqual(
      events.map((event) => event.event),
      ['candidate_loaded', 'validated', 'published', 'degraded_recovery']
    )
    const recovery = events[3]
    assert.equal(recovery.oldVersion, wantVersion)
    assert.equal(recovery.newVersion, wantVersion)
    assert.equal(recovery.result, 'recovered')
    assert.equal(recovery.errorCode, 'source_invalid')
    assert.equal(recovery.digest, GOLDEN_DIGEST)
    assert.equal(recovery.schemaVersion, 2)

    const record = restartedStore.activeConfigSnapshot()
    assert.equal(record.version, wantVersion)
    assert.equal(record.state, STATE_DEGRADED)
    assert.equal(record.errorCode, 'source_invalid')
    assert.equal(record.errorMessage, current.metadata.error.message)
  } finally {
    restartedStore.close()
  }
})

test('源无效且没有 last-known-good 时构造失败关闭', (t) => {
  const root = repoFixture(t, 'schemaVersion: 999\n')
  const store = Store.open(':memory:')
  t.after(() => store.close())
  const now = new Date('2026-08-30T09:00:00Z')

  assert.throws(
    () => new SnapshotManager(root, store, () => now),
    (error) => {
      assert.ok(error instanceof ConfigSnapshotError)
      assert.equal(error.code, 'config_unavailable')
      assert.match(error.message, /没有可用的 last-known-good 快照/)
      assert.ok(!error.message.includes(root))
      return true
    }
  )
  assert.equal(store.activeConfigSnapshot(), null)
  assert.deepEqual(store.configAuditEvents(), [])
})

// ---- 5. 从库恢复的严格校验 ----

test('从库恢复拒绝未知字段、摘要不匹配与来源不匹配的快照', (t) => {
  const now = new Date('2026-08-30T09:00:00Z')

  function brokenSourceRepo() {
    // 源无效（schemaVersion 999），强制走从库恢复分支。
    return repoFixture(t, 'schemaVersion: 999\n')
  }

  function prepare(record) {
    const store = Store.open(':memory:')
    store.publishConfigSnapshot(record, auditEvent(record, now))
    return store
  }

  // 未知字段：对应 Go decodeInventory 的 DisallowUnknownFields。
  const unknownRoot = repoFixture(t)
  const unknownLoaded = loadInventory(unknownRoot)
  fs.writeFileSync(path.join(unknownRoot, 'inventory.yaml'), 'schemaVersion: 999\n')
  const unknownRecord = snapshotRecord(unknownLoaded, now, {
    inventoryJson: unknownLoaded.canonical.replace('{"checks":', '{"unexpected":true,"checks":')
  })
  const unknownStore = prepare(unknownRecord)
  try {
    assert.throws(
      () => new SnapshotManager(unknownRoot, unknownStore, () => now),
      (error) => {
        assert.ok(error instanceof ConfigSnapshotError)
        assert.equal(error.code, 'config_unavailable')
        assert.match(error.message, /校验 last-known-good 快照失败/)
        assert.match(error.message, /未知字段/)
        return true
      }
    )
  } finally {
    unknownStore.close()
  }

  // 摘要不匹配：inventory 内容被篡改，但 digest/version 仍是旧的。
  const tamperedRoot = repoFixture(t)
  const tamperedLoaded = loadInventory(tamperedRoot)
  fs.writeFileSync(path.join(tamperedRoot, 'inventory.yaml'), 'schemaVersion: 999\n')
  const tamperedRecord = snapshotRecord(tamperedLoaded, now, {
    inventoryJson: tamperedLoaded.canonical.replace('"name":"Target"', '"name":"Tampered"')
  })
  const tamperedStore = prepare(tamperedRecord)
  try {
    assert.throws(
      () => new SnapshotManager(tamperedRoot, tamperedStore, () => now),
      (error) => {
        assert.ok(error instanceof ConfigSnapshotError)
        assert.match(error.message, /摘要不匹配/)
        return true
      }
    )
  } finally {
    tamperedStore.close()
  }

  // 来源不匹配：last-known-good 不是 inventory-file 快照。
  const sourceRoot = brokenSourceRepo()
  const sourceLoaded = loadInventory(repoFixture(t))
  const sourceRecord = snapshotRecord(sourceLoaded, now, { sourceKind: 'git' })
  const sourceStore = prepare(sourceRecord)
  try {
    assert.throws(
      () => new SnapshotManager(sourceRoot, sourceStore, () => now),
      (error) => {
        assert.ok(error instanceof ConfigSnapshotError)
        assert.match(error.message, /来源与 inventory 源不一致/)
        return true
      }
    )
  } finally {
    sourceStore.close()
  }
})

// ---- 6. retired 状态迁移 ----

test('发布新版本把旧 active/degraded 快照迁移为 retired', (t) => {
  const root = repoFixture(t)
  const file = path.join(tempDir(t), 'collector.db')
  const t0 = new Date('2026-08-30T09:00:00Z')
  const t1 = new Date('2026-08-30T10:00:00Z')
  let now = t0
  const store = Store.open(file)
  let firstVersion
  let secondVersion
  try {
    const manager = new SnapshotManager(root, store, () => now)
    firstVersion = manager.current().metadata.version

    // 先让当前快照降级：旧行处于 degraded，发布新版本时必须一并 retire 并清空错误。
    fs.writeFileSync(path.join(root, 'checks/openwrt/hosts.conf'), 'other\tOther\n')
    assert.throws(() => manager.reloadFromSource())
    assert.equal(store.activeConfigSnapshot().state, STATE_DEGRADED)

    // 修复派生清单并修改 inventory 内容 → 新的 canonical/version。
    fs.writeFileSync(path.join(root, 'checks/openwrt/hosts.conf'), 'target\tTarget\n')
    fs.writeFileSync(
      path.join(root, 'inventory.yaml'),
      FIXTURE_INVENTORY.replace('name: Target', 'name: Target Renamed')
    )
    now = t1
    const published = manager.reloadFromSource()
    secondVersion = published.metadata.version
    assert.notEqual(secondVersion, firstVersion)
    assert.equal(published.metadata.state, STATE_ACTIVE)
    assert.equal(store.activeConfigSnapshot().version, secondVersion)
    assert.equal(store.activeConfigSnapshot().state, STATE_ACTIVE)
  } finally {
    store.close()
  }

  inspect(file, (db) => {
    const rows = db
      .prepare('SELECT version,state,error_code,error_message FROM config_snapshots ORDER BY published_at')
      .all()
    assert.deepEqual(
      rows.map((row) => ({ ...row })),
      [
        { version: firstVersion, state: 'retired', error_code: null, error_message: null },
        { version: secondVersion, state: 'active', error_code: null, error_message: null }
      ]
    )
    assert.equal(
      db.prepare("SELECT value FROM collector_metadata WHERE key='active_config_version'").get().value,
      secondVersion
    )
  })
})

// ---- 7. 读取隔离与错误脱敏 ----

test('current 返回独立副本，调用方修改不影响快照', (t) => {
  const root = repoFixture(t)
  const store = Store.open(':memory:')
  t.after(() => store.close())
  const now = new Date('2026-08-30T09:00:00Z')
  const manager = new SnapshotManager(root, store, () => now)

  const first = manager.current()
  first.inventory.nodes[0].name = 'Mutated'
  first.metadata.source.kind = 'mutated'
  first.metadata.error = { code: 'mutated', message: 'mutated' }

  const second = manager.current()
  assert.equal(second.inventory.nodes[0].name, 'Target')
  assert.equal(second.metadata.source.kind, 'inventory-file')
  assert.equal(second.metadata.error, null)
  // inventory 与 metadata 必须来自同一份快照。
  assert.equal(canonicalInventory(second.inventory), GOLDEN_CANONICAL)
  assert.equal(second.metadata.version, GOLDEN_VERSION)
})

test('源缺失时错误消息脱敏为 "." 且不超过 512 字符', (t) => {
  const root = repoFixture(t)
  const store = Store.open(':memory:')
  t.after(() => store.close())
  const now = new Date('2026-08-30T09:00:00Z')
  const manager = new SnapshotManager(root, store, () => now)

  fs.rmSync(path.join(root, 'inventory.yaml'))
  assert.throws(
    () => manager.reloadFromSource(),
    (error) => {
      assert.ok(error instanceof ConfigSnapshotError)
      assert.equal(error.code, 'source_invalid')
      return true
    }
  )
  const failure = manager.current().metadata.error
  assert.ok(failure.message.includes('.'))
  assert.ok(!failure.message.includes(root))
  assert.ok(failure.message.length <= 512)
  assert.equal(store.activeConfigSnapshot().errorMessage, failure.message)
})

test('快照接受备份来源 params 并原样保留，未知参数字段仍被拒绝', (t) => {
  const params = {
    directory: '/vol1/1000/backups', prefix: 'lab-nas-nvme0', device: 'nvme0n1'
  }
  const job = (extra = {}) => FIXTURE_INVENTORY.replace('protectionJobs: []', `protectionJobs:
  - jobId: nas-system-image
    provider: fnos-image
    category: backup
    name: 系统盘镜像
    source: target
    target: 本地镜像
    timezone: Asia/Shanghai
    schedule: manual
    params: ${JSON.stringify({ ...params, ...extra })}
    included:
      - { id: p1, kind: partition, name: p1 }
    excluded: []
`)
  const store = Store.open(':memory:')
  t.after(() => store.close())
  const now = new Date('2026-08-30T09:00:00Z')
  const manager = new SnapshotManager(repoFixture(t, job()), store, () => now)
  const current = manager.current()
  assert.equal(current.metadata.state, STATE_ACTIVE)
  assert.deepEqual(current.inventory.protectionJobs[0].params, params)
  assert.match(canonicalInventory(current.inventory), /"params":\{"device":"nvme0n1","directory":"\/vol1\/1000\/backups","prefix":"lab-nas-nvme0"\}/)
  assert.throws(
    () => new SnapshotManager(repoFixture(t, job({ extra: 'x' })), Store.open(':memory:'), () => now),
    /未知字段 "extra"/
  )
})
