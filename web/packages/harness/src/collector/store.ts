/**
 * SQLite 存储层，对应 Go `internal/store`。
 *
 * 移植约定（见 docs/collector-in-plugin-implementation.md §2.3）：
 * - 使用 `node:sqlite` 的 `DatabaseSync`，不引入额外依赖；单连接天然满足 Go 侧
 *   `SetMaxOpenConns(1)` 的单写者约束。
 * - schema 与 v1→v6 迁移、pragma、事务边界、异常 occurrence 开闭、保留策略 SQL、
 *   history 窗口与分桶 SQL 全部照搬 Go 源，不简化。
 * - 时间参数用 `Date`，落库与返回用 UTC ISO 字符串（与 Go `time.RFC3339Nano`
 *   一致：整秒不带小数，其余去掉末尾 0）。
 * - 数据库列按字符串比较，与 Go 侧一致。
 *
 */
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type {
  Anomaly,
  CheckResult,
  ConfigAuditEvent,
  ConfigSnapshotRecord,
  Endpoint,
  GraphObservation,
  Event,
  HistoryBucket,
  HistoryResult,
  ParsedModule,
  ProtectionEvidence,
  ProtectionExecution,
  ProtectionItem,
  ProtectionJobState,
  ProtectionObservation,
  ProtectionRecoveryVerification,
  ProtectionRetention,
  Run,
  RunRequest,
  RunSource,
  RunStatus,
  Status,
  TargetResult
} from './model.js'

const SCHEMA_ID = 'nest-watch-go-v2'

/** 全新数据库的完整 schema（schema v6），逐字照搬 Go `internal/store/store.go`。 */
const SCHEMA = `
CREATE TABLE collector_metadata (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
);
CREATE TABLE runs (
  id INTEGER PRIMARY KEY,
  source TEXT NOT NULL CHECK(source IN ('manual','scheduled')),
  requested_module TEXT,
  requested_target TEXT,
  status TEXT NOT NULL CHECK(status IN ('queued','running','finished','failed')),
  queued_at TEXT NOT NULL,
  config_version TEXT NOT NULL DEFAULT 'legacy-unknown',
  started_at TEXT,
  finished_at TEXT,
  error TEXT,
  valid INTEGER NOT NULL DEFAULT 0 CHECK(valid IN (0,1))
);
CREATE TABLE module_results (
  run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  module TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('ok','warn','fail')),
  error TEXT,
  exit_code INTEGER NOT NULL CHECK(exit_code IN (0,1,2)),
  observed_at TEXT NOT NULL,
  raw_output TEXT,
  valid INTEGER NOT NULL CHECK(valid IN (0,1)),
  PRIMARY KEY (run_id,module)
);
CREATE TABLE target_results (
  run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  module TEXT NOT NULL,
  target TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('ok','warn','fail')),
  error TEXT,
  observed_at TEXT NOT NULL,
  PRIMARY KEY (run_id,module,target),
  FOREIGN KEY (run_id,module) REFERENCES module_results(run_id,module) ON DELETE CASCADE
);
CREATE TABLE check_results (
  run_id INTEGER NOT NULL,
  module TEXT NOT NULL,
  target TEXT NOT NULL,
  check_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('ok','warn','fail')),
  label TEXT NOT NULL,
  message TEXT NOT NULL,
  PRIMARY KEY (run_id,module,target,check_id),
  FOREIGN KEY (run_id,module,target) REFERENCES target_results(run_id,module,target) ON DELETE CASCADE
);
CREATE TABLE anomaly_occurrences (
  id INTEGER PRIMARY KEY,
  module TEXT NOT NULL,
  target TEXT NOT NULL,
  check_id TEXT NOT NULL,
  opened_at TEXT NOT NULL,
  closed_at TEXT,
  last_status TEXT NOT NULL CHECK(last_status IN ('ok','warn','fail')),
  last_run_id INTEGER NOT NULL,
  acknowledged_at TEXT,
  ack_expires_at TEXT,
  ack_note TEXT
);
CREATE UNIQUE INDEX anomaly_open_unique ON anomaly_occurrences(module,target,check_id) WHERE closed_at IS NULL;
CREATE INDEX runs_finished_idx ON runs(finished_at);
CREATE INDEX target_results_lookup_idx ON target_results(module,target,observed_at DESC);
CREATE INDEX check_results_lookup_idx ON check_results(module,target,run_id);
CREATE TABLE protection_job_states (
  job_id TEXT PRIMARY KEY,
  config_observed INTEGER NOT NULL CHECK(config_observed IN (0,1)),
  schedule TEXT,
  target TEXT,
  retention_json TEXT,
  observed_at TEXT NOT NULL,
  error TEXT
);
CREATE TABLE protection_executions (
  execution_id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  scheduled_at TEXT,
  started_at TEXT,
  finished_at TEXT,
  next_at TEXT,
  status TEXT NOT NULL CHECK(status IN ('ok','warn','fail','unknown')),
  condition TEXT NOT NULL CHECK(condition IN ('on_time','observed','late','partial','failed','missed','stale','unknown','never_verified')),
  duration_seconds INTEGER,
  error TEXT,
  run_id TEXT,
  observed_at TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  raw_evidence TEXT
);
CREATE TABLE protection_items (
  execution_id TEXT NOT NULL REFERENCES protection_executions(execution_id) ON DELETE CASCADE,
  object_id TEXT NOT NULL,
  object_type TEXT NOT NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('ok','warn','fail','unknown')),
  started_at TEXT,
  finished_at TEXT,
  duration_seconds INTEGER,
  error TEXT,
  run_id TEXT,
  observed_at TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  PRIMARY KEY (execution_id,object_id)
);
CREATE TABLE recovery_verifications (
  verification_id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  object_id TEXT,
  status TEXT NOT NULL CHECK(status IN ('ok','warn','fail','unknown')),
  condition TEXT NOT NULL CHECK(condition IN ('on_time','observed','late','partial','failed','missed','stale','unknown','never_verified')),
  verified_at TEXT,
  method TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  error TEXT,
  observed_at TEXT NOT NULL
);
CREATE INDEX protection_executions_job_idx ON protection_executions(job_id,observed_at DESC);
CREATE INDEX protection_executions_finished_idx ON protection_executions(finished_at);
CREATE INDEX protection_items_object_idx ON protection_items(object_id,observed_at DESC);
CREATE INDEX recovery_verifications_job_idx ON recovery_verifications(job_id,verified_at DESC);
CREATE TABLE graph_observations (
  id INTEGER PRIMARY KEY,
  observation_type TEXT NOT NULL CHECK(observation_type IN ('service_observed','endpoint_observed','relation_observed','service_status')),
  resource_id TEXT NOT NULL,
  resource_type TEXT,
  relation_from TEXT,
  relation_to TEXT,
  status TEXT,
  module TEXT NOT NULL,
  target TEXT NOT NULL,
  run_id INTEGER NOT NULL,
  observed_at TEXT NOT NULL,
  evidence_json TEXT,
  endpoint_json TEXT
);
CREATE INDEX graph_observations_latest_idx ON graph_observations(observation_type,resource_id,observed_at DESC);
CREATE TABLE config_snapshots (
  version TEXT PRIMARY KEY,
  digest TEXT NOT NULL,
  schema_version INTEGER NOT NULL,
  source_kind TEXT NOT NULL,
  source_path TEXT NOT NULL,
  source_revision TEXT,
  state TEXT NOT NULL CHECK(state IN ('active','degraded','retired')),
  loaded_at TEXT NOT NULL,
  published_at TEXT NOT NULL,
  error_code TEXT,
  error_message TEXT,
  canonical_inventory BLOB NOT NULL
);
CREATE TABLE config_audit_events (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  event TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  old_version TEXT,
  new_version TEXT,
  digest TEXT,
  schema_version INTEGER,
  source_revision TEXT,
  result TEXT NOT NULL,
  error_code TEXT,
  error_message TEXT
);
INSERT INTO collector_metadata(key,value) VALUES('schema_id','nest-watch-go-v2');
INSERT INTO schema_migrations(version,applied_at) VALUES(6,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
`

/** v1→v2：protection 三张表与索引。 */
const PROTECTION_SCHEMA = `
CREATE TABLE protection_job_states (
  job_id TEXT PRIMARY KEY,
  config_observed INTEGER NOT NULL CHECK(config_observed IN (0,1)),
  schedule TEXT,
  target TEXT,
  retention_json TEXT,
  observed_at TEXT NOT NULL,
  error TEXT
);
CREATE TABLE protection_executions (
  execution_id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  scheduled_at TEXT,
  started_at TEXT,
  finished_at TEXT,
  next_at TEXT,
  status TEXT NOT NULL CHECK(status IN ('ok','warn','fail','unknown')),
  condition TEXT NOT NULL CHECK(condition IN ('on_time','observed','late','partial','failed','missed','stale','unknown','never_verified')),
  duration_seconds INTEGER,
  error TEXT,
  run_id TEXT,
  observed_at TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  raw_evidence TEXT
);
CREATE TABLE protection_items (
  execution_id TEXT NOT NULL REFERENCES protection_executions(execution_id) ON DELETE CASCADE,
  object_id TEXT NOT NULL,
  object_type TEXT NOT NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('ok','warn','fail','unknown')),
  started_at TEXT,
  finished_at TEXT,
  duration_seconds INTEGER,
  error TEXT,
  run_id TEXT,
  observed_at TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  PRIMARY KEY (execution_id,object_id)
);
CREATE TABLE recovery_verifications (
  verification_id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  object_id TEXT,
  status TEXT NOT NULL CHECK(status IN ('ok','warn','fail','unknown')),
  condition TEXT NOT NULL CHECK(condition IN ('on_time','observed','late','partial','failed','missed','stale','unknown','never_verified')),
  verified_at TEXT,
  method TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  error TEXT,
  observed_at TEXT NOT NULL
);
CREATE INDEX protection_executions_job_idx ON protection_executions(job_id,observed_at DESC);
CREATE INDEX protection_executions_finished_idx ON protection_executions(finished_at);
CREATE INDEX protection_items_object_idx ON protection_items(object_id,observed_at DESC);
CREATE INDEX recovery_verifications_job_idx ON recovery_verifications(job_id,verified_at DESC);
`

/** v2→v3：异常确认字段。 */
const ANOMALY_ACK_SCHEMA = `
ALTER TABLE anomaly_occurrences ADD COLUMN acknowledged_at TEXT;
ALTER TABLE anomaly_occurrences ADD COLUMN ack_expires_at TEXT;
ALTER TABLE anomaly_occurrences ADD COLUMN ack_note TEXT;
`

/** v3→v4：图观测表。 */
const GRAPH_SCHEMA = `
CREATE TABLE graph_observations (
  id INTEGER PRIMARY KEY,
  observation_type TEXT NOT NULL CHECK(observation_type IN ('service_observed','endpoint_observed','relation_observed','service_status')),
  resource_id TEXT NOT NULL,
  resource_type TEXT,
  relation_from TEXT,
  relation_to TEXT,
  status TEXT,
  module TEXT NOT NULL,
  target TEXT NOT NULL,
  run_id INTEGER NOT NULL,
  observed_at TEXT NOT NULL,
  evidence_json TEXT,
  endpoint_json TEXT
);
CREATE INDEX graph_observations_latest_idx ON graph_observations(observation_type,resource_id,observed_at DESC);
`

/** v4→v5：配置快照与审计事件表。 */
const CONFIG_SNAPSHOT_SCHEMA = `
CREATE TABLE config_snapshots (
  version TEXT PRIMARY KEY,
  digest TEXT NOT NULL,
  schema_version INTEGER NOT NULL,
  source_kind TEXT NOT NULL,
  source_path TEXT NOT NULL,
  source_revision TEXT,
  state TEXT NOT NULL CHECK(state IN ('active','degraded','retired')),
  loaded_at TEXT NOT NULL,
  published_at TEXT NOT NULL,
  error_code TEXT,
  error_message TEXT,
  canonical_inventory BLOB NOT NULL
);
CREATE TABLE config_audit_events (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  event TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  old_version TEXT,
  new_version TEXT,
  digest TEXT,
  schema_version INTEGER,
  source_revision TEXT,
  result TEXT NOT NULL,
  error_code TEXT,
  error_message TEXT
);
`

/** v5→v6：run 关联的配置版本。 */
const RUN_CONFIG_VERSION_SCHEMA = `
ALTER TABLE runs ADD COLUMN config_version TEXT NOT NULL DEFAULT 'legacy-unknown';
`

/** 数据库行的宽松类型：node:sqlite 以列名为键返回对象。 */
type Row = Record<string, unknown>

/** 时间戳参数/返回值：UTC ISO 字符串。 */
export type Timestamp = string

/** `latestTarget` 的结果：目标结果 + 对应 module_results.raw_output（Go 第二个返回值）。 */
export interface LatestTargetResult {
  result: TargetResult
  rawOutput: string | null
}

const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/
const GRAPH_OBSERVATION_TYPES = new Set(['service_observed', 'endpoint_observed', 'relation_observed', 'service_status'])

/** 把时间格式化成 UTC ISO 字符串，与 Go `time.RFC3339Nano` 一致（整秒不带小数）。 */
function formatTime(value: Date): Timestamp {
  const iso = value.toISOString()
  if (iso.endsWith('.000Z')) return `${iso.slice(0, -5)}Z`
  return iso.replace(/0+Z$/, 'Z')
}

/** 解析 RFC3339 时间戳；格式不符或无法解析时报错（对应 Go `parseTime`）。 */
function parseDate(value: string): Date {
  if (!RFC3339.test(value)) throw new Error(`数据库时间戳无效：${JSON.stringify(value)}`)
  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) throw new Error(`数据库时间戳无效：${JSON.stringify(value)}`)
  return parsed
}

/**
 * 校验并原样返回库内时间戳：Go 写入的是纳秒精度 UTC 字符串，JS `Date` 只有毫秒，
 * 原样返回可避免精度丢失；非法格式与 Go 一样直接报错。
 */
function readTime(value: string): Timestamp {
  parseDate(value)
  return value
}

/** 把入参时间戳规范化为 UTC ISO 字符串（写入侧，对应 Go `formatTime`）。 */
const RFC3339_PARTS = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/

/**
 * 把 RFC3339 时间戳规范化为 UTC，并保留原始小数位（Go `time.RFC3339Nano`
 * 会去掉末尾 0）。不能走 `Date`：它只有毫秒精度，会截断采集脚本写入的纳秒，
 * 而 `observed_at<=?` 是字符串比较，精度丢失会改变同一秒内的排序与过滤。
 */
function normalizeTimestamp(value: string): Timestamp {
  const match = RFC3339_PARTS.exec(value)
  if (match === null) throw new Error(`数据库时间戳无效：${JSON.stringify(value)}`)
  const [, year, month, day, hour, minute, second, fraction, offset] = match
  let epoch = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second))
  if (Number.isNaN(epoch)) throw new Error(`数据库时间戳无效：${JSON.stringify(value)}`)
  if (offset !== 'Z') {
    const sign = offset.startsWith('-') ? -1 : 1
    const [offsetHours, offsetMinutes] = offset.slice(1).split(':').map(Number)
    epoch -= sign * (offsetHours * 3600 + offsetMinutes * 60) * 1000
  }
  const base = new Date(epoch).toISOString().slice(0, 19)
  const trimmed = (fraction ?? '').replace(/0+$/, '')
  return trimmed === '' ? `${base}Z` : `${base}.${trimmed}Z`
}

function nullableTimestamp(value: string | null | undefined): Timestamp | null {
  return value == null ? null : normalizeTimestamp(value)
}

function nullableString(value: string | null | undefined): string | null {
  return value == null ? null : value
}

function nullableInt(value: number | null | undefined): number | null {
  return value == null ? null : value
}

function emptyToNull(value: string): string | null {
  return value === '' ? null : value
}

function boolInt(value: boolean): number {
  return value ? 1 : 0
}

/** Go `json.Marshal` 的字符串转义（默认转义 HTML 字符与 U+2028/U+2029）。 */
function jsonString(value: string): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}

/** Go `json.Marshal(map[string]any)`：紧凑 JSON、对象键排序、nil → null。 */
function jsonMarshal(value: unknown): string {
  if (value === undefined || value === null) return 'null'
  if (typeof value === 'string') return jsonString(value)
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (Array.isArray(value)) return `[${value.map((item) => jsonMarshal(item)).join(',')}]`
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    const keys = Object.keys(record).sort()
    return `{${keys.map((key) => `${jsonString(key)}:${jsonMarshal(record[key])}`).join(',')}}`
  }
  return 'null'
}

/**
 * Go `json.Marshal(*model.ProtectionRetention)`：字段顺序固定，`omitempty` 省略 0/未设置。
 * 返回 null 表示数据库列为 NULL。
 */
function marshalRetention(value: ProtectionRetention | null | undefined): string | null {
  if (value == null) return null
  const keys = ['keepLast', 'daily', 'weekly', 'monthly', 'yearly'] as const
  const parts: string[] = []
  for (const key of keys) {
    const amount = value[key]
    if (amount == null || amount === 0) continue
    parts.push(`${jsonString(key)}:${JSON.stringify(amount)}`)
  }
  return `{${parts.join(',')}}`
}

function unmarshalRetention(value: string | null): ProtectionRetention | null {
  if (value == null || value === '' || value === 'null') return null
  return JSON.parse(value) as ProtectionRetention
}

/**
 * Go `json.Marshal([]model.ProtectionEvidence)`：字段顺序 kind/ref/runId/observedAt/summary，
 * `runId` 无 omitempty（nil → null），`summary` 有 omitempty。
 */
function marshalEvidence(values: ProtectionEvidence[] | null | undefined): string {
  const list = values ?? []
  const items = list.map((item) => {
    const parts = [
      `"kind":${jsonString(item.kind)}`,
      `"ref":${jsonString(item.ref)}`,
      `"runId":${item.runId == null ? 'null' : jsonString(item.runId)}`,
      `"observedAt":${jsonString(normalizeTimestamp(item.observedAt))}`
    ]
    if (item.artifactAt != null) parts.push(`"artifactAt":${jsonString(normalizeTimestamp(item.artifactAt))}`)
    if (item.summary != null) parts.push(`"summary":${jsonString(item.summary)}`)
    return `{${parts.join(',')}}`
  })
  return `[${items.join(',')}]`
}

function unmarshalEvidence(value: string | null): ProtectionEvidence[] {
  if (value == null || value === '') return []
  const parsed = JSON.parse(value) as ProtectionEvidence[] | null
  return parsed ?? []
}

function rowString(row: Row, key: string): string {
  return String(row[key])
}

function rowNullableString(row: Row, key: string): string | null {
  const value = row[key]
  return value == null ? null : String(value)
}

function rowNumber(row: Row, key: string): number {
  return Number(row[key])
}

function rowNullableNumber(row: Row, key: string): number | null {
  const value = row[key]
  return value == null ? null : Number(value)
}

function rowTime(row: Row, key: string): Timestamp {
  return readTime(String(row[key]))
}

function rowNullableTime(row: Row, key: string): Timestamp | null {
  const value = row[key]
  return value == null ? null : readTime(String(value))
}

function rowBytes(row: Row, key: string): string {
  const value = row[key]
  if (value instanceof Uint8Array) return Buffer.from(value).toString('utf8')
  return String(value)
}

/** 在单个事务内执行 `fn`；异常时回滚，对应 Go 的 `defer tx.Rollback()`。 */
function withTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN')
  let committed = false
  try {
    const result = fn()
    db.exec('COMMIT')
    committed = true
    return result
  } finally {
    if (!committed) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // 与 Go 的 defer tx.Rollback() 一致：事务已结束时忽略回滚错误。
      }
    }
  }
}

function rowNumberFrom(row: Row | undefined, key: string): number {
  return row == null ? 0 : Number(row[key])
}

/** 校验并递归迁移 schema，对应 Go `initialize`。 */
function initialize(db: DatabaseSync): void {
  const count = rowNumberFrom(
    db.prepare("SELECT count(*) AS count FROM sqlite_master WHERE type='table' AND name='collector_metadata'").get(),
    'count'
  )
  if (count === 0) {
    const userTables = rowNumberFrom(
      db.prepare("SELECT count(*) AS count FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").get(),
      'count'
    )
    if (userTables !== 0) {
      throw new Error('不兼容的 Collector 数据库；启动前请删除旧的 collector.db')
    }
    withTransaction(db, () => db.exec(SCHEMA))
    initialize(db)
    return
  }
  const metadata = db.prepare("SELECT value FROM collector_metadata WHERE key='schema_id'").get()
  if (metadata == null) {
    throw new Error('不支持的 Collector 数据库 schema；请重置 collector.db')
  }
  const value = String(metadata.value)
  let versionRow: Row | undefined
  try {
    versionRow = db.prepare('SELECT max(version) AS version FROM schema_migrations').get()
  } catch {
    // 与 Go 一致：schema_migrations 缺失或不可读统一报迁移版本错误。
    throw new Error('不支持的 Collector 数据库迁移版本')
  }
  if (versionRow == null || versionRow.version == null) {
    throw new Error('不支持的 Collector 数据库迁移版本')
  }
  const version = Number(versionRow.version)
  if (value === 'nest-watch-go-v1' && version === 1) {
    withTransaction(db, () => {
      db.exec(PROTECTION_SCHEMA)
      db.prepare("UPDATE collector_metadata SET value=? WHERE key='schema_id'").run(SCHEMA_ID)
      db.prepare("INSERT INTO schema_migrations(version,applied_at) VALUES(2,strftime('%Y-%m-%dT%H:%M:%fZ','now'))").run()
    })
    initialize(db)
    return
  }
  if (value === SCHEMA_ID && version === 2) {
    withTransaction(db, () => {
      db.exec(ANOMALY_ACK_SCHEMA)
      db.prepare("INSERT INTO schema_migrations(version,applied_at) VALUES(3,strftime('%Y-%m-%dT%H:%M:%fZ','now'))").run()
    })
    initialize(db)
    return
  }
  if (value === SCHEMA_ID && version === 3) {
    withTransaction(db, () => {
      db.exec(GRAPH_SCHEMA)
      db.prepare("INSERT INTO schema_migrations(version,applied_at) VALUES(4,strftime('%Y-%m-%dT%H:%M:%fZ','now'))").run()
    })
    initialize(db)
    return
  }
  if (value === SCHEMA_ID && version === 4) {
    withTransaction(db, () => {
      db.exec(CONFIG_SNAPSHOT_SCHEMA)
      db.prepare("INSERT INTO schema_migrations(version,applied_at) VALUES(5,strftime('%Y-%m-%dT%H:%M:%fZ','now'))").run()
    })
    initialize(db)
    return
  }
  if (value === SCHEMA_ID && version === 5) {
    withTransaction(db, () => {
      db.exec(RUN_CONFIG_VERSION_SCHEMA)
      db.prepare("INSERT INTO schema_migrations(version,applied_at) VALUES(6,strftime('%Y-%m-%dT%H:%M:%fZ','now'))").run()
    })
    return
  }
  if (value !== SCHEMA_ID || version !== 6) {
    throw new Error('不支持的 Collector 数据库 schema；请重置 collector.db')
  }
}

// 文件时间、执行完成时间与采集时间分开。当前状态按观测顺序选，来源恢复后旧错误不能遮住原有备份。
const PROTECTION_EVENT_TIME = "COALESCE(finished_at,json_extract(evidence_json,'$[0].artifactAt'),observed_at)"
const LATEST_PROTECTION = `observed_at DESC,${PROTECTION_EVENT_TIME} DESC,execution_id DESC`

export class Store {
  private readonly db: DatabaseSync

  private constructor(db: DatabaseSync) {
    this.db = db
  }

  static open(filename: string): Store {
    if (filename !== ':memory:') {
      fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o750 })
    }
    const db = new DatabaseSync(filename)
    try {
      for (const pragma of ['PRAGMA foreign_keys=ON', 'PRAGMA busy_timeout=5000', 'PRAGMA journal_mode=WAL']) {
        db.exec(pragma)
      }
      initialize(db)
    } catch (error) {
      db.close()
      throw error
    }
    return new Store(db)
  }

  close(): void {
    this.db.close()
  }

  // ---- 配置快照与审计（← store.go PublishConfigSnapshot / MarkConfigDegraded / ...）----

  publishConfigSnapshot(record: ConfigSnapshotRecord, event: ConfigAuditEvent): void {
    withTransaction(this.db, () => {
      this.db
        .prepare(
          `UPDATE config_snapshots SET state='retired',error_code=NULL,error_message=NULL WHERE state IN ('active','degraded') AND version<>?`
        )
        .run(record.version)
      this.db
        .prepare(
          `INSERT INTO config_snapshots(version,digest,schema_version,source_kind,source_path,source_revision,state,loaded_at,published_at,error_code,error_message,canonical_inventory)
		VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
		ON CONFLICT(version) DO UPDATE SET digest=excluded.digest,schema_version=excluded.schema_version,source_kind=excluded.source_kind,source_path=excluded.source_path,source_revision=excluded.source_revision,state=excluded.state,loaded_at=excluded.loaded_at,published_at=excluded.published_at,error_code=excluded.error_code,error_message=excluded.error_message,canonical_inventory=excluded.canonical_inventory`
        )
        .run(
          record.version,
          record.digest,
          record.schemaVersion,
          record.sourceKind,
          record.sourcePath,
          nullableString(record.sourceRevision),
          record.state,
          normalizeTimestamp(record.loadedAt),
          normalizeTimestamp(record.publishedAt ?? record.loadedAt),
          nullableString(record.errorCode),
          nullableString(record.errorMessage),
          Buffer.from(record.inventoryJson, 'utf8')
        )
      this.db
        .prepare(
          `INSERT INTO collector_metadata(key,value) VALUES('active_config_version',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`
        )
        .run(record.version)
      insertConfigAudit(this.db, event)
    })
  }

  markConfigDegraded(version: string, errorCode: string, errorMessage: string, event: ConfigAuditEvent): void {
    withTransaction(this.db, () => {
      const result = this.db
        .prepare(
          `UPDATE config_snapshots SET state='degraded',error_code=?,error_message=? WHERE version=? AND state IN ('active','degraded')`
        )
        .run(errorCode, errorMessage, version)
      if (Number(result.changes) !== 1) {
        throw new Error(`活动配置快照不存在：${version}`)
      }
      insertConfigAudit(this.db, event)
    })
  }

  recordConfigAudit(event: ConfigAuditEvent): void {
    insertConfigAudit(this.db, event)
  }

  activeConfigSnapshot(): ConfigSnapshotRecord | null {
    const metadata = this.db.prepare("SELECT value FROM collector_metadata WHERE key='active_config_version'").get()
    if (metadata == null) return null
    const version = String(metadata.value)
    const row = this.db
      .prepare(
        `SELECT version,digest,schema_version,source_kind,source_path,source_revision,state,loaded_at,published_at,error_code,error_message,canonical_inventory FROM config_snapshots WHERE version=?`
      )
      .get(version)
    if (row == null) {
      throw new Error('活动配置快照元数据不一致')
    }
    return {
      version: rowString(row, 'version'),
      digest: rowString(row, 'digest'),
      schemaVersion: rowNumber(row, 'schema_version'),
      state: rowString(row, 'state'),
      inventoryJson: rowBytes(row, 'canonical_inventory'),
      loadedAt: rowTime(row, 'loaded_at'),
      publishedAt: rowTime(row, 'published_at'),
      sourceKind: rowString(row, 'source_kind'),
      sourcePath: rowString(row, 'source_path'),
      sourceRevision: rowNullableString(row, 'source_revision'),
      errorCode: rowNullableString(row, 'error_code'),
      errorMessage: rowNullableString(row, 'error_message')
    }
  }

  configAuditEvents(): ConfigAuditEvent[] {
    const rows = this.db
      .prepare(
        `SELECT sequence,event,occurred_at,old_version,new_version,digest,schema_version,source_revision,result,error_code,error_message FROM config_audit_events ORDER BY sequence`
      )
      .all()
    return rows.map((row) => ({
      sequence: rowNumber(row, 'sequence'),
      event: rowString(row, 'event'),
      occurredAt: rowTime(row, 'occurred_at'),
      oldVersion: rowNullableString(row, 'old_version'),
      newVersion: rowNullableString(row, 'new_version'),
      digest: rowNullableString(row, 'digest'),
      schemaVersion: rowNullableNumber(row, 'schema_version'),
      sourceRevision: rowNullableString(row, 'source_revision'),
      result: rowString(row, 'result'),
      errorCode: rowNullableString(row, 'error_code'),
      errorMessage: rowNullableString(row, 'error_message')
    }))
  }

  // ---- 运行生命周期 ----

  recoverInterrupted(now: Date): void {
    this.db
      .prepare(
        `UPDATE runs SET status='failed',error='collector_restarted',finished_at=? WHERE status IN ('queued','running')`
      )
      .run(formatTime(now))
  }

  createRun(source: RunSource, request: RunRequest, now: Date, configVersion: string): number {
    const version = configVersion !== '' ? configVersion : 'legacy-unknown'
    const result = this.db
      .prepare(
        `INSERT INTO runs(source,requested_module,requested_target,status,queued_at,config_version) VALUES(?,?,?,'queued',?,?)`
      )
      .run(source, nullableString(request.module), nullableString(request.target), formatTime(now), version)
    return Number(result.lastInsertRowid)
  }

  startRun(id: number, now: Date): void {
    const result = this.db
      .prepare(`UPDATE runs SET status='running',started_at=? WHERE id=? AND status='queued'`)
      .run(formatTime(now), id)
    if (Number(result.changes) !== 1) {
      throw new Error(`run ${id} 不是 queued 状态`)
    }
  }

  finishRun(id: number, status: RunStatus, error: string | null, valid: boolean, now: Date): void {
    this.db
      .prepare(`UPDATE runs SET status=?,finished_at=?,error=?,valid=? WHERE id=?`)
      .run(status, formatTime(now), nullableString(error), boolInt(valid), id)
  }

  persistModule(
    runId: number,
    module: string,
    parsed: ParsedModule,
    rawOutput: string,
    exitCode: number,
    now: Date
  ): boolean {
    const observedByTarget = new Map<string, Timestamp>()
    for (const event of parsed.events) {
      if (event.type === 'target_end') {
        if (event.observedAt === '') {
          throw new Error(`target ${event.collectorTarget} 缺少 observedAt`)
        }
        observedByTarget.set(event.collectorTarget, normalizeTimestamp(event.observedAt))
      }
    }
    return withTransaction(this.db, () => {
      const valid = parsed.moduleEnd.error == null
      this.db
        .prepare(
          `INSERT INTO module_results(run_id,module,status,error,exit_code,observed_at,raw_output,valid) VALUES(?,?,?,?,?,?,?,?)`
        )
        .run(
          runId,
          module,
          parsed.moduleEnd.status,
          nullableString(parsed.moduleEnd.error),
          exitCode,
          formatTime(now),
          rawOutput,
          boolInt(valid)
        )
      for (const event of parsed.events) {
        if (!GRAPH_OBSERVATION_TYPES.has(event.type)) continue
        const observedAt = observedByTarget.get(event.collectorTarget)
        if (observedAt === undefined) {
          throw new Error(`graph observation has no completed target: ${event.collectorTarget}`)
        }
        persistGraphObservation(this.db, runId, module, event, observedAt)
      }
      const checksByTarget = new Map<string, Event[]>()
      for (const event of parsed.events) {
        if (event.type !== 'check') continue
        const checks = checksByTarget.get(event.collectorTarget)
        if (checks === undefined) checksByTarget.set(event.collectorTarget, [event])
        else checks.push(event)
      }
      for (const event of parsed.events) {
        if (event.type !== 'target_end') continue
        this.db
          .prepare(`INSERT INTO target_results(run_id,module,target,status,error,observed_at) VALUES(?,?,?,?,?,?)`)
          .run(
            runId,
            module,
            event.collectorTarget,
            event.status,
            nullableString(event.error),
            normalizeTimestamp(event.observedAt)
          )
        const checks = checksByTarget.get(event.collectorTarget) ?? []
        for (const check of checks) {
          this.db
            .prepare(
              `INSERT INTO check_results(run_id,module,target,check_id,status,label,message) VALUES(?,?,?,?,?,?,?)`
            )
            .run(runId, module, check.collectorTarget, check.checkId, check.status, check.label, check.message)
        }
        if (event.error != null) {
          upsertTargetError(this.db, runId, module, event.collectorTarget, normalizeTimestamp(event.observedAt))
          continue
        }
        updateAnomalies(this.db, runId, module, event.collectorTarget, checks, normalizeTimestamp(event.observedAt))
      }
      return valid
    })
  }

  persistModuleFailure(
    runId: number,
    module: string,
    targets: string[],
    exitCode: number,
    code: string,
    rawOutput: string,
    now: Date
  ): void {
    withTransaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO module_results(run_id,module,status,error,exit_code,observed_at,raw_output,valid) VALUES(?,?,'fail',?,?,?,?,0)`
        )
        .run(runId, module, code, exitCode, formatTime(now), rawOutput)
      for (const target of targets) {
        this.db
          .prepare(`INSERT INTO target_results(run_id,module,target,status,error,observed_at) VALUES(?,?,?,'fail',?,?)`)
          .run(runId, module, target, code, formatTime(now))
        upsertTargetError(this.db, runId, module, target, formatTime(now))
      }
    })
  }

  // ---- 图观测 ----

  latestGraphObservations(now: Date): GraphObservation[] {
    // 资源身份按类型区分：service/endpoint/status 观测用 resource_id，relation 观测用
    // 声明端点；observed_at 相同时用行 id 做确定性决胜。每个身份只排名一次。
    const rows = this.db
      .prepare(
        `SELECT observation_type,resource_id,COALESCE(resource_type,'') AS resource_type,COALESCE(relation_from,'') AS relation_from,COALESCE(relation_to,'') AS relation_to,COALESCE(status,'') AS status,module,target,run_id,observed_at,evidence_json,endpoint_json
FROM (
  SELECT *,row_number() OVER (
    PARTITION BY observation_type,
      CASE WHEN observation_type='relation_observed' THEN relation_from ELSE resource_id END,
      CASE WHEN observation_type='relation_observed' THEN relation_to ELSE '' END
    ORDER BY observed_at DESC,id DESC
  ) AS position FROM graph_observations
) WHERE position=1 ORDER BY observation_type,resource_id,relation_from,relation_to,id`
      )
      .all()
    return rows.map((row) => {
      const status = rowString(row, 'status')
      const observedAt = rowString(row, 'observed_at')
      let condition: GraphObservation['condition'] = status === '' ? 'unknown' : 'ok'
      try {
        const parsed = parseDate(observedAt)
        if (now.getTime() - parsed.getTime() > 2 * 60 * 60 * 1000) condition = 'stale'
      } catch {
        // 与 Go 一致：时间解析失败时保留 unknown/ok，不报错。
      }
      let evidence: Record<string, unknown> | null = null
      const evidenceJson = rowNullableString(row, 'evidence_json')
      if (evidenceJson !== null) {
        try {
          evidence = JSON.parse(evidenceJson) as Record<string, unknown>
        } catch {
          // 与 Go 一致：evidence JSON 解析失败时保留 null。
          evidence = null
        }
      }
      let endpoint: Endpoint | null = null
      const endpointJson = rowNullableString(row, 'endpoint_json')
      if (endpointJson !== null) {
        try {
          const value = JSON.parse(endpointJson) as Record<string, unknown> | null
          if (value != null && typeof value === 'object') {
            endpoint = {
              protocol: String(value.protocol ?? ''),
              host: String(value.host ?? ''),
              port: Number(value.port ?? 0)
            }
          }
        } catch {
          // 与 Go 一致：endpoint JSON 解析失败时保留 null。
          endpoint = null
        }
      }
      return {
        observationType: rowString(row, 'observation_type') as GraphObservation['observationType'],
        resourceId: rowString(row, 'resource_id'),
        resourceType: rowString(row, 'resource_type'),
        relationFrom: rowString(row, 'relation_from'),
        relationTo: rowString(row, 'relation_to'),
        status: status as Status | '',
        condition,
        module: rowString(row, 'module'),
        target: rowString(row, 'target'),
        runId: rowNumber(row, 'run_id'),
        observedAt,
        evidence,
        endpoint
      }
    })
  }

  // ---- 结果查询 ----

  hasRecentValidResult(since: Date): boolean {
    const row = this.db
      .prepare(`SELECT 1 AS found FROM module_results WHERE valid=1 AND observed_at>=? LIMIT 1`)
      .get(formatTime(since))
    return row != null
  }

  // ---- 保留策略 ----

  /**
   * 明细保留 365 天，原始输出保留 30 天。
   * 最新图/保护证据与未关闭异常不受历史截止影响，避免过期删除仍在生效的失败或覆盖缺口。
   */
  applyRetention(now: Date): void {
    withTransaction(this.db, () => {
      const rawCutoff = formatTime(new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000))
      const historyCutoff = formatTime(new Date(now.getTime() - 365 * 24 * 60 * 60 * 1000))
      for (const query of [
        `UPDATE module_results SET raw_output=NULL WHERE observed_at<?`,
        `UPDATE protection_executions SET raw_evidence=NULL WHERE observed_at<?`
      ]) {
        this.db.prepare(query).run(rawCutoff)
      }
      for (const query of [
        `DELETE FROM runs WHERE finished_at IS NOT NULL AND finished_at<?`,
        `DELETE FROM graph_observations WHERE observed_at<? AND id NOT IN (
			SELECT id FROM (SELECT id,row_number() OVER (PARTITION BY observation_type,resource_id,relation_from,relation_to ORDER BY observed_at DESC,id DESC) AS position FROM graph_observations) WHERE position=1)`,
        `DELETE FROM protection_executions WHERE observed_at<? AND execution_id NOT IN (
			SELECT execution_id FROM (SELECT execution_id,row_number() OVER (PARTITION BY job_id ORDER BY ${LATEST_PROTECTION}) AS position FROM protection_executions) WHERE position=1)`,
        `DELETE FROM config_audit_events WHERE occurred_at<?`,
        `DELETE FROM anomaly_occurrences WHERE closed_at IS NOT NULL AND closed_at<?`
      ]) {
        this.db.prepare(query).run(historyCutoff)
      }
    })
  }

  // ---- Protection 观测 ----

  persistProtectionObservation(observation: ProtectionObservation): void {
    if (observation.jobId === '') {
      throw new Error('protection job id 不能为空')
    }
    const retentionJson = marshalRetention(observation.retention)
    withTransaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO protection_job_states(job_id,config_observed,schedule,target,retention_json,observed_at,error) VALUES(?,?,?,?,?,?,?) ON CONFLICT(job_id) DO UPDATE SET config_observed=excluded.config_observed,schedule=excluded.schedule,target=excluded.target,retention_json=excluded.retention_json,observed_at=excluded.observed_at,error=excluded.error`
        )
        .run(
          observation.jobId,
          boolInt(observation.configObserved),
          nullableString(observation.schedule),
          nullableString(observation.target),
          retentionJson,
          normalizeTimestamp(observation.observedAt),
          nullableString(observation.error)
        )
      for (const entry of observation.history ?? []) this.saveProtectionExecution(observation.jobId, entry)
      if (observation.execution) this.saveProtectionExecution(observation.jobId, observation.execution)
    })
  }

  private saveProtectionExecution(jobId: string, execution: ProtectionExecution): void {
    if (execution.executionId === '' || execution.jobId !== jobId) {
      throw new Error('protection execution identity does not match observation')
    }
    const evidenceJson = marshalEvidence(execution.evidence)
    this.db
      .prepare(
        `INSERT INTO protection_executions(execution_id,job_id,scheduled_at,started_at,finished_at,next_at,status,condition,duration_seconds,error,run_id,observed_at,evidence_json,raw_evidence) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(execution_id) DO UPDATE SET job_id=excluded.job_id,scheduled_at=excluded.scheduled_at,started_at=excluded.started_at,finished_at=excluded.finished_at,next_at=excluded.next_at,status=excluded.status,condition=excluded.condition,duration_seconds=excluded.duration_seconds,error=excluded.error,run_id=excluded.run_id,observed_at=excluded.observed_at,evidence_json=excluded.evidence_json,raw_evidence=excluded.raw_evidence`
      )
      .run(
        execution.executionId,
        execution.jobId,
        nullableTimestamp(execution.scheduledAt),
        nullableTimestamp(execution.startedAt),
        nullableTimestamp(execution.finishedAt),
        nullableTimestamp(execution.nextAt),
        execution.status,
        execution.condition,
        nullableInt(execution.durationSeconds),
        nullableString(execution.error),
        nullableString(execution.runId),
        normalizeTimestamp(execution.observedAt),
        evidenceJson,
        nullableString(execution.rawEvidence)
      )
    this.db.prepare(`DELETE FROM protection_items WHERE execution_id=?`).run(execution.executionId)
    for (const item of execution.items) {
      if (item.objectId === '' || item.objectType === '' || item.name === '') {
        throw new Error('protection item identity is required')
      }
      const itemEvidenceJson = marshalEvidence(item.evidence)
      this.db
        .prepare(
          `INSERT INTO protection_items(execution_id,object_id,object_type,name,status,started_at,finished_at,duration_seconds,error,run_id,observed_at,evidence_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`
        )
        .run(
          execution.executionId,
          item.objectId,
          item.objectType,
          item.name,
          item.status,
          nullableTimestamp(item.startedAt),
          nullableTimestamp(item.finishedAt),
          nullableInt(item.durationSeconds),
          nullableString(item.error),
          nullableString(item.runId),
          normalizeTimestamp(item.observedAt),
          itemEvidenceJson
        )
    }
  }

  protectionJobStates(): Map<string, ProtectionJobState> {
    const rows = this.db
      .prepare(`SELECT job_id,config_observed,schedule,target,retention_json,observed_at,error FROM protection_job_states ORDER BY job_id`)
      .all()
    const result = new Map<string, ProtectionJobState>()
    for (const row of rows) {
      const jobId = rowString(row, 'job_id')
      result.set(jobId, {
        jobId,
        configObserved: rowNumber(row, 'config_observed') !== 0,
        schedule: rowNullableString(row, 'schedule'),
        target: rowNullableString(row, 'target'),
        retention: unmarshalRetention(rowNullableString(row, 'retention_json')),
        observedAt: rowTime(row, 'observed_at'),
        error: rowNullableString(row, 'error')
      })
    }
    return result
  }

  latestProtectionExecution(jobId: string): ProtectionExecution | null {
    const row = this.db
      .prepare(
        `SELECT execution_id,job_id,scheduled_at,started_at,finished_at,next_at,status,condition,duration_seconds,error,run_id,observed_at,evidence_json,raw_evidence FROM protection_executions WHERE job_id=? ORDER BY ${LATEST_PROTECTION} LIMIT 1`
      )
      .get(jobId)
    if (row == null) return null
    const execution = scanProtectionExecutionRow(row)
    execution.items = this.protectionItems(execution.executionId)
    return execution
  }

  protectionExecutions(jobId: string, since: Date, limit: number): ProtectionExecution[] {
    const rows = this.db
      .prepare(
        `SELECT execution_id,job_id,scheduled_at,started_at,finished_at,next_at,status,condition,duration_seconds,error,run_id,observed_at,evidence_json,raw_evidence FROM protection_executions WHERE job_id=? AND observed_at>=? AND ${PROTECTION_EVENT_TIME}>=? ORDER BY ${PROTECTION_EVENT_TIME} DESC,observed_at DESC,execution_id DESC LIMIT ?`
      )
      .all(jobId, formatTime(since), formatTime(since), limit)
    const result = rows.map((row) => scanProtectionExecutionRow(row))
    for (const execution of result) {
      execution.items = this.protectionItems(execution.executionId)
    }
    return result
  }

  protectionExecution(executionId: string): ProtectionExecution | null {
    const row = this.db
      .prepare(
        `SELECT execution_id,job_id,scheduled_at,started_at,finished_at,next_at,status,condition,duration_seconds,error,run_id,observed_at,evidence_json,raw_evidence FROM protection_executions WHERE execution_id=?`
      )
      .get(executionId)
    if (row == null) return null
    const execution = scanProtectionExecutionRow(row)
    execution.items = this.protectionItems(execution.executionId)
    return execution
  }

  protectionRecoveryVerifications(
    jobId: string | null,
    since: Date,
    limit: number
  ): ProtectionRecoveryVerification[] {
    const rows = this.db
      .prepare(
        `SELECT verification_id,job_id,object_id,status,condition,verified_at,method,evidence_json,error,observed_at FROM recovery_verifications WHERE (? IS NULL OR job_id=?) AND observed_at>=? ORDER BY COALESCE(verified_at,observed_at) DESC,observed_at DESC,verification_id DESC LIMIT ?`
      )
      .all(nullableString(jobId), nullableString(jobId), formatTime(since), limit)
    return rows.map((row) => ({
      verificationId: rowString(row, 'verification_id'),
      jobId: rowString(row, 'job_id'),
      objectId: rowNullableString(row, 'object_id'),
      status: rowString(row, 'status') as ProtectionRecoveryVerification['status'],
      condition: rowString(row, 'condition') as ProtectionRecoveryVerification['condition'],
      verifiedAt: rowNullableTime(row, 'verified_at'),
      method: rowString(row, 'method'),
      evidence: unmarshalEvidence(rowNullableString(row, 'evidence_json')),
      error: rowNullableString(row, 'error'),
      observedAt: rowTime(row, 'observed_at')
    }))
  }

  persistRecoveryVerification(item: ProtectionRecoveryVerification): void {
    const evidenceJson = marshalEvidence(item.evidence)
    this.db
      .prepare(
        `INSERT INTO recovery_verifications(verification_id,job_id,object_id,status,condition,verified_at,method,evidence_json,error,observed_at) VALUES(?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        item.verificationId,
        item.jobId,
        nullableString(item.objectId),
        item.status,
        item.condition,
        nullableTimestamp(item.verifiedAt),
        item.method,
        evidenceJson,
        nullableString(item.error),
        normalizeTimestamp(item.observedAt)
      )
  }

  protectionExecutionCount(jobId: string, since: Date): number {
    const row = this.db
      .prepare(`SELECT count(*) AS count FROM protection_executions WHERE job_id=? AND observed_at>=? AND ${PROTECTION_EVENT_TIME}>=?`)
      .get(jobId, formatTime(since), formatTime(since))
    return rowNumberFrom(row, 'count')
  }

  // ---- 运行与目标查询 ----

  getRun(id: number): Run | null {
    const row = this.db
      .prepare(
        `SELECT id,source,requested_module,requested_target,status,queued_at,started_at,finished_at,error,valid,config_version FROM runs WHERE id=?`
      )
      .get(id)
    return row == null ? null : scanRun(row)
  }

  /** 最近一次 run（按完成/开始/入队时间倒序），用于引擎状态展示。 */
  latestRun(): Run | null {
    const row = this.db
      .prepare(
        `SELECT id,source,requested_module,requested_target,status,queued_at,started_at,finished_at,error,valid,config_version FROM runs ORDER BY COALESCE(finished_at,started_at,queued_at) DESC,id DESC LIMIT 1`
      )
      .get()
    return row == null ? null : scanRun(row)
  }

  runningRun(): Run | null {
    const row = this.db
      .prepare(
        `SELECT id,source,requested_module,requested_target,status,queued_at,started_at,finished_at,error,valid,config_version FROM runs WHERE status='running' ORDER BY id LIMIT 1`
      )
      .get()
    return row == null ? null : scanRun(row)
  }

  queuedRuns(): Run[] {
    const rows = this.db
      .prepare(
        `SELECT id,source,requested_module,requested_target,status,queued_at,started_at,finished_at,error,valid,config_version FROM runs WHERE status='queued' ORDER BY CASE source WHEN 'manual' THEN 0 ELSE 1 END,id`
      )
      .all()
    return rows.map((row) => scanRun(row))
  }

  latestTarget(module: string, target: string): LatestTargetResult | null {
    const row = this.db
      .prepare(
        `SELECT tr.run_id,tr.module,tr.target,tr.status,tr.error,tr.observed_at,mr.raw_output FROM target_results tr JOIN module_results mr ON mr.run_id=tr.run_id AND mr.module=tr.module WHERE tr.module=? AND tr.target=? ORDER BY tr.observed_at DESC,tr.run_id DESC LIMIT 1`
      )
      .get(module, target)
    if (row == null) return null
    return {
      result: {
        runId: rowNumber(row, 'run_id'),
        module: rowString(row, 'module'),
        target: rowString(row, 'target'),
        status: rowString(row, 'status') as Status,
        error: rowNullableString(row, 'error'),
        observedAt: rowTime(row, 'observed_at')
      },
      rawOutput: rowNullableString(row, 'raw_output')
    }
  }

  /**
   * 返回 (module,target) 在给定时刻或之前最近一次目标结果；尚无结果时返回 null。
   * 第二个返回值是 `module_results.raw_output`，投影会写入 `Result.rawOutput`。
   */
  latestTargetAt(module: string, target: string, at: Date): TargetResult | null {
    const row = this.db
      .prepare(
        `SELECT run_id,module,target,status,error,observed_at FROM target_results WHERE module=? AND target=? AND observed_at<=? ORDER BY observed_at DESC,run_id DESC LIMIT 1`
      )
      .get(module, target, formatTime(at))
    if (row == null) return null
    return {
      runId: rowNumber(row, 'run_id'),
      module: rowString(row, 'module'),
      target: rowString(row, 'target'),
      status: rowString(row, 'status') as Status,
      error: rowNullableString(row, 'error'),
      observedAt: rowTime(row, 'observed_at')
    }
  }

  checks(runId: number, module: string, target: string): CheckResult[] {
    const rows = this.db
      .prepare(
        `SELECT run_id,module,target,check_id,status,label,message FROM check_results WHERE run_id=? AND module=? AND target=? ORDER BY label`
      )
      .all(runId, module, target)
    return rows.map((row) => ({
      runId: rowNumber(row, 'run_id'),
      module: rowString(row, 'module'),
      target: rowString(row, 'target'),
      checkId: rowString(row, 'check_id'),
      status: rowString(row, 'status') as Status,
      label: rowString(row, 'label'),
      message: rowString(row, 'message')
    }))
  }

  // ---- 异常 ----

  openAnomalies(): Anomaly[] {
    const rows = this.db
      .prepare(
        `SELECT ${ANOMALY_COLUMNS} FROM anomaly_occurrences WHERE closed_at IS NULL ORDER BY CASE last_status WHEN 'fail' THEN 2 WHEN 'warn' THEN 1 ELSE 0 END DESC,opened_at`
      )
      .all()
    return rows.map((row) => scanAnomaly(row))
  }

  /**
   * 返回在给定时刻处于打开状态的异常：opened_at<=t 且（未关闭或 closed_at>t）。
   */
  openAnomaliesAt(at: Date): Anomaly[] {
    const rows = this.db
      .prepare(
        `SELECT ${ANOMALY_COLUMNS} FROM anomaly_occurrences WHERE opened_at<=? AND (closed_at IS NULL OR closed_at>?) ORDER BY CASE last_status WHEN 'fail' THEN 2 WHEN 'warn' THEN 1 ELSE 0 END DESC,opened_at`
      )
      .all(formatTime(at), formatTime(at))
    return rows.map((row) => scanAnomaly(row))
  }

  getAnomaly(id: number): Anomaly | null {
    const row = this.db
      .prepare(`SELECT ${ANOMALY_COLUMNS} FROM anomaly_occurrences WHERE id=?`)
      .get(id)
    return row == null ? null : scanAnomaly(row)
  }

  /**
   * 把打开的异常 occurrence 标记为已确认直到 expiresAt（null 表示永久）。
   * 没有匹配的打开 occurrence 时返回 false。
   * 到期判定在投影层（Go `projection.presentAnomaly`）：这里只持久化到期时间。
   */
  ackAnomaly(id: number, expiresAt: Date | null, note: string | null, now: Date): boolean {
    const result = this.db
      .prepare(
        `UPDATE anomaly_occurrences SET acknowledged_at=?,ack_expires_at=?,ack_note=? WHERE id=? AND closed_at IS NULL`
      )
      .run(formatTime(now), expiresAt == null ? null : formatTime(expiresAt), nullableString(note), id)
    return Number(result.changes) === 1
  }

  unackAnomaly(id: number): boolean {
    const result = this.db
      .prepare(
        `UPDATE anomaly_occurrences SET acknowledged_at=NULL,ack_expires_at=NULL,ack_note=NULL WHERE id=? AND closed_at IS NULL`
      )
      .run(id)
    return Number(result.changes) === 1
  }

  // ---- 历史窗口与分桶（← history.go）----

  historyWindow(
    module: string | null,
    target: string | null,
    since: Date,
    end: Date,
    limit: number
  ): HistoryResult[] {
    const where = `(? IS NULL OR tr.module=?) AND (? IS NULL OR tr.target=?) AND tr.observed_at>=? AND tr.observed_at<=?`
    const args = [
      nullableString(module),
      nullableString(module),
      nullableString(target),
      nullableString(target),
      formatTime(since),
      formatTime(end),
      limit
    ]
    // 别名 `check_status` 是 node:sqlite 按列名返回对象的必要改动；语义与 Go 一致。
    const rows = this.db
      .prepare(
        `WITH page AS (
		SELECT tr.* FROM target_results tr WHERE ${where}
		ORDER BY tr.observed_at DESC,tr.run_id DESC,tr.module,tr.target LIMIT ?
	)
	SELECT p.run_id,p.module,p.target,p.status,p.error,p.observed_at,r.config_version,
		c.check_id,c.status AS check_status,c.label,c.message
	FROM page p JOIN runs r ON r.id=p.run_id
	LEFT JOIN check_results c ON c.run_id=p.run_id AND c.module=p.module AND c.target=p.target
	ORDER BY p.observed_at DESC,p.run_id DESC,p.module,p.target,c.label,c.check_id`
      )
      .all(...args)
    const result: HistoryResult[] = []
    for (const row of rows) {
      const runId = rowNumber(row, 'run_id')
      const rowModule = rowString(row, 'module')
      const rowTarget = rowString(row, 'target')
      const last = result.length === 0 ? undefined : result[result.length - 1]
      if (last === undefined || last.runId !== runId || last.module !== rowModule || last.target !== rowTarget) {
        result.push({
          runId,
          module: rowModule,
          target: rowTarget,
          status: rowString(row, 'status') as Status,
          error: rowNullableString(row, 'error'),
          observedAt: rowTime(row, 'observed_at'),
          configVersion: rowString(row, 'config_version'),
          checks: []
        })
      }
      const checkId = rowNullableString(row, 'check_id')
      if (checkId !== null) {
        result[result.length - 1].checks.push({
          runId,
          module: rowModule,
          target: rowTarget,
          checkId,
          status: rowString(row, 'check_status') as Status,
          label: rowString(row, 'label'),
          message: rowString(row, 'message')
        })
      }
    }
    return result
  }

  /**
   * 独立于回放分页对完整窗口聚合；每个桶用最差状态的一条结果作为代表证据，
   * 不是桶内全部 check 的穷举列表。
   */
  historyBuckets(
    module: string | null,
    target: string | null,
    since: Date,
    end: Date,
    bucketSeconds: number
  ): HistoryBucket[] {
    const where = `(? IS NULL OR tr.module=?) AND (? IS NULL OR tr.target=?) AND tr.observed_at>=? AND tr.observed_at<=?`
    // Go: anchor = time.Unix(0,0).UTC().Truncate(bucket).Unix() = 0，
    // seconds = int64(bucket / time.Second)。用 BigInt 绑定，让 SQLite 走整数除法
    // （node:sqlite 把 JS number 绑定为 REAL，会丢失分桶截断）。
    const anchor = 0n
    const seconds = BigInt(Math.trunc(bucketSeconds))
    const args = [
      anchor,
      seconds,
      seconds,
      anchor,
      nullableString(module),
      nullableString(module),
      nullableString(target),
      nullableString(target),
      formatTime(since),
      formatTime(end)
    ]
    // 别名 bucket_start/count/ok/warn/fail/check_id/check_status 是 node:sqlite 按列名
    // 返回对象的必要改动；语义与 Go 一致。
    const rows = this.db
      .prepare(
        `WITH window AS (
		SELECT tr.*, ((unixepoch(tr.observed_at)-?)/?)*?+? AS bucket_start
		FROM target_results tr WHERE ${where}
	), ranked AS (
		SELECT *, row_number() OVER (PARTITION BY bucket_start ORDER BY
			CASE status WHEN 'fail' THEN 2 WHEN 'warn' THEN 1 ELSE 0 END DESC,
			observed_at DESC,run_id DESC,module,target) AS position
		FROM window
	), totals AS (
		SELECT bucket_start,count(*) AS count,sum(status='ok') AS ok,
			sum(status='warn') AS warn,sum(status='fail') AS fail FROM window GROUP BY bucket_start
	)
	SELECT t.bucket_start,t.count,t.ok,t.warn,t.fail,p.run_id,p.module,p.target,p.status,p.error,p.observed_at,r.config_version,
		COALESCE(c.check_id,CASE WHEN p.error IS NOT NULL THEN 'target.error' ELSE '' END) AS check_id,COALESCE(c.status,p.status) AS check_status
	FROM totals t JOIN ranked p ON p.bucket_start=t.bucket_start AND p.position=1
	JOIN runs r ON r.id=p.run_id
	LEFT JOIN check_results c ON c.run_id=p.run_id AND c.module=p.module AND c.target=p.target
		AND c.check_id=(SELECT check_id FROM check_results WHERE run_id=p.run_id AND module=p.module AND target=p.target
			ORDER BY CASE status WHEN 'fail' THEN 2 WHEN 'warn' THEN 1 ELSE 0 END DESC,check_id LIMIT 1)
	ORDER BY t.bucket_start`
      )
      .all(...args)
    return rows.map((row) => {
      const start = rowNumber(row, 'bucket_start')
      const runId = rowNumber(row, 'run_id')
      const sampleModule = rowString(row, 'module')
      const sampleTarget = rowString(row, 'target')
      return {
        start: formatTime(new Date(start * 1000)),
        count: rowNumber(row, 'count'),
        statusCounts: {
          ok: rowNumber(row, 'ok'),
          warn: rowNumber(row, 'warn'),
          fail: rowNumber(row, 'fail')
        },
        sample: {
          runId,
          module: sampleModule,
          target: sampleTarget,
          status: rowString(row, 'status') as Status,
          error: rowNullableString(row, 'error'),
          observedAt: rowTime(row, 'observed_at'),
          configVersion: rowString(row, 'config_version'),
          checks: []
        },
        checkId: rowString(row, 'check_id'),
        checkStatus: rowString(row, 'check_status') as Status
      }
    })
  }

  private protectionItems(executionId: string): ProtectionItem[] {
    const rows = this.db
      .prepare(
        `SELECT object_id,object_type,name,status,started_at,finished_at,duration_seconds,error,run_id,observed_at,evidence_json FROM protection_items WHERE execution_id=? ORDER BY object_type,object_id`
      )
      .all(executionId)
    return rows.map((row) => ({
      objectId: rowString(row, 'object_id'),
      objectType: rowString(row, 'object_type'),
      name: rowString(row, 'name'),
      status: rowString(row, 'status') as ProtectionItem['status'],
      startedAt: rowNullableTime(row, 'started_at'),
      finishedAt: rowNullableTime(row, 'finished_at'),
      durationSeconds: rowNullableNumber(row, 'duration_seconds'),
      error: rowNullableString(row, 'error'),
      runId: rowNullableString(row, 'run_id'),
      observedAt: rowTime(row, 'observed_at'),
      evidence: unmarshalEvidence(rowNullableString(row, 'evidence_json'))
    }))
  }
}

const ANOMALY_COLUMNS = `id,module,target,check_id,opened_at,closed_at,last_status,last_run_id,acknowledged_at,ack_expires_at,ack_note`

/** 写入配置审计事件；`sourceKind`/`sourcePath` 在表中没有列，按 Go 语义忽略。 */
function insertConfigAudit(db: DatabaseSync, event: ConfigAuditEvent): void {
  db.prepare(
    `INSERT INTO config_audit_events(event,occurred_at,old_version,new_version,digest,schema_version,source_revision,result,error_code,error_message) VALUES(?,?,?,?,?,?,?,?,?,?)`
  ).run(
    event.event,
    normalizeTimestamp(event.occurredAt),
    nullableString(event.oldVersion),
    nullableString(event.newVersion),
    nullableString(event.digest ?? null),
    nullableInt(event.schemaVersion ?? null),
    nullableString(event.sourceRevision),
    event.result,
    nullableString(event.errorCode),
    nullableString(event.errorMessage)
  )
}

function persistGraphObservation(
  db: DatabaseSync,
  runId: number,
  module: string,
  event: Event,
  observedAt: Timestamp
): void {
  const evidenceJson = event.evidence == null ? null : jsonMarshal(event.evidence)
  const endpointJson = event.endpoint == null ? null : jsonMarshal(event.endpoint)
  db.prepare(
    `INSERT INTO graph_observations(observation_type,resource_id,resource_type,relation_from,relation_to,status,module,target,run_id,observed_at,evidence_json,endpoint_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run(
    event.type,
    event.resourceId,
    nullableString(emptyToNull(event.resourceType)),
    nullableString(emptyToNull(event.relationFrom)),
    nullableString(emptyToNull(event.relationTo)),
    nullableString(emptyToNull(event.status)),
    module,
    event.collectorTarget,
    runId,
    observedAt,
    evidenceJson,
    endpointJson
  )
}

/**
 * 把目标级失败（例如 ssh_unreachable）记为打开的 `target.error` 异常 occurrence，
 * 便于像 check 级异常一样追踪和确认；后续成功的 target_end 会通过常规的
 * “未出现 check 关闭”逻辑关闭它。
 */
function upsertTargetError(db: DatabaseSync, runId: number, module: string, target: string, now: Timestamp): void {
  const open = db
    .prepare(
      `SELECT id FROM anomaly_occurrences WHERE module=? AND target=? AND check_id='target.error' AND closed_at IS NULL`
    )
    .get(module, target)
  if (open != null) {
    db.prepare(`UPDATE anomaly_occurrences SET last_status='fail',last_run_id=? WHERE id=?`).run(runId, rowNumber(open, 'id'))
    return
  }
  db.prepare(
    `INSERT INTO anomaly_occurrences(module,target,check_id,opened_at,last_status,last_run_id) VALUES(?,?,'target.error',?,'fail',?)`
  ).run(module, target, now, runId)
}

function updateAnomalies(
  db: DatabaseSync,
  runId: number,
  module: string,
  target: string,
  checks: Event[],
  now: Timestamp
): void {
  const seen = new Set<string>()
  for (const check of checks) {
    seen.add(check.checkId)
    const open = db
      .prepare(
        `SELECT id FROM anomaly_occurrences WHERE module=? AND target=? AND check_id=? AND closed_at IS NULL`
      )
      .get(module, target, check.checkId)
    if (check.status === 'ok') {
      if (open != null) {
        db.prepare(`UPDATE anomaly_occurrences SET closed_at=?,last_status='ok',last_run_id=? WHERE id=?`).run(
          now,
          runId,
          rowNumber(open, 'id')
        )
      }
    } else if (open != null) {
      db.prepare(`UPDATE anomaly_occurrences SET last_status=?,last_run_id=? WHERE id=?`).run(
        check.status,
        runId,
        rowNumber(open, 'id')
      )
    } else {
      db.prepare(
        `INSERT INTO anomaly_occurrences(module,target,check_id,opened_at,last_status,last_run_id) VALUES(?,?,?,?,?,?)`
      ).run(module, target, check.checkId, now, check.status, runId)
    }
  }
  const openRows = db
    .prepare(`SELECT id,check_id FROM anomaly_occurrences WHERE module=? AND target=? AND closed_at IS NULL`)
    .all(module, target)
  for (const row of openRows) {
    if (seen.has(rowString(row, 'check_id'))) continue
    db.prepare(`UPDATE anomaly_occurrences SET closed_at=?,last_status='ok',last_run_id=? WHERE id=?`).run(
      now,
      runId,
      rowNumber(row, 'id')
    )
  }
}

function scanRun(row: Row): Run {
  return {
    id: rowNumber(row, 'id'),
    source: rowString(row, 'source') as RunSource,
    module: rowNullableString(row, 'requested_module'),
    target: rowNullableString(row, 'requested_target'),
    status: rowString(row, 'status') as RunStatus,
    queuedAt: rowTime(row, 'queued_at'),
    startedAt: rowNullableTime(row, 'started_at'),
    finishedAt: rowNullableTime(row, 'finished_at'),
    error: rowNullableString(row, 'error'),
    valid: rowNumber(row, 'valid') !== 0,
    configVersion: rowString(row, 'config_version')
  }
}

function scanAnomaly(row: Row): Anomaly {
  return {
    id: rowNumber(row, 'id'),
    module: rowString(row, 'module'),
    target: rowString(row, 'target'),
    checkId: rowString(row, 'check_id'),
    openedAt: rowTime(row, 'opened_at'),
    closedAt: rowNullableTime(row, 'closed_at'),
    lastStatus: rowString(row, 'last_status') as Status,
    lastRunId: rowNumber(row, 'last_run_id'),
    acknowledgedAt: rowNullableTime(row, 'acknowledged_at'),
    ackExpiresAt: rowNullableTime(row, 'ack_expires_at'),
    ackNote: rowNullableString(row, 'ack_note')
  }
}

function scanProtectionExecutionRow(row: Row): ProtectionExecution {
  return {
    executionId: rowString(row, 'execution_id'),
    jobId: rowString(row, 'job_id'),
    scheduledAt: rowNullableTime(row, 'scheduled_at'),
    startedAt: rowNullableTime(row, 'started_at'),
    finishedAt: rowNullableTime(row, 'finished_at'),
    nextAt: rowNullableTime(row, 'next_at'),
    status: rowString(row, 'status') as ProtectionExecution['status'],
    condition: rowString(row, 'condition') as ProtectionExecution['condition'],
    durationSeconds: rowNullableNumber(row, 'duration_seconds'),
    items: [],
    error: rowNullableString(row, 'error'),
    runId: rowNullableString(row, 'run_id'),
    observedAt: rowTime(row, 'observed_at'),
    evidence: unmarshalEvidence(rowNullableString(row, 'evidence_json')),
    rawEvidence: rowNullableString(row, 'raw_evidence')
  }
}
