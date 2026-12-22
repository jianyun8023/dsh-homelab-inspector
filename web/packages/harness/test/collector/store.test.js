import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Store } from '../../lib/collector/store.js'

// ---- 夹具与工具 ----

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nestwatch-store-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** 与 Store 落库一致的时间字符串（UTC ISO，整秒不带小数，对应 Go RFC3339Nano）。 */
function stamp(date) {
  const iso = date.toISOString()
  return iso.endsWith('.000Z') ? `${iso.slice(0, -5)}Z` : iso.replace(/0+Z$/, 'Z')
}

function event(type, fields = {}) {
  return {
    schemaVersion: 2,
    type,
    module: 'dns',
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

/** 构造一个 marker-v2 module 事件序列，target_end 的 observedAt 决定落库时间。 */
function moduleFixture({
  module = 'dns',
  target = 'lab-dns',
  checks = [],
  graph = [],
  targetStatus = 'ok',
  targetError = null,
  moduleStatus = 'ok',
  moduleError = null,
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
  events.push(event('module_end', { module, status: moduleStatus, exitCode, error: moduleError }))
  return parsed(events)
}

/** 建 run → 启动 → 落库 → 结束，返回 runId。 */
function persistRun(store, fixture, options = {}) {
  const at = options.at ?? new Date('2026-09-01T00:00:00Z')
  const runId = store.createRun(
    options.source ?? 'scheduled',
    options.request ?? { module: null, target: null },
    at,
    options.configVersion ?? ''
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

function inspect(file, fn) {
  const db = new DatabaseSync(file)
  try {
    return fn(db)
  } finally {
    db.close()
  }
}

function createDatabase(file, sql) {
  const db = new DatabaseSync(file)
  try {
    db.exec(sql)
  } finally {
    db.close()
  }
}

const LEGACY_RUNS_SCHEMA = `
CREATE TABLE runs (
  id INTEGER PRIMARY KEY,
  source TEXT NOT NULL CHECK(source IN ('manual','scheduled')),
  requested_module TEXT,
  requested_target TEXT,
  status TEXT NOT NULL CHECK(status IN ('queued','running','finished','failed')),
  queued_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  error TEXT,
  valid INTEGER NOT NULL DEFAULT 0 CHECK(valid IN (0,1))
);
`

const LEGACY_ANOMALY_SCHEMA = `
CREATE TABLE anomaly_occurrences (
  id INTEGER PRIMARY KEY,
  module TEXT NOT NULL,
  target TEXT NOT NULL,
  check_id TEXT NOT NULL,
  opened_at TEXT NOT NULL,
  closed_at TEXT,
  last_status TEXT NOT NULL,
  last_run_id INTEGER NOT NULL
);
`

// ---- 1. schema 与迁移 ----

test('新建数据库建立 schema v6 并重复打开保持幂等', (t) => {
  const dir = tempDir(t)
  const file = path.join(dir, 'collector.db')
  const store = Store.open(file)
  store.close()
  // 重复打开不应重复建表或报错。
  const reopened = Store.open(file)
  const runId = reopened.createRun('manual', { module: 'dns', target: 'lab-dns' }, new Date('2026-09-01T00:00:00Z'), '')
  assert.equal(reopened.getRun(runId).status, 'queued')
  reopened.close()

  inspect(file, (db) => {
    assert.equal(
      db.prepare("SELECT value FROM collector_metadata WHERE key='schema_id'").get().value,
      'nest-watch-go-v2'
    )
    assert.equal(db.prepare('SELECT max(version) AS version FROM schema_migrations').get().version, 6)
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((row) => row.name)
    assert.deepEqual(tables, [
      'anomaly_occurrences',
      'check_results',
      'collector_metadata',
      'config_audit_events',
      'config_snapshots',
      'graph_observations',
      'module_results',
      'protection_executions',
      'protection_items',
      'protection_job_states',
      'recovery_verifications',
      'runs',
      'schema_migrations',
      'target_results'
    ])
    assert.equal(
      db.prepare("SELECT count(*) AS count FROM sqlite_master WHERE type='index' AND name='anomaly_open_unique'").get().count,
      1
    )
    assert.equal(db.prepare("SELECT count(*) AS count FROM pragma_table_info('runs') WHERE name='config_version'").get().count, 1)
    // journal_mode=WAL 持久化在数据库文件里。
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal')
  })
})

test('拒绝旧 Collector 数据库', (t) => {
  const dir = tempDir(t)
  const file = path.join(dir, 'collector.db')
  createDatabase(file, 'CREATE TABLE runs(id INTEGER PRIMARY KEY);')
  assert.throws(() => Store.open(file), /不兼容的 Collector 数据库/)
})

test('拒绝不支持的 schema_id 与缺失迁移表', (t) => {
  const dir = tempDir(t)
  const unknown = path.join(dir, 'unknown.db')
  createDatabase(
    unknown,
    `CREATE TABLE collector_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
INSERT INTO collector_metadata(key,value) VALUES('schema_id','some-other-schema');
INSERT INTO schema_migrations(version,applied_at) VALUES(6,'2026-08-01T00:00:00Z');`
  )
  assert.throws(() => Store.open(unknown), /不支持的 Collector 数据库 schema/)

  const missingId = path.join(dir, 'missing-id.db')
  createDatabase(
    missingId,
    `CREATE TABLE collector_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);`
  )
  assert.throws(() => Store.open(missingId), /不支持的 Collector 数据库 schema/)

  const missingMigrations = path.join(dir, 'missing-migrations.db')
  createDatabase(
    missingMigrations,
    `CREATE TABLE collector_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
INSERT INTO collector_metadata(key,value) VALUES('schema_id','nest-watch-go-v2');`
  )
  assert.throws(() => Store.open(missingMigrations), /不支持的 Collector 数据库迁移版本/)
})

test('v1 数据库迁移到 v6', (t) => {
  const dir = tempDir(t)
  const file = path.join(dir, 'collector.db')
  createDatabase(
    file,
    `CREATE TABLE collector_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
${LEGACY_RUNS_SCHEMA}
${LEGACY_ANOMALY_SCHEMA}
INSERT INTO collector_metadata(key,value) VALUES('schema_id','nest-watch-go-v1');
INSERT INTO schema_migrations(version,applied_at) VALUES(1,'2026-08-01T00:00:00Z');
INSERT INTO anomaly_occurrences(module,target,check_id,opened_at,last_status,last_run_id) VALUES('dns','lab-dns','dns.ready','2026-08-01T00:00:00Z','warn',1);`
  )
  const store = Store.open(file)
  try {
    const anomaly = store.getAnomaly(1)
    assert.equal(anomaly.checkId, 'dns.ready')
    assert.equal(anomaly.acknowledgedAt, null)
    assert.equal(store.ackAnomaly(1, null, null, new Date('2026-08-02T00:00:00Z')), true)
  } finally {
    store.close()
  }
  inspect(file, (db) => {
    assert.equal(db.prepare('SELECT max(version) AS version FROM schema_migrations').get().version, 6)
    assert.equal(db.prepare('SELECT count(*) AS count FROM pragma_table_info(\'anomaly_occurrences\') WHERE name=\'ack_note\'').get().count, 1)
    for (const table of ['protection_job_states', 'protection_executions', 'protection_items', 'recovery_verifications', 'graph_observations', 'config_snapshots', 'config_audit_events']) {
      assert.equal(
        db.prepare("SELECT count(*) AS count FROM sqlite_master WHERE type='table' AND name=?").get(table).count,
        1,
        `缺少表 ${table}`
      )
    }
  })
})

test('v2 数据库迁移到 v6 后可读写异常确认', (t) => {
  const dir = tempDir(t)
  const file = path.join(dir, 'collector.db')
  createDatabase(
    file,
    `CREATE TABLE collector_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
${LEGACY_RUNS_SCHEMA}
${LEGACY_ANOMALY_SCHEMA}
INSERT INTO collector_metadata(key,value) VALUES('schema_id','nest-watch-go-v2');
INSERT INTO schema_migrations(version,applied_at) VALUES(2,'2026-08-01T00:00:00Z');
INSERT INTO anomaly_occurrences(module,target,check_id,opened_at,last_status,last_run_id) VALUES('dns','lab-dns','dns.ready','2026-08-01T00:00:00Z','warn',1);`
  )
  const store = Store.open(file)
  try {
    const anomaly = store.getAnomaly(1)
    assert.equal(anomaly.checkId, 'dns.ready')
    assert.equal(store.ackAnomaly(1, null, '迁移后确认', new Date('2026-08-02T00:00:00Z')), true)
    assert.equal(store.getAnomaly(1).ackNote, '迁移后确认')
  } finally {
    store.close()
  }
  inspect(file, (db) => {
    assert.equal(db.prepare('SELECT max(version) AS version FROM schema_migrations').get().version, 6)
  })
})

test('v4 数据库迁移到 v6 保留旧 run 并补 config_version', (t) => {
  const dir = tempDir(t)
  const file = path.join(dir, 'collector.db')
  createDatabase(
    file,
    `CREATE TABLE collector_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
${LEGACY_RUNS_SCHEMA}
INSERT INTO collector_metadata(key,value) VALUES('schema_id','nest-watch-go-v2');
INSERT INTO schema_migrations(version,applied_at) VALUES(4,'2026-08-29T00:00:00Z');
INSERT INTO runs(id,source,requested_module,status,queued_at,started_at,finished_at,valid)
VALUES(1,'scheduled','dns','finished','2026-08-29T00:00:00Z','2026-08-29T00:00:01Z','2026-08-29T00:00:02Z',1);`
  )
  const store = Store.open(file)
  try {
    const oldRun = store.getRun(1)
    assert.equal(oldRun.configVersion, 'legacy-unknown')
    assert.equal(oldRun.status, 'finished')
    assert.equal(oldRun.valid, true)
    assert.equal(oldRun.queuedAt, '2026-08-29T00:00:00Z')
    assert.equal(store.activeConfigSnapshot(), null)
    const newRunId = store.createRun('manual', { module: null, target: null }, new Date('2026-08-30T00:00:00Z'), 'config-v6')
    const newRun = store.getRun(newRunId)
    assert.equal(newRun.configVersion, 'config-v6')
    assert.equal(newRun.status, 'queued')
  } finally {
    store.close()
  }
  inspect(file, (db) => {
    assert.equal(db.prepare('SELECT max(version) AS version FROM schema_migrations').get().version, 6)
    assert.equal(db.prepare("SELECT count(*) AS count FROM pragma_table_info('runs') WHERE name='config_version'").get().count, 1)
  })
})

// ---- 2. run 生命周期 ----

test('run 生命周期与队列顺序', (t) => {
  const store = Store.open(':memory:')
  t.after(() => store.close())
  const t0 = new Date('2026-08-30T00:00:00Z')
  const scheduled = store.createRun('scheduled', { module: 'dns', target: 'lab-dns' }, t0, 'cfg-a')
  const manual = store.createRun('manual', { module: null, target: null }, t0, '')
  assert.deepEqual(store.queuedRuns().map((run) => run.id), [manual, scheduled])

  const queued = store.getRun(manual)
  assert.deepEqual(queued, {
    id: manual,
    source: 'manual',
    module: null,
    target: null,
    status: 'queued',
    queuedAt: stamp(t0),
    startedAt: null,
    finishedAt: null,
    error: null,
    valid: false,
    configVersion: 'legacy-unknown'
  })

  const t1 = new Date('2026-08-30T00:01:00Z')
  store.startRun(manual, t1)
  assert.equal(store.runningRun().id, manual)
  assert.equal(store.getRun(manual).status, 'running')
  assert.equal(store.getRun(manual).startedAt, stamp(t1))
  assert.throws(() => store.startRun(manual, t1), /run \d+ 不是 queued 状态/)

  const t2 = new Date('2026-08-30T00:02:00Z')
  store.finishRun(manual, 'finished', null, true, t2)
  const finished = store.getRun(manual)
  assert.equal(finished.status, 'finished')
  assert.equal(finished.finishedAt, stamp(t2))
  assert.equal(finished.valid, true)
  assert.equal(store.runningRun(), null)

  store.finishRun(scheduled, 'failed', 'boom', false, t2)
  const failed = store.getRun(scheduled)
  assert.equal(failed.status, 'failed')
  assert.equal(failed.error, 'boom')
  assert.equal(failed.valid, false)

  assert.equal(store.getRun(9999), null)
})

test('RecoverInterrupted 标记中断运行', (t) => {
  const store = Store.open(':memory:')
  t.after(() => store.close())
  const t0 = new Date('2026-08-30T00:00:00Z')
  const queued = store.createRun('scheduled', { module: null, target: null }, t0, '')
  const running = store.createRun('manual', { module: null, target: null }, t0, '')
  store.startRun(running, t0)
  const finished = store.createRun('scheduled', { module: null, target: null }, t0, '')
  store.startRun(finished, t0)
  store.finishRun(finished, 'finished', null, true, t0)

  const now = new Date('2026-08-30T01:00:00Z')
  store.recoverInterrupted(now)
  for (const id of [queued, running]) {
    const run = store.getRun(id)
    assert.equal(run.status, 'failed')
    assert.equal(run.error, 'collector_restarted')
    assert.equal(run.finishedAt, stamp(now))
  }
  const untouched = store.getRun(finished)
  assert.equal(untouched.status, 'finished')
  assert.equal(untouched.error, null)
  assert.deepEqual(store.queuedRuns(), [])
  assert.equal(store.runningRun(), null)
})

// ---- 3. persistModule 与异常 occurrence ----

test('persistModule 落库 ok/warn/fail 与异常开闭', (t) => {
  const store = Store.open(':memory:')
  t.after(() => store.close())
  const now = new Date('2026-08-28T12:00:00Z')
  const warn = moduleFixture({
    checks: [{ checkId: 'dns.ready', label: 'DNS', message: 'slow', status: 'warn' }],
    targetStatus: 'warn',
    moduleStatus: 'warn',
    exitCode: 1,
    observedAt: stamp(now)
  })
  const runId = persistRun(store, warn, { at: now, exitCode: 1, rawOutput: 'warn-raw' })
  assert.equal(store.getRun(runId).valid, true)
  const latest = store.latestTarget('dns', 'lab-dns')
  assert.equal(latest.result.status, 'warn')
  assert.equal(latest.result.observedAt, stamp(now))
  assert.equal(latest.rawOutput, 'warn-raw')
  assert.deepEqual(store.checks(runId, 'dns', 'lab-dns'), [
    { runId, module: 'dns', target: 'lab-dns', checkId: 'dns.ready', status: 'warn', label: 'DNS', message: 'slow' }
  ])

  const open = store.openAnomalies()
  assert.equal(open.length, 1)
  assert.equal(open[0].checkId, 'dns.ready')
  assert.equal(open[0].lastStatus, 'warn')
  assert.equal(open[0].openedAt, stamp(now))
  assert.equal(open[0].closedAt, null)

  // 再次 warn：同一 occurrence 更新，不重复开启。
  const later = new Date('2026-08-28T13:00:00Z')
  persistRun(
    store,
    moduleFixture({
      checks: [{ checkId: 'dns.ready', label: 'DNS', message: 'slower', status: 'warn' }],
      targetStatus: 'warn',
      moduleStatus: 'warn',
      exitCode: 1,
      observedAt: stamp(later)
    }),
    { at: later, exitCode: 1 }
  )
  assert.equal(store.openAnomalies().length, 1)
  assert.equal(store.openAnomalies()[0].lastRunId, runId + 1)

  // 恢复：ok 关闭 occurrence，状态真值变为 ok。
  const recoveredAt = new Date('2026-08-28T14:00:00Z')
  persistRun(
    store,
    moduleFixture({
      checks: [{ checkId: 'dns.ready', label: 'DNS', message: 'up', status: 'ok' }],
      observedAt: stamp(recoveredAt)
    }),
    { at: recoveredAt }
  )
  assert.equal(store.openAnomalies().length, 0)
  const closed = store.getAnomaly(open[0].id)
  assert.equal(closed.closedAt, stamp(recoveredAt))
  assert.equal(closed.lastStatus, 'ok')

  // fail 且 module_end 带 error：valid=false，异常重新打开。
  const failedAt = new Date('2026-08-28T15:00:00Z')
  const failedRun = persistRun(
    store,
    moduleFixture({
      checks: [{ checkId: 'dns.ready', label: 'DNS', message: 'down', status: 'fail' }],
      targetStatus: 'fail',
      moduleStatus: 'fail',
      moduleError: 'dns_failed',
      exitCode: 2,
      observedAt: stamp(failedAt)
    }),
    { at: failedAt, exitCode: 2 }
  )
  assert.equal(store.getRun(failedRun).valid, false)
  const reopened = store.openAnomalies()
  assert.equal(reopened.length, 1)
  assert.equal(reopened[0].lastStatus, 'fail')
})

test('target.error 异常在失败时保持单条并在恢复后关闭', (t) => {
  const store = Store.open(':memory:')
  t.after(() => store.close())
  const now = new Date('2026-08-28T12:00:00Z')
  const failed = moduleFixture({
    module: 'hass',
    target: 'edge-hass',
    targetStatus: 'fail',
    targetError: 'ssh_unreachable',
    moduleStatus: 'fail',
    moduleError: 'ssh_unreachable',
    exitCode: 2,
    observedAt: stamp(now)
  })
  persistRun(store, failed, { at: now, exitCode: 2 })
  let anomalies = store.openAnomalies()
  assert.equal(anomalies.length, 1)
  assert.equal(anomalies[0].checkId, 'target.error')
  assert.equal(anomalies[0].target, 'edge-hass')
  assert.equal(anomalies[0].lastStatus, 'fail')

  const again = new Date('2026-08-28T13:00:00Z')
  persistRun(store, { ...failed, events: failed.events.map((item) => (item.type === 'target_end' ? { ...item, observedAt: stamp(again) } : item)) }, { at: again, exitCode: 2 })
  anomalies = store.openAnomalies()
  assert.equal(anomalies.length, 1)

  const recoveredAt = new Date('2026-08-28T14:00:00Z')
  persistRun(
    store,
    moduleFixture({
      module: 'hass',
      target: 'edge-hass',
      checks: [{ checkId: 'hass.core', label: 'Core', message: 'up', status: 'ok' }],
      observedAt: stamp(recoveredAt)
    }),
    { at: recoveredAt }
  )
  assert.equal(store.openAnomalies().length, 0)
})

test('采集错误不关闭已有 check 异常并登记 target.error', (t) => {
  const store = Store.open(':memory:')
  t.after(() => store.close())
  const now = new Date('2026-08-28T12:00:00Z')
  persistRun(
    store,
    moduleFixture({
      checks: [{ checkId: 'dns.ready', label: 'DNS', message: 'slow', status: 'warn' }],
      targetStatus: 'warn',
      moduleStatus: 'warn',
      exitCode: 1,
      observedAt: stamp(now)
    }),
    { at: now, exitCode: 1 }
  )
  persistRun(
    store,
    moduleFixture({
      targetStatus: 'fail',
      targetError: 'ssh_unreachable',
      moduleStatus: 'fail',
      moduleError: 'ssh_unreachable',
      exitCode: 2,
      observedAt: stamp(new Date(now.getTime() + 3600 * 1000))
    }),
    { at: new Date(now.getTime() + 3600 * 1000), exitCode: 2 }
  )
  const anomalies = store.openAnomalies()
  assert.equal(anomalies.length, 2)
  // fail 排在前；warn 的 check 异常必须保持打开。
  assert.equal(anomalies[0].checkId, 'target.error')
  assert.equal(anomalies[0].lastStatus, 'fail')
  assert.equal(anomalies[1].checkId, 'dns.ready')
  assert.equal(anomalies[1].lastStatus, 'warn')
})

test('persistModuleFailure 为每个 target 登记 target.error', (t) => {
  const store = Store.open(':memory:')
  t.after(() => store.close())
  const now = new Date('2026-08-28T12:00:00Z')
  const runId = store.createRun('scheduled', { module: null, target: null }, now, '')
  store.startRun(runId, now)
  store.persistModuleFailure(runId, 'hass', ['edge-hass'], 2, 'ssh_unreachable', 'raw', now)
  const anomalies = store.openAnomalies()
  assert.equal(anomalies.length, 1)
  assert.equal(anomalies[0].checkId, 'target.error')
  assert.equal(anomalies[0].target, 'edge-hass')
  const latest = store.latestTarget('hass', 'edge-hass')
  assert.equal(latest.result.status, 'fail')
  assert.equal(latest.result.error, 'ssh_unreachable')
  assert.equal(latest.rawOutput, 'raw')
})

test('persistModule 校验缺失 observedAt 并回滚事务', (t) => {
  const store = Store.open(':memory:')
  t.after(() => store.close())
  const now = new Date('2026-08-28T12:00:00Z')
  const runId = store.createRun('scheduled', { module: null, target: null }, now, '')
  store.startRun(runId, now)
  const fixture = parsed([
    event('module_start'),
    event('target_start'),
    event('target_end', { status: 'ok', observedAt: '' }),
    event('module_end', { status: 'ok', exitCode: 0 })
  ])
  assert.throws(() => store.persistModule(runId, 'dns', fixture, 'raw', 0, now), /缺少 observedAt/)
  // module_results 写入必须被回滚，不能留下 valid 记录。
  assert.equal(store.hasRecentValidResult(new Date(0)), false)
  assert.equal(store.latestTarget('dns', 'lab-dns'), null)
})

test('persistModule 校验未完成 target 的图观测并回滚', (t) => {
  const store = Store.open(':memory:')
  t.after(() => store.close())
  const now = new Date('2026-08-28T12:00:00Z')
  const runId = store.createRun('scheduled', { module: null, target: null }, now, '')
  store.startRun(runId, now)
  const fixture = parsed([
    event('module_start', { module: 'docker' }),
    event('target_start', { module: 'docker', collectorTarget: 'lab-docker' }),
    event('service_status', { module: 'docker', collectorTarget: 'lab-docker', resourceId: 'web', status: 'ok' }),
    event('module_end', { module: 'docker', status: 'ok', exitCode: 0 })
  ])
  assert.throws(() => store.persistModule(runId, 'docker', fixture, 'raw', 0, now), /graph observation has no completed target/)
  assert.equal(store.hasRecentValidResult(new Date(0)), false)
  assert.deepEqual(store.latestGraphObservations(now), [])
})

test('外键约束开启：不存在的 run 写入被拒绝', (t) => {
  const store = Store.open(':memory:')
  t.after(() => store.close())
  const now = new Date('2026-08-28T12:00:00Z')
  const fixture = moduleFixture({ observedAt: stamp(now) })
  assert.throws(() => store.persistModule(424242, 'dns', fixture, 'raw', 0, now), /FOREIGN KEY constraint failed/)
})

// ---- 4. 图观测 ----

test('图观测持久化与 2 小时新鲜度窗口', (t) => {
  const store = Store.open(':memory:')
  t.after(() => store.close())
  const observed = new Date('2026-08-29T00:00:00Z')
  const fixture = moduleFixture({
    module: 'docker',
    target: 'lab-docker',
    graph: [
      {
        type: 'service_status',
        resourceId: 'web',
        resourceType: 'container',
        status: 'ok',
        evidence: { container: 'web' },
        endpoint: { protocol: 'https', host: 'web.local', port: 443 }
      }
    ],
    observedAt: stamp(observed)
  })
  const runId = persistRun(store, fixture, { at: new Date(observed.getTime() + 3 * 3600 * 1000) })

  const fresh = store.latestGraphObservations(new Date(observed.getTime() + 30 * 60 * 1000))
  assert.equal(fresh.length, 1)
  assert.equal(fresh[0].observationType, 'service_status')
  assert.equal(fresh[0].resourceId, 'web')
  assert.equal(fresh[0].resourceType, 'container')
  assert.equal(fresh[0].status, 'ok')
  assert.equal(fresh[0].condition, 'ok')
  assert.equal(fresh[0].module, 'docker')
  assert.equal(fresh[0].target, 'lab-docker')
  assert.equal(fresh[0].runId, runId)
  assert.equal(fresh[0].observedAt, stamp(observed))
  assert.deepEqual(fresh[0].evidence, { container: 'web' })
  assert.deepEqual(fresh[0].endpoint, { protocol: 'https', host: 'web.local', port: 443 })

  assert.equal(store.latestGraphObservations(new Date(observed.getTime() + 3 * 3600 * 1000))[0].condition, 'stale')
  // 窗口边界：正好 2 小时仍然新鲜，超出 1ms 变 stale。
  assert.equal(store.latestGraphObservations(new Date(observed.getTime() + 2 * 3600 * 1000))[0].condition, 'ok')
  assert.equal(store.latestGraphObservations(new Date(observed.getTime() + 2 * 3600 * 1000 + 1))[0].condition, 'stale')
})

test('relation 观测按声明端点身份与行 id 决胜', (t) => {
  const store = Store.open(':memory:')
  t.after(() => store.close())
  const observed = new Date('2026-08-29T00:00:00Z')
  const fixture = moduleFixture({
    module: 'docker',
    target: 'lab-docker',
    graph: [
      { type: 'relation_observed', resourceId: 'rel-a', relationFrom: 'lab-docker', relationTo: 'web', status: 'ok' },
      { type: 'relation_observed', resourceId: 'rel-b', relationFrom: 'lab-docker', relationTo: 'db', status: 'fail' },
      // 同一关系同一时间戳：后插入的行胜出。
      { type: 'relation_observed', resourceId: 'rel-a', relationFrom: 'lab-docker', relationTo: 'web', status: 'warn' }
    ],
    observedAt: stamp(observed)
  })
  persistRun(store, fixture, { at: observed })
  const items = store.latestGraphObservations(observed)
  assert.equal(items.length, 2)
  const byTo = new Map(items.map((item) => [item.relationTo, item.status]))
  assert.equal(byTo.get('web'), 'warn')
  assert.equal(byTo.get('db'), 'fail')
})

test('大量历史下只取每个关系身份的最新一条观测', (t) => {
  const dir = tempDir(t)
  const file = path.join(dir, 'collector.db')
  const store = Store.open(file)
  t.after(() => store.close())
  // 与 Go TestLatestGraphObservationsWithLargeHistory 一致：直接灌 5 万行历史。
  const writer = new DatabaseSync(file)
  try {
    writer.exec(`WITH RECURSIVE history(n) AS (
  SELECT 1 UNION ALL SELECT n+1 FROM history WHERE n<50000
) INSERT INTO graph_observations(observation_type,resource_id,relation_from,relation_to,status,module,target,run_id,observed_at)
SELECT 'relation_observed','observation-'||n,'cluster','node-'||(n%100),'ok','k8s','cluster',n,'2026-11-16T00:00:00Z' FROM history`)
  } finally {
    writer.close()
  }
  const items = store.latestGraphObservations(new Date('2026-11-16T00:00:00Z'))
  assert.equal(items.length, 100)
  for (const item of items) {
    assert.ok(item.runId > 49900, `选中了更旧的观测：${JSON.stringify(item)}`)
  }
})

// ---- 5. 异常确认 ----

test('ack/unack 与到期字段', (t) => {
  const store = Store.open(':memory:')
  t.after(() => store.close())
  const now = new Date('2026-08-28T12:00:00Z')
  persistRun(
    store,
    moduleFixture({
      checks: [{ checkId: 'dns.ready', label: 'DNS', message: 'slow', status: 'warn' }],
      targetStatus: 'warn',
      moduleStatus: 'warn',
      exitCode: 1,
      observedAt: stamp(now)
    }),
    { at: now, exitCode: 1 }
  )
  const anomaly = store.openAnomalies()[0]
  const expires = new Date(now.getTime() + 7 * 24 * 3600 * 1000)
  assert.equal(store.ackAnomaly(anomaly.id, expires, '暂不处理', now), true)
  const acked = store.getAnomaly(anomaly.id)
  assert.equal(acked.acknowledgedAt, stamp(now))
  assert.equal(acked.ackExpiresAt, stamp(expires))
  assert.equal(acked.ackNote, '暂不处理')
  // 确认不改变状态真值。
  assert.equal(acked.lastStatus, 'warn')

  assert.equal(store.unackAnomaly(anomaly.id), true)
  const cleared = store.getAnomaly(anomaly.id)
  assert.equal(cleared.acknowledgedAt, null)
  assert.equal(cleared.ackExpiresAt, null)
  assert.equal(cleared.ackNote, null)

  // 永久确认（expiresAt=null）。
  assert.equal(store.ackAnomaly(anomaly.id, null, null, now), true)
  const forever = store.getAnomaly(anomaly.id)
  assert.equal(forever.acknowledgedAt, stamp(now))
  assert.equal(forever.ackExpiresAt, null)
  assert.equal(forever.ackNote, null)

  // 已过期的到期时间照常落库；是否算“仍确认”由投影层判定。
  const past = new Date(now.getTime() - 3600 * 1000)
  assert.equal(store.ackAnomaly(anomaly.id, past, '已过期', now), true)
  const expired = store.getAnomaly(anomaly.id)
  assert.equal(expired.ackExpiresAt, stamp(past))
  assert.equal(expired.ackNote, '已过期')

  // 恢复关闭后不再可写 ack。
  const recoveredAt = new Date(now.getTime() + 3600 * 1000)
  persistRun(
    store,
    moduleFixture({
      checks: [{ checkId: 'dns.ready', label: 'DNS', message: 'up', status: 'ok' }],
      observedAt: stamp(recoveredAt)
    }),
    { at: recoveredAt }
  )
  assert.equal(store.ackAnomaly(anomaly.id, null, null, now), false)
  assert.equal(store.unackAnomaly(anomaly.id), false)
  const closed = store.getAnomaly(anomaly.id)
  assert.equal(closed.closedAt, stamp(recoveredAt))
  assert.equal(store.ackAnomaly(anomaly.id + 100, null, null, now), false)
  assert.equal(store.getAnomaly(anomaly.id + 100), null)
})

// ---- 6. 保留策略 ----

test('保留策略：30 天原始输出与 365 天明细', (t) => {
  const store = Store.open(':memory:')
  t.after(() => store.close())
  const now = new Date('2026-09-07T00:00:00Z')
  const day = 24 * 3600 * 1000
  const oldAt = new Date(now.getTime() - 400 * day)
  const midAt = new Date(now.getTime() - 100 * day)
  const recentAt = new Date(now.getTime() - 10 * day)

  const oldRun = persistRun(
    store,
    moduleFixture({
      target: 'old-target',
      checks: [{ checkId: 'old.check', label: 'Old', message: 'x', status: 'fail' }],
      targetStatus: 'fail',
      moduleStatus: 'fail',
      exitCode: 2,
      observedAt: stamp(oldAt)
    }),
    { at: oldAt, exitCode: 2, rawOutput: 'old-raw' }
  )
  const midRun = persistRun(
    store,
    moduleFixture({ target: 'mid-target', observedAt: stamp(midAt) }),
    { at: midAt, rawOutput: 'mid-raw' }
  )
  const recentRun = persistRun(
    store,
    moduleFixture({ target: 'recent-target', observedAt: stamp(recentAt) }),
    { at: recentAt, rawOutput: 'recent-raw' }
  )

  store.applyRetention(now)

  // 365 天：旧 run 及其明细被删除（依赖 foreign_keys=ON 的级联）。
  assert.equal(store.getRun(oldRun), null)
  assert.equal(store.latestTarget('dns', 'old-target'), null)
  assert.notEqual(store.getRun(midRun), null)
  assert.notEqual(store.getRun(recentRun), null)
  // 30 天：超过 30 天的原始输出清空，较新的保留。
  assert.equal(store.latestTarget('dns', 'mid-target').rawOutput, null)
  assert.equal(store.latestTarget('dns', 'recent-target').rawOutput, 'recent-raw')
  assert.equal(store.hasRecentValidResult(new Date(now.getTime() - 20 * day)), true)
  assert.equal(store.hasRecentValidResult(new Date(now.getTime() - 5 * day)), false)
})

test('保留策略保留最新图/保护证据与未关闭异常', (t) => {
  const store = Store.open(':memory:')
  t.after(() => store.close())
  const now = new Date('2026-09-07T00:00:00Z')
  const old = new Date(now.getTime() - 400 * 24 * 3600 * 1000)
  const hour = 3600 * 1000

  // 图观测：同一身份两条，保留最新一条。
  for (const at of [old, new Date(old.getTime() + hour)]) {
    persistRun(
      store,
      moduleFixture({
        target: 'node',
        graph: [{ type: 'service_status', resourceId: 'service', status: 'fail' }],
        targetStatus: 'fail',
        moduleStatus: 'fail',
        exitCode: 2,
        observedAt: stamp(at)
      }),
      { at, exitCode: 2 }
    )
  }

  // Protection：同一 job 两条执行，保留最新一条，raw_evidence 30 天后清空。
  for (const [index, executionId] of ['old', 'latest'].entries()) {
    const at = new Date(old.getTime() + index * hour)
    store.persistProtectionObservation({
      jobId: 'job',
      configObserved: true,
      schedule: null,
      target: null,
      retention: null,
      observedAt: stamp(at),
      error: null,
      execution: {
        executionId,
        jobId: 'job',
        scheduledAt: null,
        startedAt: null,
        finishedAt: null,
        nextAt: null,
        status: 'fail',
        condition: 'failed',
        durationSeconds: null,
        items: [
          {
            objectId: 'object',
            objectType: 'vm',
            name: 'vm',
            status: 'fail',
            startedAt: null,
            finishedAt: null,
            durationSeconds: null,
            error: null,
            runId: null,
            observedAt: stamp(at),
            evidence: []
          }
        ],
        error: null,
        runId: null,
        observedAt: stamp(at),
        evidence: [],
        rawEvidence: 'raw'
      }
    })
  }

  // 异常：A 打开于 400 天前（保留），B 关闭于 400 天前（删除），C 关闭于 1 小时前（保留）。
  persistRun(
    store,
    moduleFixture({
      target: 'a-target',
      checks: [{ checkId: 'a.check', label: 'A', message: 'x', status: 'fail' }],
      targetStatus: 'fail',
      moduleStatus: 'fail',
      exitCode: 2,
      observedAt: stamp(old)
    }),
    { at: old, exitCode: 2 }
  )
  persistRun(
    store,
    moduleFixture({
      target: 'b-target',
      checks: [{ checkId: 'b.check', label: 'B', message: 'x', status: 'fail' }],
      targetStatus: 'fail',
      moduleStatus: 'fail',
      exitCode: 2,
      observedAt: stamp(old)
    }),
    { at: old, exitCode: 2 }
  )
  const bAnomaly = store.openAnomalies().find((item) => item.checkId === 'b.check')
  assert.equal(bAnomaly.closedAt, null)
  persistRun(
    store,
    moduleFixture({
      target: 'b-target',
      checks: [{ checkId: 'b.check', label: 'B', message: 'up', status: 'ok' }],
      observedAt: stamp(new Date(old.getTime() + hour))
    }),
    { at: new Date(old.getTime() + hour) }
  )
  assert.equal(store.getAnomaly(bAnomaly.id).closedAt, stamp(new Date(old.getTime() + hour)))

  const recentOpen = new Date(now.getTime() - 2 * hour)
  const recentClose = new Date(now.getTime() - hour)
  persistRun(
    store,
    moduleFixture({
      target: 'c-target',
      checks: [{ checkId: 'c.check', label: 'C', message: 'x', status: 'warn' }],
      targetStatus: 'warn',
      moduleStatus: 'warn',
      exitCode: 1,
      observedAt: stamp(recentOpen)
    }),
    { at: recentOpen, exitCode: 1 }
  )
  const cAnomaly = store.openAnomalies().find((item) => item.checkId === 'c.check')
  persistRun(
    store,
    moduleFixture({
      target: 'c-target',
      checks: [{ checkId: 'c.check', label: 'C', message: 'up', status: 'ok' }],
      observedAt: stamp(recentClose)
    }),
    { at: recentClose }
  )
  const cClosed = store.getAnomaly(cAnomaly.id)
  assert.equal(cClosed.closedAt, stamp(recentClose))

  // 配置审计事件：400 天前删除，最新保留。
  store.recordConfigAudit({
    event: 'validated',
    occurredAt: stamp(old),
    oldVersion: null,
    newVersion: null,
    digest: null,
    schemaVersion: null,
    sourceRevision: null,
    result: 'ok',
    errorCode: null,
    errorMessage: null
  })
  store.recordConfigAudit({
    event: 'validated',
    occurredAt: stamp(now),
    oldVersion: null,
    newVersion: null,
    digest: null,
    schemaVersion: null,
    sourceRevision: null,
    result: 'ok',
    errorCode: null,
    errorMessage: null
  })

  store.applyRetention(now)

  const observations = store.latestGraphObservations(now)
  assert.equal(observations.length, 1)
  assert.equal(observations[0].observedAt, stamp(new Date(old.getTime() + hour)))
  assert.equal(observations[0].condition, 'stale')

  assert.equal(store.protectionExecutionCount('job', new Date(0)), 1)
  const latest = store.latestProtectionExecution('job')
  assert.equal(latest.executionId, 'latest')
  assert.equal(latest.status, 'fail')
  assert.equal(latest.rawEvidence, null)
  assert.equal(latest.items.length, 1)

  const openAnomalies = store.openAnomalies()
  assert.equal(openAnomalies.length, 1)
  assert.equal(openAnomalies[0].checkId, 'a.check')
  // B 已删除，C 仍可读。
  assert.equal(store.getAnomaly(bAnomaly.id), null)
  assert.equal(store.getAnomaly(cClosed.id).closedAt, stamp(recentClose))

  const audits = store.configAuditEvents()
  assert.equal(audits.length, 1)
  assert.equal(audits[0].occurredAt, stamp(now))
})

// ---- 7. 历史窗口与分桶 ----

function seedHistory(store) {
  const day1 = new Date('2026-09-01T10:00:00Z')
  const run1 = persistRun(
    store,
    moduleFixture({
      checks: [{ checkId: 'dns.ready', label: 'DNS', message: 'up', status: 'ok' }],
      observedAt: stamp(new Date(day1.getTime() + 30 * 60 * 1000))
    }),
    { at: new Date(day1.getTime() + 30 * 60 * 1000), configVersion: 'cfg-1' }
  )
  const run2 = persistRun(
    store,
    moduleFixture({
      checks: [{ checkId: 'dns.ready', label: 'DNS', message: 'slow', status: 'warn' }],
      targetStatus: 'warn',
      moduleStatus: 'warn',
      exitCode: 1,
      observedAt: stamp(new Date(day1.getTime() + 59 * 60 * 1000))
    }),
    { at: new Date(day1.getTime() + 59 * 60 * 1000), exitCode: 1, configVersion: 'cfg-2' }
  )
  const run3 = persistRun(
    store,
    moduleFixture({
      targetStatus: 'fail',
      targetError: 'ssh_unreachable',
      moduleStatus: 'fail',
      exitCode: 2,
      observedAt: stamp(new Date(day1.getTime() + 60 * 60 * 1000))
    }),
    { at: new Date(day1.getTime() + 60 * 60 * 1000), exitCode: 2, configVersion: 'cfg-3' }
  )
  const run4 = persistRun(
    store,
    moduleFixture({
      module: 'hass',
      target: 'lab-hass',
      checks: [{ checkId: 'hass.core', label: 'Core', message: 'up', status: 'ok' }],
      observedAt: stamp(new Date('2026-09-02T00:00:00Z'))
    }),
    { at: new Date('2026-09-02T00:00:00Z'), configVersion: 'cfg-4' }
  )
  return { run1, run2, run3, run4 }
}

test('historyWindow 窗口、limit 与 check 关联', (t) => {
  const store = Store.open(':memory:')
  t.after(() => store.close())
  const runs = seedHistory(store)
  const since = new Date('2026-09-01T00:00:00Z')
  const end = new Date('2026-09-03T00:00:00Z')

  const all = store.historyWindow(null, null, since, end, 10)
  assert.equal(all.length, 4)
  assert.deepEqual(all.map((item) => item.runId), [runs.run4, runs.run3, runs.run2, runs.run1])
  assert.deepEqual(all.map((item) => item.configVersion), ['cfg-4', 'cfg-3', 'cfg-2', 'cfg-1'])
  assert.deepEqual(all[0].checks, [
    { runId: runs.run4, module: 'hass', target: 'lab-hass', checkId: 'hass.core', status: 'ok', label: 'Core', message: 'up' }
  ])
  // 采集错误的 target 没有 check。
  assert.deepEqual(all[1].checks, [])
  assert.equal(all[1].error, 'ssh_unreachable')
  assert.equal(all[2].status, 'warn')

  const limited = store.historyWindow(null, null, since, end, 2)
  assert.deepEqual(limited.map((item) => item.runId), [runs.run4, runs.run3])

  const dnsOnly = store.historyWindow('dns', null, since, end, 10)
  assert.deepEqual(dnsOnly.map((item) => item.runId), [runs.run3, runs.run2, runs.run1])

  const targetOnly = store.historyWindow(null, 'lab-hass', since, end, 10)
  assert.deepEqual(targetOnly.map((item) => item.runId), [runs.run4])

  const outside = store.historyWindow(null, null, new Date('2026-09-05T00:00:00Z'), end, 10)
  assert.deepEqual(outside, [])
})

test('historyBuckets 分桶计数与代表证据', (t) => {
  const store = Store.open(':memory:')
  t.after(() => store.close())
  seedHistory(store)
  const since = new Date('2026-09-01T00:00:00Z')
  const end = new Date('2026-09-03T00:00:00Z')

  const hourly = store.historyBuckets(null, null, since, end, 3600)
  assert.equal(hourly.length, 3)
  assert.deepEqual(hourly.map((bucket) => bucket.start), [
    '2026-09-01T10:00:00Z',
    '2026-09-01T11:00:00Z',
    '2026-09-02T00:00:00Z'
  ])
  assert.deepEqual(hourly[0].statusCounts, { ok: 1, warn: 1, fail: 0 })
  assert.equal(hourly[0].count, 2)
  // 代表证据取桶内最差状态（warn）的那条。
  assert.equal(hourly[0].sample.status, 'warn')
  assert.equal(hourly[0].checkId, 'dns.ready')
  assert.equal(hourly[0].checkStatus, 'warn')
  // 只有 target 级错误时，checkId 归为 target.error。
  assert.deepEqual(hourly[1].statusCounts, { ok: 0, warn: 0, fail: 1 })
  assert.equal(hourly[1].checkId, 'target.error')
  assert.equal(hourly[1].checkStatus, 'fail')
  assert.equal(hourly[2].checkId, 'hass.core')
  assert.equal(hourly[2].checkStatus, 'ok')

  const daily = store.historyBuckets(null, null, since, end, 86400)
  assert.deepEqual(daily.map((bucket) => bucket.start), ['2026-09-01T00:00:00Z', '2026-09-02T00:00:00Z'])
  assert.deepEqual(daily[0].statusCounts, { ok: 1, warn: 1, fail: 1 })
  assert.equal(daily[0].sample.status, 'fail')
  assert.equal(daily[0].sample.configVersion, 'cfg-3')

  const hassOnly = store.historyBuckets('hass', null, since, end, 86400)
  assert.equal(hassOnly.length, 1)
  assert.equal(hassOnly[0].checkId, 'hass.core')
})

// ---- 8. 配置快照与审计 ----

test('config snapshot 发布、降级与审计', (t) => {
  const dir = tempDir(t)
  const file = path.join(dir, 'collector.db')
  const store = Store.open(file)
  const t0 = new Date('2026-08-30T00:00:00Z')
  const t1 = new Date('2026-08-30T01:00:00Z')
  const inventoryJson = '{"name":"巢巡","schemaVersion":2}'
  const record = {
    version: 'inventory-v2-sha256-aaa',
    digest: 'sha256:aaa',
    schemaVersion: 2,
    state: 'active',
    inventoryJson,
    loadedAt: stamp(t0),
    sourceKind: 'file',
    sourcePath: 'inventory.yaml',
    sourceRevision: 'rev-1',
    errorCode: null,
    errorMessage: null
  }
  try {
    assert.equal(store.activeConfigSnapshot(), null)
    store.publishConfigSnapshot(record, {
      event: 'published',
      occurredAt: stamp(t0),
      oldVersion: null,
      newVersion: record.version,
      digest: record.digest,
      schemaVersion: 2,
      sourceRevision: 'rev-1',
      result: 'ok',
      errorCode: null,
      errorMessage: null
    })
    assert.deepEqual(store.activeConfigSnapshot(), {
      version: record.version,
      digest: record.digest,
      schemaVersion: 2,
      state: 'active',
      inventoryJson,
      loadedAt: stamp(t0),
      publishedAt: stamp(t0),
      sourceKind: 'file',
      sourcePath: 'inventory.yaml',
      sourceRevision: 'rev-1',
      errorCode: null,
      errorMessage: null
    })
    let events = store.configAuditEvents()
    assert.equal(events.length, 1)
    assert.equal(events[0].sequence, 1)
    assert.equal(events[0].event, 'published')
    assert.equal(events[0].digest, record.digest)
    assert.equal(events[0].schemaVersion, 2)

    // 发布新版本：旧快照 retired，active_config_version 指向新版本。
    const next = { ...record, version: 'inventory-v2-sha256-bbb', digest: 'sha256:bbb', loadedAt: stamp(t1), publishedAt: stamp(t1) }
    store.publishConfigSnapshot(next, {
      event: 'reloaded',
      occurredAt: stamp(t1),
      oldVersion: record.version,
      newVersion: next.version,
      digest: next.digest,
      schemaVersion: 2,
      sourceRevision: 'rev-2',
      result: 'ok',
      errorCode: null,
      errorMessage: null
    })
    assert.equal(store.activeConfigSnapshot().version, next.version)
    assert.equal(store.activeConfigSnapshot().publishedAt, stamp(t1))
    assert.equal(store.configAuditEvents().length, 2)

    // 降级：state=degraded + error 字段，并写审计。
    store.markConfigDegraded(next.version, 'source_invalid', 'inventory 解析失败', {
      event: 'rejected',
      occurredAt: stamp(t1),
      oldVersion: next.version,
      newVersion: null,
      digest: null,
      schemaVersion: null,
      sourceRevision: null,
      result: 'rejected',
      errorCode: 'source_invalid',
      errorMessage: 'inventory 解析失败'
    })
    const degraded = store.activeConfigSnapshot()
    assert.equal(degraded.state, 'degraded')
    assert.equal(degraded.errorCode, 'source_invalid')
    assert.equal(degraded.errorMessage, 'inventory 解析失败')
    events = store.configAuditEvents()
    assert.equal(events.length, 3)
    assert.equal(events[2].event, 'rejected')
    assert.equal(events[2].digest, null)
    assert.equal(events[2].schemaVersion, null)

    // 不存在的版本不能降级，且不追加审计。
    assert.throws(
      () =>
        store.markConfigDegraded('missing-version', 'x', 'y', {
          event: 'rejected',
          occurredAt: stamp(t1),
          oldVersion: null,
          newVersion: null,
          sourceRevision: null,
          result: 'rejected',
          errorCode: null,
          errorMessage: null
        }),
      /活动配置快照不存在/
    )
    assert.equal(store.configAuditEvents().length, 3)

    // 独立审计事件（model.ts 兼容字段 sourceKind/sourcePath 无对应列，忽略）。
    store.recordConfigAudit({
      event: 'validated',
      occurredAt: stamp(t1),
      oldVersion: null,
      newVersion: null,
      sourceRevision: 'rev-3',
      sourceKind: 'file',
      sourcePath: 'inventory.yaml',
      result: 'ok',
      errorCode: null,
      errorMessage: null
    })
    events = store.configAuditEvents()
    assert.equal(events.length, 4)
    assert.equal(events[3].sequence, 4)
    assert.equal(events[3].digest, null)
    assert.equal(events[3].schemaVersion, null)
  } finally {
    store.close()
  }

  inspect(file, (db) => {
    const rows = db.prepare('SELECT version,state,error_code FROM config_snapshots ORDER BY version').all()
    assert.deepEqual(rows.map((row) => ({ ...row })), [
      { version: 'inventory-v2-sha256-aaa', state: 'retired', error_code: null },
      { version: 'inventory-v2-sha256-bbb', state: 'degraded', error_code: 'source_invalid' }
    ])
    assert.equal(db.prepare("SELECT value FROM collector_metadata WHERE key='active_config_version'").get().value, 'inventory-v2-sha256-bbb')
  })
})

// ---- 9. Protection ----

test('Protection 观测、执行历史与恢复验证', (t) => {
  const store = Store.open(':memory:')
  t.after(() => store.close())
  const now = new Date('2026-08-28T04:00:00Z')
  const started = new Date(now.getTime() - 3 * 60 * 1000)
  const finished = new Date(now.getTime() - 60 * 1000)
  const runId = 'UPID:test:100'
  const observation = {
    jobId: 'pve-main-pbs',
    configObserved: true,
    schedule: '02:00',
    target: 'pbs',
    retention: { keepLast: 2, daily: 1 },
    observedAt: stamp(now),
    error: null,
    execution: {
      executionId: 'pve-main-pbs-exec-1',
      jobId: 'pve-main-pbs',
      scheduledAt: stamp(new Date(now.getTime() - 2 * 3600 * 1000)),
      startedAt: stamp(started),
      finishedAt: stamp(finished),
      nextAt: stamp(new Date(now.getTime() + 22 * 3600 * 1000)),
      status: 'fail',
      condition: 'failed',
      durationSeconds: 120,
      items: [
        {
          objectId: '100',
          objectType: 'ct',
          name: 'CT 100',
          status: 'fail',
          startedAt: stamp(started),
          finishedAt: stamp(finished),
          durationSeconds: 120,
          error: 'PBS connection reset',
          runId,
          observedAt: stamp(now),
          evidence: [{ kind: 'pve-task', ref: runId, runId, observedAt: stamp(now) }]
        }
      ],
      error: null,
      runId,
      observedAt: stamp(now),
      evidence: [{ kind: 'pve-task', ref: runId, runId, observedAt: stamp(now) }],
      rawEvidence: '{"tasks":[]}'
    }
  }
  store.persistProtectionObservation(observation)

  const states = store.protectionJobStates()
  const state = states.get('pve-main-pbs')
  assert.equal(state.configObserved, true)
  assert.equal(state.schedule, '02:00')
  assert.equal(state.target, 'pbs')
  assert.deepEqual(state.retention, { keepLast: 2, daily: 1 })
  assert.equal(state.observedAt, stamp(now))

  const execution = store.latestProtectionExecution('pve-main-pbs')
  assert.equal(execution.executionId, 'pve-main-pbs-exec-1')
  assert.equal(execution.status, 'fail')
  assert.equal(execution.condition, 'failed')
  assert.equal(execution.durationSeconds, 120)
  assert.equal(execution.runId, runId)
  assert.equal(execution.rawEvidence, '{"tasks":[]}')
  assert.equal(execution.scheduledAt, stamp(new Date(now.getTime() - 2 * 3600 * 1000)))
  assert.equal(execution.evidence.length, 1)
  assert.equal(execution.evidence[0].ref, runId)
  assert.equal(execution.items.length, 1)
  assert.equal(execution.items[0].error, 'PBS connection reset')
  assert.equal(execution.items[0].runId, runId)

  const history = store.protectionExecutions('pve-main-pbs', new Date(now.getTime() - 3600 * 1000), 10)
  assert.equal(history.length, 1)
  assert.equal(history[0].executionId, observation.execution.executionId)
  assert.equal(store.protectionExecution('pve-main-pbs-exec-1').executionId, 'pve-main-pbs-exec-1')
  assert.equal(store.protectionExecution('missing'), null)
  assert.equal(store.protectionExecutionCount('pve-main-pbs', new Date(now.getTime() - 3600 * 1000)), 1)
  assert.equal(store.protectionExecutionCount('pve-main-pbs', new Date(now.getTime() + 3600 * 1000)), 0)

  // 同一执行再次写入时替换 items。
  store.persistProtectionObservation({
    ...observation,
    execution: {
      ...observation.execution,
      items: [
        { ...observation.execution.items[0], objectId: '101', name: 'CT 101' },
        { ...observation.execution.items[0], objectId: '102', name: 'CT 102' }
      ]
    }
  })
  const replaced = store.latestProtectionExecution('pve-main-pbs')
  assert.deepEqual(replaced.items.map((item) => item.objectId), ['101', '102'])

  // 恢复验证：按 job 过滤与不过滤。
  store.persistRecoveryVerification({
    verificationId: 'verify-1',
    jobId: 'pve-main-pbs',
    objectId: '100',
    status: 'unknown',
    condition: 'never_verified',
    verifiedAt: null,
    method: 'restore drill',
    evidence: [{ kind: 'manual-record', ref: 'ticket/verify-1', observedAt: stamp(now) }],
    error: null,
    observedAt: stamp(now)
  })
  const verifications = store.protectionRecoveryVerifications('pve-main-pbs', new Date(0), 10)
  assert.equal(verifications.length, 1)
  assert.equal(verifications[0].condition, 'never_verified')
  assert.equal(verifications[0].objectId, '100')
  assert.equal(verifications[0].verifiedAt, null)
  assert.equal(verifications[0].evidence.length, 1)
  assert.equal(store.protectionRecoveryVerifications(null, new Date(0), 10).length, 1)
  assert.equal(store.protectionRecoveryVerifications('other-job', new Date(0), 10).length, 0)
  assert.throws(() => store.persistRecoveryVerification({
    verificationId: 'verify-1',
    jobId: 'pve-main-pbs',
    objectId: null,
    status: 'ok',
    condition: 'on_time',
    verifiedAt: null,
    method: 'restore drill',
    evidence: [],
    error: null,
    observedAt: stamp(now)
  }), /UNIQUE constraint failed/)
})

test('Protection 观测拒绝不一致的身份并回滚', (t) => {
  const store = Store.open(':memory:')
  t.after(() => store.close())
  const now = new Date('2026-08-28T04:00:00Z')
  assert.throws(
    () =>
      store.persistProtectionObservation({
        jobId: '',
        configObserved: false,
        schedule: null,
        target: null,
        retention: null,
        execution: null,
        error: null,
        observedAt: stamp(now)
      }),
    /protection job id 不能为空/
  )

  const base = {
    jobId: 'job-a',
    configObserved: true,
    schedule: null,
    target: null,
    retention: null,
    observedAt: stamp(now),
    error: null,
    execution: {
      executionId: 'exec-1',
      jobId: 'job-b',
      scheduledAt: null,
      startedAt: null,
      finishedAt: null,
      nextAt: null,
      status: 'ok',
      condition: 'observed',
      durationSeconds: null,
      items: [],
      error: null,
      runId: null,
      observedAt: stamp(now),
      evidence: []
    }
  }
  assert.throws(() => store.persistProtectionObservation(base), /protection execution identity does not match observation/)
  assert.equal(store.protectionJobStates().has('job-a'), false)
  assert.equal(store.latestProtectionExecution('job-a'), null)

  // item 身份缺失同样回滚。
  const badItem = {
    ...base,
    jobId: 'job-a',
    execution: {
      ...base.execution,
      jobId: 'job-a',
      items: [
        {
          objectId: '',
          objectType: 'vm',
          name: 'vm',
          status: 'ok',
          startedAt: null,
          finishedAt: null,
          durationSeconds: null,
          error: null,
          runId: null,
          observedAt: stamp(now),
          evidence: []
        }
      ]
    }
  }
  assert.throws(() => store.persistProtectionObservation(badItem), /protection item identity is required/)
  assert.equal(store.protectionJobStates().has('job-a'), false)

  // 没有执行时只写 job state。
  store.persistProtectionObservation({
    jobId: 'job-a',
    configObserved: true,
    schedule: '03:00',
    target: null,
    retention: null,
    execution: null,
    error: 'source_unreachable',
    observedAt: stamp(now)
  })
  assert.equal(store.protectionJobStates().get('job-a').error, 'source_unreachable')
  assert.equal(store.protectionJobStates().get('job-a').retention, null)
  assert.equal(store.latestProtectionExecution('job-a'), null)
})

// ---- 10. 目标与异常回放 ----

test('latestTargetAt / checks / openAnomaliesAt', (t) => {
  const store = Store.open(':memory:')
  t.after(() => store.close())
  const now = new Date('2026-08-29T12:00:00Z')

  const okFixture = moduleFixture({
    checks: [
      { checkId: 'dns.ready', label: 'DNS', message: 'up', status: 'ok' },
      { checkId: 'dns.extra', label: 'Extra', message: 'ok', status: 'ok' }
    ],
    observedAt: stamp(new Date(now.getTime() - 2 * 3600 * 1000))
  })
  const okRun = persistRun(store, okFixture, { at: new Date(now.getTime() - 2 * 3600 * 1000), rawOutput: 'ok-raw' })

  const failFixture = moduleFixture({
    checks: [{ checkId: 'dns.ready', label: 'DNS', message: 'down', status: 'fail' }],
    targetStatus: 'fail',
    moduleStatus: 'fail',
    exitCode: 2,
    observedAt: stamp(new Date(now.getTime() - 3600 * 1000))
  })
  persistRun(store, failFixture, { at: new Date(now.getTime() - 3600 * 1000), exitCode: 2 })

  // checks 按 label 排序。
  assert.deepEqual(store.checks(okRun, 'dns', 'lab-dns').map((item) => item.checkId), ['dns.ready', 'dns.extra'])

  const early = store.latestTargetAt('dns', 'lab-dns', new Date(now.getTime() - 90 * 60 * 1000))
  assert.equal(early.status, 'ok')
  assert.equal(early.observedAt, stamp(new Date(now.getTime() - 2 * 3600 * 1000)))
  const late = store.latestTargetAt('dns', 'lab-dns', new Date(now.getTime() - 30 * 60 * 1000))
  assert.equal(late.status, 'fail')
  assert.equal(store.latestTargetAt('dns', 'lab-dns', new Date(now.getTime() - 3 * 3600 * 1000)), null)

  const latest = store.latestTarget('dns', 'lab-dns')
  assert.equal(latest.result.runId, okRun + 1)
  assert.equal(latest.result.status, 'fail')
  assert.equal(latest.rawOutput, 'raw')

  // openAnomaliesAt：失败与恢复之间可见，恢复后不可见，失败前不可见。
  const recoveredAt = new Date(now.getTime() - 30 * 60 * 1000)
  persistRun(
    store,
    moduleFixture({
      checks: [{ checkId: 'dns.ready', label: 'DNS', message: 'up', status: 'ok' }],
      observedAt: stamp(recoveredAt)
    }),
    { at: recoveredAt }
  )
  const mid = store.openAnomaliesAt(new Date(now.getTime() - 45 * 60 * 1000))
  assert.equal(mid.length, 1)
  assert.equal(mid[0].checkId, 'dns.ready')
  assert.deepEqual(store.openAnomaliesAt(new Date(now.getTime() - 15 * 60 * 1000)), [])
  assert.deepEqual(store.openAnomaliesAt(new Date(now.getTime() - 3 * 3600 * 1000)), [])
})

test('observed_at 保留纳秒精度（与 Go RFC3339Nano 一致）', (t) => {
  const dir = tempDir(t)
  const store = Store.open(path.join(dir, 'collector.db'))
  t.after(() => store.close())
  persistRun(store, moduleFixture({ observedAt: '2026-12-05T10:00:00.123456789Z' }), {
    at: new Date('2026-12-05T10:00:00.123Z')
  })
  const result = store.latestTargetAt('dns', 'lab-dns', new Date('2026-12-05T10:00:01Z'))
  assert.equal(result.observedAt, '2026-12-05T10:00:00.123456789Z')
})
