/**
 * 配置快照与审计，对应 Go `internal/config/snapshot.go`。
 *
 * 职责：
 * - 首次加载：`loadInventory` → canonical → digest/version → 写入 `config_snapshots`
 *   并记录 `candidate_loaded` / `validated` / `published` 审计事件。
 * - 源无效时保留上一个可用快照（last-known-good）并记录 `degraded`，绝不把错误
 *   inventory 当成当前配置；连 LKG 都没有时失败关闭（构造抛错）。
 * - 从库恢复：严格解析 canonical JSON（未知字段拒绝，对应 Go
 *   `decodeInventory` 的 `DisallowUnknownFields`），并校验 version/digest/schema
 *   与库内记录一致。
 * - `reloadFromSource`：重新加载源，同版本视为 unchanged（不重复发布），失败则
 *   降级并抛错。
 *
 * 与 Go 的差异（同步实现导致）：
 * - Go 用 `atomic.Pointer` + `sync.Mutex` 处理并发 reload 的 superseded 语义；
 *   TS 的 `reloadFromSource` 全程同步、没有 await 点，不存在交错，因此不实现
 *   `ErrSuperseded` 分支（不会出现“另一个 reload 抢先发布”）。
 * - `currentInventorySnapshot()` 额外返回 `ok` 字段，保留 Go `(version, inventory,
 *   active)` 的三元语义；degraded 时仍返回 LKG，只有完全无快照时才是 `null`。
 * - `loadSource` 与 Go 一致：先 `inventory.Load`，再 `inventorygen.Build/Check`
 *   校验派生目标清单；派生漂移会让本次加载失败并进入 degraded/LKG。
 */

import { createHash } from 'node:crypto'
import path from 'node:path'
import { stringify } from 'yaml'
import type { ConfigMetadata, Inventory } from '../types.js'
import { canonicalInventory, loadInventory, parseInventoryText, validateSnapshot, withInspectionBindings, type LoadedInventory } from './inventory.js'
import { buildPlan, checkPlan } from './inventorygen.js'
import type { ConfigAuditEvent, ConfigSnapshotRecord } from './model.js'
import type { Store } from './store.js'

/** 快照状态，对应 Go `StateActive` / `StateDegraded`。 */
export const STATE_ACTIVE = 'active'
export const STATE_DEGRADED = 'degraded'

const SOURCE_KIND = 'inventory-file'
const SOURCE_PATH = 'inventory.yaml'
const MAX_ERROR_MESSAGE = 512
/** Go 零值 `time.Time` 的 RFC3339Nano 文本，用于 unavailable 元数据。 */
const ZERO_TIMESTAMP = '0001-01-01T00:00:00Z'

/** 当前快照的对外视图：元数据与 inventory 必须来自同一份快照。 */
export interface Snapshot {
  metadata: ConfigMetadata
  inventory: Inventory
}

/** 快照相关错误的显式 code；`source_invalid` 与 Go 的 degraded error code 一致。 */
export class ConfigSnapshotError extends Error {
  constructor(readonly code: string, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'ConfigSnapshotError'
  }
}

interface SnapshotState {
  metadata: ConfigMetadata
  /** canonical-json-v1 文本；读取时按 Go 语义重新解码，保证调用方拿不到共享引用。 */
  canonical: string
  publishedAt: string
}

/**
 * 配置快照管理器。构造即完成首次加载（或从 LKG 降级恢复），之后通过
 * `reloadFromSource` 重新加载或 `publishWorkspace` 发布审核后的草稿。读取返回独立副本。
 */
export class SnapshotManager {
  private readonly repoRoot: string
  private readonly store: Store
  private readonly clock: () => Date
  private state: SnapshotState | null = null

  constructor(repoRoot: string, store: Store, clock: () => Date = () => new Date()) {
    this.repoRoot = repoRoot
    this.store = store
    this.clock = clock

    let candidate: SnapshotState | null = null
    let sourceError: unknown = null
    try {
      candidate = this.loadSource()
    } catch (error) {
      sourceError = error
    }
    if (candidate !== null) {
      this.recordCandidateEvents(candidate)
      this.publish(null, candidate, 'published', 'success')
      return
    }

    const record = this.store.activeConfigSnapshot()
    if (record === null) {
      const { message } = this.safeError(sourceError)
      throw new ConfigSnapshotError(
        'config_unavailable',
        `加载配置源失败：${message}；没有可用的 last-known-good 快照`,
        sourceError
      )
    }
    let recovered: SnapshotState
    try {
      recovered = this.restore(record)
    } catch (error) {
      const source = this.safeError(sourceError).message
      const lkg = error instanceof Error ? error.message : String(error)
      throw new ConfigSnapshotError(
        'config_unavailable',
        `加载配置源失败：${source}；校验 last-known-good 快照失败：${lkg}`,
        error
      )
    }
    const failure = this.safeError(sourceError)
    const degraded: SnapshotState = {
      metadata: { ...recovered.metadata, state: STATE_DEGRADED, error: failure },
      canonical: recovered.canonical,
      publishedAt: recovered.publishedAt
    }
    const event = configEvent(
      'degraded_recovery',
      this.clock(),
      degraded.metadata.version,
      degraded.metadata.version,
      degraded.metadata,
      'recovered',
      failure.code,
      failure.message
    )
    this.store.markConfigDegraded(degraded.metadata.version, failure.code, failure.message, event)
    this.state = degraded
  }

  /** 当前快照；构造成功后恒可用。 */
  current(): Snapshot {
    const state = this.requireState()
    return { metadata: cloneMetadata(state.metadata), inventory: decodeCanonicalInventory(state.canonical) }
  }

  /**
   * 当前元数据 + inventory + 是否 active，对应 Go `CurrentSnapshot`。
   * degraded 时仍返回 LKG（`ok === false`），读取方可以展示但不能据此触发新巡检。
   */
  currentSnapshot(): { metadata: ConfigMetadata; inventory: Inventory; ok: boolean } {
    const state = this.state
    if (state === null) {
      return {
        metadata: {
          version: '',
          digest: '',
          schemaVersion: 0,
          state: 'unavailable',
          loadedAt: ZERO_TIMESTAMP,
          source: { kind: '', path: '', revision: null },
          error: null
        },
        inventory: emptyInventory(),
        ok: false
      }
    }
    return {
      metadata: cloneMetadata(state.metadata),
      inventory: decodeCanonicalInventory(state.canonical),
      ok: state.metadata.state === STATE_ACTIVE
    }
  }

  /**
   * 当前 inventory；degraded 时仍返回 last-known-good（与 Go `CurrentInventory`
   * 一致：inventory 可读、active=false），只有完全无快照时才返回 null。
   * 判断“能否触发新巡检”请用 `currentSnapshot().ok` 或
   * `currentInventorySnapshot()?.ok`。
   */
  currentInventory(): Inventory | null {
    const state = this.state
    if (state === null) return null
    return decodeCanonicalInventory(state.canonical)
  }

  /** 当前版本 + inventory + active，对应 Go `CurrentInventorySnapshot`。 */
  currentInventorySnapshot(): { version: string; inventory: Inventory; ok: boolean } | null {
    const state = this.state
    if (state === null) return null
    return {
      version: state.metadata.version,
      inventory: decodeCanonicalInventory(state.canonical),
      ok: state.metadata.state === STATE_ACTIVE
    }
  }

  /**
   * 重新加载源。源无效时把当前快照标记为 degraded 并抛 `ConfigSnapshotError`；
   * 同版本且 active 时只追加 `unchanged` 审计事件，不重复发布。
   */
  reloadFromSource(): Snapshot {
    let candidate: SnapshotState
    try {
      candidate = this.loadSource()
    } catch (error) {
      return this.reject(error)
    }
    this.activate(candidate)
    return this.current()
  }

  /** 保存过程的候选仍可回滚。严格加载、构造来源全部完成后才允许发布。 */
  publishWorkspace<T>(prepareSources: (inventory: Inventory) => T): T {
    const candidate = this.loadSource()
    const sources = prepareSources(decodeCanonicalInventory(candidate.canonical))
    this.activate(candidate)
    return sources
  }

  /** 历史只保存规范化声明。按 LKG 同样的规则验证，再检查 YAML 往返摘要。 */
  historyDraft(version: string): string {
    const record = this.store.configSnapshot(version)
    if (!record) throw new ConfigSnapshotError('snapshot_unavailable', '没有找到该版本的配置快照')
    const restored = this.restore(record)
    const yaml = stringify(JSON.parse(restored.canonical), { lineWidth: 0 })
    if (parseInventoryText(yaml, this.repoRoot).digest !== restored.metadata.digest) {
      throw new ConfigSnapshotError('snapshot_invalid', '历史配置转换为 YAML 后摘要不一致')
    }
    return yaml
  }

  private activate(candidate: SnapshotState): void {
    this.recordCandidateEvents(candidate)

    const current = this.state
    if (
      current !== null &&
      current.metadata.version === candidate.metadata.version &&
      current.metadata.state === STATE_ACTIVE
    ) {
      this.store.recordConfigAudit(
        configEvent(
          'unchanged',
          this.clock(),
          current.metadata.version,
          candidate.metadata.version,
          candidate.metadata,
          'unchanged',
          null,
          null
        )
      )
      return
    }
    this.publish(current, candidate, 'published', 'success')
  }

  /** 加载并校验 inventory 源，构造 active 候选快照（尚未发布）。 */
  private loadSource(): SnapshotState {
    const loaded: LoadedInventory = loadInventory(this.repoRoot)
    // 与 Go `loadSource` 一致：派生目标清单漂移必须 fail-closed（进入 degraded/LKG）。
    checkPlan(this.repoRoot, buildPlan(this.repoRoot))
    // 与 Go 一致：canonical 再严格解码一次，快照内部持有独立的不可变副本。
    const inventory = decodeCanonicalInventory(loaded.canonical)
    const { digest, version } = versionFor(inventory.schemaVersion, loaded.canonical)
    const now = this.clock()
    const loadedAt = formatTime(now)
    return {
      metadata: {
        version,
        digest,
        schemaVersion: inventory.schemaVersion,
        state: STATE_ACTIVE,
        loadedAt,
        source: { kind: SOURCE_KIND, path: SOURCE_PATH, revision: null },
        error: null
      },
      canonical: loaded.canonical,
      publishedAt: loadedAt
    }
  }

  /** 源无效：把当前快照降级并抛错；没有当前快照时直接抛错。 */
  private reject(cause: unknown): never {
    const failure = this.safeError(cause)
    this.markDegraded(failure.code, failure.message)
    throw new ConfigSnapshotError(failure.code, `重新加载配置源失败：${failure.message}`, cause)
  }

  /** 即便故障发生在 SQLite 层，也先关闭内存快照的新巡检入口。 */
  markDegraded(code: string, message: string): void {
    const failure = { code, message }
    const current = this.requireState()
    const event = configEvent(
      'rejected',
      this.clock(),
      current.metadata.version,
      null,
      current.metadata,
      'rejected',
      failure.code,
      failure.message
    )
    this.state = {
      metadata: { ...current.metadata, state: STATE_DEGRADED, error: failure },
      canonical: current.canonical,
      publishedAt: current.publishedAt
    }
    this.store.markConfigDegraded(current.metadata.version, failure.code, failure.message, event)
  }

  /** 发布候选快照：retired 旧版本、写 config_snapshots 与审计事件，再切换内存状态。 */
  private publish(old: SnapshotState | null, candidate: SnapshotState, eventName: string, result: string): void {
    const now = this.clock()
    const publishedAt = formatTime(now)
    const metadata: ConfigMetadata = { ...candidate.metadata, state: STATE_ACTIVE, error: null }
    const record: ConfigSnapshotRecord = {
      version: metadata.version,
      digest: metadata.digest,
      schemaVersion: metadata.schemaVersion,
      state: STATE_ACTIVE,
      inventoryJson: candidate.canonical,
      loadedAt: metadata.loadedAt,
      publishedAt,
      sourceKind: metadata.source.kind,
      sourcePath: metadata.source.path,
      sourceRevision: metadata.source.revision ?? null,
      errorCode: null,
      errorMessage: null
    }
    const event = configEvent(
      eventName,
      now,
      old?.metadata.version ?? null,
      metadata.version,
      metadata,
      result,
      null,
      null
    )
    this.store.publishConfigSnapshot(record, event)
    this.state = { metadata, canonical: candidate.canonical, publishedAt }
  }

  /** 从库内 active 快照恢复，并逐项核对 source/摘要/版本。 */
  private restore(record: ConfigSnapshotRecord): SnapshotState {
    if (record.sourceKind !== SOURCE_KIND || record.sourcePath !== SOURCE_PATH) {
      throw new ConfigSnapshotError('snapshot_invalid', 'last-known-good 快照来源与 inventory 源不一致')
    }
    const decoded = decodeCanonicalInventory(record.inventoryJson)
    const inventory = validateSnapshot(this.repoRoot, decoded)
    const canonical = canonicalInventory(inventory)
    const { digest, version } = versionFor(inventory.schemaVersion, canonical)
    if (
      digest !== record.digest ||
      version !== record.version ||
      inventory.schemaVersion !== record.schemaVersion ||
      canonical !== record.inventoryJson
    ) {
      throw new ConfigSnapshotError('snapshot_invalid', 'last-known-good 快照摘要不匹配')
    }
    return {
      metadata: {
        version,
        digest,
        schemaVersion: inventory.schemaVersion,
        state: record.state,
        loadedAt: record.loadedAt,
        source: { kind: record.sourceKind, path: record.sourcePath, revision: record.sourceRevision },
        error: record.errorCode === null ? null : { code: record.errorCode, message: record.errorMessage ?? '' }
      },
      canonical,
      publishedAt: record.publishedAt
    }
  }

  /** 记录候选快照的加载与校验审计事件（发布前），对应 Go `recordCandidateEvents`。 */
  private recordCandidateEvents(candidate: SnapshotState): void {
    for (const name of ['candidate_loaded', 'validated']) {
      this.store.recordConfigAudit(
        configEvent(
          name,
          this.clock(),
          this.state?.metadata.version ?? null,
          candidate.metadata.version,
          candidate.metadata,
          'success',
          null,
          null
        )
      )
    }
  }

  private requireState(): SnapshotState {
    if (this.state === null) {
      throw new ConfigSnapshotError('config_unavailable', '配置快照不可用')
    }
    return this.state
  }

  /**
   * 把错误消息里的仓库绝对路径脱敏为 "."，并截断到 512 字符（对应 Go `safeError`）。
   * 落库的 errorMessage 不得包含本机路径。
   */
  private safeError(error: unknown): { code: string; message: string } {
    const raw = error instanceof Error ? error.message : String(error)
    let message = raw
    for (const root of new Set([path.resolve(this.repoRoot), this.repoRoot])) {
      if (root === '') continue
      message = message.split(root).join('.')
    }
    if (message.length > MAX_ERROR_MESSAGE) message = message.slice(0, MAX_ERROR_MESSAGE)
    return { code: 'source_invalid', message }
  }
}

/* -------------------------------------------------------------------------- */
/* canonical JSON 严格解码（对应 Go decodeInventory）                          */
/* -------------------------------------------------------------------------- */

/** 与 Go 结构体 json tag 一一对应的解码形状；null 一律视为零值/空集合。 */
type Shape =
  | { kind: 'string' }
  | { kind: 'int' }
  | { kind: 'stringMap' }
  | { kind: 'array'; item: Shape }
  | { kind: 'struct'; fields: Record<string, Shape> }

const STRING: Shape = { kind: 'string' }
const INTEGER: Shape = { kind: 'int' }
const STRING_MAP: Shape = { kind: 'stringMap' }
const STRING_ARRAY: Shape = { kind: 'array', item: STRING }

const ACCESS_SHAPE: Shape = { kind: 'struct', fields: { kind: STRING, value: STRING } }
const SELECTOR_SET_SHAPE: Shape = { kind: 'struct', fields: { selectors: { kind: 'array', item: STRING_MAP } } }
const OBSERVABILITY_SHAPE: Shape = {
  kind: 'struct',
  fields: { prometheus: SELECTOR_SET_SHAPE, loki: SELECTOR_SET_SHAPE }
}
const SITE_SHAPE: Shape = { kind: 'struct', fields: { id: STRING, name: STRING, cidrs: STRING_ARRAY } }
const NODE_SHAPE: Shape = {
  kind: 'struct',
  fields: {
    id: STRING,
    name: STRING,
    site: STRING,
    address: STRING,
    components: STRING_ARRAY,
    x: INTEGER,
    y: INTEGER,
    access: ACCESS_SHAPE,
    observability: OBSERVABILITY_SHAPE
  }
}
const ENDPOINT_SHAPE: Shape = { kind: 'struct', fields: { protocol: STRING, host: STRING, port: INTEGER } }
const SERVICE_SHAPE: Shape = {
  kind: 'struct',
  fields: {
    id: STRING,
    name: STRING,
    runsOn: STRING,
    components: STRING_ARRAY,
    endpoints: { kind: 'array', item: ENDPOINT_SHAPE }
  }
}
const RELATION_SHAPE: Shape = { kind: 'struct', fields: { from: STRING, to: STRING, kind: STRING, protocol: STRING } }
const EDGE_SHAPE: Shape = { kind: 'struct', fields: { from: STRING, to: STRING, kind: STRING, label: STRING } }
const PROTECTION_OBJECT_SHAPE: Shape = {
  kind: 'struct',
  fields: { id: STRING, kind: STRING, name: STRING, reason: STRING }
}
const PROTECTION_RETENTION_SHAPE: Shape = {
  kind: 'struct',
  fields: { keepLast: INTEGER, daily: INTEGER, weekly: INTEGER, monthly: INTEGER, yearly: INTEGER }
}
// 字段与 inventory.ts 的 PROTECTION_PARAMS_SPEC 一致；取值格式由 protection-params.ts 校验。
const PROTECTION_PARAMS_SHAPE: Shape = {
  kind: 'struct',
  fields: {
    storageName: STRING,
    taskName: STRING,
    directory: STRING,
    prefix: STRING,
    device: STRING,
    targetDir: STRING,
    folders: STRING_ARRAY,
    scheduleTask: INTEGER,
    database: STRING,
    remote: STRING,
    script: STRING,
    rcloneConfig: STRING,
    namespace: STRING
  }
}
const PROTECTION_DEFINITION_SHAPE: Shape = {
  kind: 'struct',
  fields: {
    jobId: STRING,
    provider: STRING,
    category: STRING,
    name: STRING,
    source: STRING,
    target: STRING,
    timezone: STRING,
    schedule: STRING,
    rpoSeconds: INTEGER,
    retention: PROTECTION_RETENTION_SHAPE,
    params: PROTECTION_PARAMS_SHAPE,
    included: { kind: 'array', item: PROTECTION_OBJECT_SHAPE },
    excluded: { kind: 'array', item: PROTECTION_OBJECT_SHAPE }
  }
}
const INVENTORY_SHAPE: Shape = {
  kind: 'struct',
  fields: {
    schemaVersion: INTEGER,
    sites: { kind: 'array', item: SITE_SHAPE },
    nodes: { kind: 'array', item: NODE_SHAPE },
    edges: { kind: 'array', item: EDGE_SHAPE },
    services: { kind: 'array', item: SERVICE_SHAPE },
    relations: { kind: 'array', item: RELATION_SHAPE },
    protectionJobs: { kind: 'array', item: PROTECTION_DEFINITION_SHAPE }
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 严格解码持久化的 canonical inventory JSON：
 * - 未知字段直接拒绝（Go `Decoder.DisallowUnknownFields`）；
 * - 类型不符直接拒绝；
 * - JSON 末尾多余数据由 `JSON.parse` 拒绝（Go 检查第二次 Decode 是否为 EOF）。
 */
function decodeCanonicalInventory(canonical: string): Inventory {
  let parsed: unknown
  try {
    parsed = JSON.parse(canonical)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new ConfigSnapshotError('snapshot_invalid', `解析持久化 inventory JSON 失败：${message}`, error)
  }
  // 巡检绑定不在 canonical 中，按组件重新推导。
  return withInspectionBindings(decodeShape(parsed, INVENTORY_SHAPE, 'inventory') as Record<string, unknown>)
}

function decodeShape(value: unknown, shape: Shape, where: string): unknown {
  // Go 对 null 不报错：指针/切片得 nil，标量保持零值；后续语义校验负责拒绝无效值。
  if (value === null || value === undefined) return null
  switch (shape.kind) {
    case 'string':
      if (typeof value !== 'string') throw invalidShape(`${where} 必须是字符串`)
      return value
    case 'int':
      if (typeof value !== 'number' || !Number.isInteger(value)) throw invalidShape(`${where} 必须是整数`)
      return value
    case 'stringMap': {
      if (!isPlainObject(value)) throw invalidShape(`${where} 必须是映射`)
      const decoded: Record<string, string> = {}
      for (const [key, item] of Object.entries(value)) {
        if (typeof item !== 'string') throw invalidShape(`${where}.${key} 必须是字符串`)
        decoded[key] = item
      }
      return decoded
    }
    case 'array': {
      if (!Array.isArray(value)) throw invalidShape(`${where} 必须是数组`)
      return value.map((item, index) => decodeShape(item, shape.item, `${where}[${index}]`))
    }
    case 'struct': {
      if (!isPlainObject(value)) throw invalidShape(`${where} 必须是映射`)
      const decoded: Record<string, unknown> = {}
      for (const [key, item] of Object.entries(value)) {
        const field = shape.fields[key]
        if (field === undefined) throw invalidShape(`${where} 含未知字段 "${key}"`)
        decoded[key] = decodeShape(item, field, `${where}.${key}`)
      }
      return decoded
    }
  }
}

function invalidShape(message: string): ConfigSnapshotError {
  return new ConfigSnapshotError('snapshot_invalid', message)
}

/* -------------------------------------------------------------------------- */
/* 元数据、时间与摘要                                                          */
/* -------------------------------------------------------------------------- */

function cloneMetadata(metadata: ConfigMetadata): ConfigMetadata {
  return {
    ...metadata,
    source: { ...metadata.source },
    error: metadata.error == null ? null : { ...metadata.error }
  }
}

function emptyInventory(): Inventory {
  return { schemaVersion: 0, sites: [], nodes: [], edges: [], checks: [] }
}

/** 把时间格式化成 UTC ISO 字符串，与 Go `time.RFC3339Nano` 一致（整秒不带小数）。 */
function formatTime(value: Date): string {
  const iso = value.toISOString()
  if (iso.endsWith('.000Z')) return `${iso.slice(0, -5)}Z`
  return iso.replace(/0+Z$/, 'Z')
}

/** 摘要与版本，对应 Go `versionFor`：`sha256:<hex>` / `inventory-v<schema>-sha256-<hex>`。 */
function versionFor(schemaVersion: number, canonical: string): { digest: string; version: string } {
  const hex = createHash('sha256').update(canonical, 'utf8').digest('hex')
  return { digest: `sha256:${hex}`, version: `inventory-v${schemaVersion}-sha256-${hex}` }
}

/** 构造审计事件，对应 Go `configEvent`：digest/schemaVersion/revision 来自快照本身。 */
function configEvent(
  name: string,
  occurredAt: Date,
  oldVersion: string | null,
  newVersion: string | null,
  metadata: ConfigMetadata,
  result: string,
  errorCode: string | null,
  errorMessage: string | null
): ConfigAuditEvent {
  return {
    event: name,
    occurredAt: formatTime(occurredAt),
    oldVersion,
    newVersion,
    digest: metadata.digest,
    schemaVersion: metadata.schemaVersion,
    sourceRevision: metadata.source.revision ?? null,
    result,
    errorCode,
    errorMessage
  }
}
