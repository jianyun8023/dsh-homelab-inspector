import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Service, type Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-timer'
import type {
  AckAnomalyRequest,
  ConfigReadResult,
  ConfigSaveResult,
  ConfigValidateResult,
  Anomaly,
  ConfigMetadata,
  Edge,
  EnqueuedRun,
  Graph,
  HistoryRequest,
  HistoryResponse,
  Inventory,
  LogsReadRequest,
  LogsReadResult,
  MetricsReadRequest,
  MetricsReadResult,
  NodeDetail,
  ObservabilityContext,
  Overview,
  OverviewNode,
  OverviewProjection,
  ProjectionRequest,
  ProtectionDetail,
  ProtectionExecution,
  ProtectionExecutionRequest,
  ProtectionHistory,
  ProtectionJobRequest,
  ProtectionOverview,
  ProtectionRequest,
  ProtectionWindow,
  Run,
  RunRequest,
  RunStatusRequest,
  StorageDeviceDetail,
  StorageDeviceRequest,
  StorageDuration,
  StorageOverview,
  StorageReadRequest,
  StorageReadResult,
  StorageRequest,
  TargetRequest
} from '../types.js'
import type {
  CollectorEngineApi,
  EngineInventorySummary,
  EngineRunSummary,
  EngineSettings,
  EngineStatus
} from './contracts.js'
import { EngineUnavailableError } from './contracts.js'
import {
  ConfigError,
  configSource,
  defaultInventoryText,
  prepareWorkspace,
  readConfigText,
  saveConfigText,
  validateConfigText
} from './workspace.js'
import { SnapshotManager, type Snapshot } from './config-snapshot.js'
import { buildGraph } from './projection/graph.js'
import {
  buildHistoryWindow,
  buildNodeDetail,
  buildOverview,
  buildProjectionAt,
  presentAnomaly,
  presentRun
} from './projection/overview.js'
import {
  buildProtectionDetail,
  buildProtectionExecution,
  buildProtectionOverview
} from './projection/protection.js'
import { backupSources } from './sources/backups.js'
import { RunQueue, QueueError } from './runner.js'
import { executeScript } from './executor.js'
import { ObservabilityClient, ObservabilityError, observabilityStatus } from './sources/observability.js'
import {
  createCommandRunner,
  KubernetesSource,
  ProtectionCollector,
  ProxmoxSource,
  readReflectorMetadata,
  ScrutinySource
} from './sources/protection.js'
import { ScrutinyClient, ScrutinyError, scrutinyStatus } from './sources/scrutiny.js'
import { Store } from './store.js'

declare module '@deepseek-ai/cordis' {
  interface Context { nestwatchCollector: CollectorEngine }
}

const HISTORY_LIMIT_DEFAULT = 100
const HISTORY_LIMIT_MAX = 200
const HISTORY_WINDOW_MS = 365 * 24 * 60 * 60 * 1000
const HOURLY_MS = 60 * 60 * 1000
const RETENTION_MS = 24 * HOURLY_MS
/** 保护来源刷新周期独立于巡检调度。 */
export const PROTECTION_REFRESH_MS = 15 * 60 * 1000

/** 请求级错误：`code` 与旧 `/v1` 错误码保持一致，`status` 仅用于日志/测试。 */
export class EngineRequestError extends Error {
  constructor(readonly code: string, readonly status: number, message: string) {
    super(message)
    this.name = 'EngineRequestError'
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function optionalString(value: string | undefined | null): string | null {
  if (value == null) return null
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

/** 保留原始值（不 trim），只把 undefined/null/空串视为缺省；与 Go 的严格校验一致。 */
function rawOptional(value: string | undefined | null): string | null {
  if (value == null || value === '') return null
  return value
}

function parseRfc3339(value: string, code: string): Date {
  const parsed = new Date(value)
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) || Number.isNaN(parsed.getTime())) {
    throw new EngineRequestError(code, 400, `${code}：时间必须是 RFC3339`)
  }
  return parsed
}

function historyBucketSeconds(name: string, durationMs: number): number {
  if (name === '' || name === 'auto') {
    if (durationMs <= 48 * HOURLY_MS) return 3600
    if (durationMs <= 60 * 24 * HOURLY_MS) return 86400
    return 7 * 86400
  }
  if (name === '1h') return 3600
  if (name === '1d') return 86400
  if (name === '1w') return 7 * 86400
  throw new EngineRequestError('invalid_bucket', 400, 'bucket 必须是 auto、1h、1d 或 1w')
}

function protectionWindowOf(value: ProtectionWindow | undefined): ProtectionWindow {
  if (value === undefined) return '24h'
  if (value === '24h' || value === '7d' || value === '30d') return value
  throw new EngineRequestError('invalid_window', 400, 'window 必须是 24h、7d 或 30d')
}

function storageDurationOf(value: StorageDuration | undefined): StorageDuration {
  if (value === undefined) return 'week'
  if (value === 'week' || value === 'month' || value === 'year' || value === 'forever') return value
  throw new EngineRequestError('invalid_duration', 400, 'duration 必须是 week、month、year 或 forever')
}

function inventorySummaryOf(snapshot: Snapshot): EngineInventorySummary {
  const targets = new Set<string>()
  for (const binding of snapshot.inventory.checks ?? []) {
    for (const target of binding.targets ?? []) targets.add(target)
  }
  return {
    version: snapshot.metadata.version,
    digest: snapshot.metadata.digest,
    state: snapshot.metadata.state,
    nodes: (snapshot.inventory.nodes ?? []).length,
    targets: targets.size,
    modules: (snapshot.inventory.checks ?? []).length
  }
}

function runSummaryOf(run: Run): EngineRunSummary {
  return {
    id: run.id,
    status: run.status,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    error: run.error
  }
}

/**
 * NestWatch 采集引擎：inventory → 巡检脚本 → SQLite → 投影。
 *
 * 这是一个 Cordis Service（`ctx.nestwatchCollector`），生命周期跟随插件：
 * 加载时打开数据库、发布配置快照、启动调度与队列；卸载时停止调度、等待队列
 * 结束并关闭数据库。
 */
export class CollectorEngine extends Service implements CollectorEngineApi {
  static inject = ['timer', 'subprocess', 'credentials']

  private state: EngineStatus['state'] = 'starting'
  private error: string | null = null
  private store: Store | null = null
  private snapshots: SnapshotManager | null = null
  private queue: RunQueue | null = null
  private scrutiny: ScrutinyClient | null = null
  private observability: ObservabilityClient | null = null
  private protectionCollector: ProtectionCollector | null = null
  private readonly protectionAbort = new AbortController()
  private protectionRefresh: Promise<string | null> | null = null
  private protectionError: string | null = null
  private nextScheduledAt: string | null = null
  /** 启动后的有效路径：repoRoot/inventoryPath 指向可写 workspace。 */
  private runtime: EngineSettings

  constructor(ctx: Context, private readonly settings: EngineSettings) {
    super(ctx, 'nestwatchCollector')
    this.runtime = settings
    ctx.effect(() => {
      this.start()
      return () => this.stop()
    })
  }

  /* ---------------------------------------------------------------------- */
  /* 生命周期                                                                */
  /* ---------------------------------------------------------------------- */

  private start(): void {
    this.state = 'starting'
    try {
      fs.mkdirSync(this.settings.dataDir, { recursive: true })
      // 插件自带脚本同步到可写 workspace，用户 inventory 与生成的 conf 都在这里。
      prepareWorkspace(this.settings)
      this.runtime = {
        ...this.settings,
        repoRoot: this.settings.workspaceDir,
        inventoryPath: path.join(this.settings.workspaceDir, 'inventory.yaml')
      }
      const store = Store.open(this.runtime.databasePath)
      this.store = store
      const now = new Date()
      store.recoverInterrupted(now)
      store.applyRetention(now)

      const snapshots = new SnapshotManager(this.runtime.repoRoot, store)
      this.snapshots = snapshots
      const inventory = snapshots.current().inventory

      this.scrutiny = createScrutinyClient(this.runtime.repoRoot, inventory)
      this.observability = new ObservabilityClient(observabilityConfig())
      const run = createCommandRunner(this.ctx)
      const kubernetes = new KubernetesSource(run, (context, signal) => readReflectorMetadata(this.ctx, context, {}, signal))
      this.protectionCollector = new ProtectionCollector(store, () => snapshots.current().inventory, {
        ...backupSources(run),
        'proxmox-pbs': new ProxmoxSource(run),
        argocd: kubernetes,
        reflector: kubernetes,
        scrutiny: new ScrutinySource(this.scrutiny)
      })

      const queue = new RunQueue(store, snapshots, this.runtime.repoRoot, this.runtime.checkTimeoutMs, executeScript.bind(null, this.ctx))
      this.queue = queue
      queue.start()

      if (!this.settings.disableScheduler) {
        if (!store.hasRecentValidResult(new Date(now.getTime() - HOURLY_MS))) this.enqueueScheduled()
        this.scheduleHourly()
        this.ctx.interval(() => {
          try {
            store.applyRetention(new Date())
          } catch (error) {
            this.error = `保留策略执行失败：${messageOf(error)}`
          }
        }, RETENTION_MS)
      }
      if (!this.settings.disableProtectionRefresh) {
        this.ctx.interval(() => this.refreshProtection(), PROTECTION_REFRESH_MS)
        this.refreshProtection()
      }
      this.state = 'ready'
    } catch (error) {
      this.state = 'failed'
      this.error = messageOf(error)
      this.teardown()
    }
  }

  private async stop(): Promise<void> {
    // 定时器由 Cordis 随插件卸载。等所有可能写库的任务退出后才关闭 SQLite。
    this.nextScheduledAt = null
    this.protectionAbort.abort(new Error('engine disposed'))
    const queue = this.queue
    this.queue = null
    await Promise.all([queue?.close(), this.protectionRefresh])
    this.teardown()
    this.state = 'disabled'
  }

  private teardown(): void {
    const store = this.store
    this.protectionCollector = null
    this.store = null
    this.snapshots = null
    this.scrutiny = null
    this.observability = null
    if (store !== null) store.close()
  }

  private scheduleHourly(): void {
    const now = Date.now()
    const next = (Math.floor(now / HOURLY_MS) + 1) * HOURLY_MS
    this.nextScheduledAt = new Date(next).toISOString()
    this.ctx.timeout(() => {
      if (Date.now() >= next) this.enqueueScheduled()
      this.scheduleHourly()
    }, next - now)
  }

  /** 启动、周期与手动刷新共用同一任务，重复请求直接读取已有投影。 */
  private refreshProtection(): Promise<string | null> | null {
    const collector = this.protectionCollector
    if (collector === null || this.protectionRefresh !== null) return null
    const { signal } = this.protectionAbort
    this.protectionRefresh = collector.refresh(signal).then(
      () => {
        this.protectionError = null
        return null
      },
      (error: unknown) => {
        if (!signal.aborted) this.protectionError = `保护数据刷新不完整：${messageOf(error)}`
        return messageOf(error)
      }
    ).finally(() => { this.protectionRefresh = null })
    return this.protectionRefresh
  }

  private enqueueScheduled(): void {
    const queue = this.queue
    if (queue === null) return
    queue.enqueue({}, 'scheduled').catch((error: unknown) => {
      if (error instanceof QueueError && error.code === 'scheduled_duplicate') return
      this.error = `定时巡检入队失败：${messageOf(error)}`
    })
  }

  /* ---------------------------------------------------------------------- */
  /* 内部读取                                                                */
  /* ---------------------------------------------------------------------- */

  private requireReady(): { store: Store; snapshots: SnapshotManager } {
    if (this.state !== 'ready' || this.store === null || this.snapshots === null) {
      throw new EngineUnavailableError(
        'engine_unavailable',
        `采集引擎未就绪（${this.state}）：${this.error ?? '尚未完成初始化'}`
      )
    }
    return { store: this.store, snapshots: this.snapshots }
  }

  private snapshot(): Snapshot {
    return this.requireReady().snapshots.current()
  }

  private now(): Date {
    return new Date()
  }

  /* ---------------------------------------------------------------------- */
  /* 对外 API                                                                */
  /* ---------------------------------------------------------------------- */

  async engineStatus(): Promise<EngineStatus> {
    const snapshot = this.snapshots?.current() ?? null
    const store = this.store
    const lastRun = store === null ? null : store.latestRun()
    return {
      state: this.state,
      repoRoot: this.runtime.repoRoot,
      dataDir: this.runtime.dataDir,
      databasePath: this.runtime.databasePath,
      inventoryPath: this.runtime.inventoryPath,
      inventory: snapshot === null ? null : inventorySummaryOf(snapshot),
      lastRun: lastRun === null ? null : runSummaryOf(lastRun),
      nextScheduledAt: this.nextScheduledAt,
      error: this.error ?? this.protectionError
    }
  }

  /* ---------------------------------------------------------------------- */
  /* 可视化巡检配置                                                          */
  /* ---------------------------------------------------------------------- */

  /** 当前生效的 inventory 文本与版本（配置页加载用）。 */
  async configRead(): Promise<ConfigReadResult> {
    const snapshot = this.snapshot()
    return {
      yaml: readConfigText(this.settings),
      source: configSource(this.settings),
      version: snapshot.metadata.version,
      digest: snapshot.metadata.digest,
      inventoryPath: this.runtime.inventoryPath,
      workspacePath: this.runtime.workspaceDir
    }
  }

  /** 校验未落盘的配置，返回字段错误与将生成的 conf 预览。 */
  async configValidate(request: { yaml: string }): Promise<ConfigValidateResult> {
    const yaml = typeof request?.yaml === 'string' ? request.yaml : ''
    try {
      const result = validateConfigText(this.settings, yaml)
      const current = this.snapshot().metadata.digest
      return {
        ok: true,
        issues: [],
        version: result.version,
        digest: result.digest,
        changed: result.digest !== current,
        files: result.files,
        warnings: []
      }
    } catch (error) {
      return { ok: false, issues: [{ path: '', message: messageOf(error) }], version: null, digest: null, changed: false, files: [], warnings: [] }
    }
  }

  /** 校验、原子写入并热重载配置；无效配置不落盘。 */
  async configSave(request: { yaml: string }): Promise<ConfigSaveResult> {
    const yaml = typeof request?.yaml === 'string' ? request.yaml : ''
    try {
      const applied = saveConfigText(this.settings, yaml)
      const snapshot = this.snapshots?.reloadFromSource() ?? this.snapshot()
      return {
        saved: true,
        version: snapshot.metadata.version,
        digest: snapshot.metadata.digest,
        files: applied.files,
        warnings: snapshot.metadata.error ? [snapshot.metadata.error.message] : []
      }
    } catch (error) {
      throw new EngineRequestError(error instanceof ConfigError ? error.code : 'invalid_config', 400, messageOf(error))
    }
  }

  /** 恢复插件自带的默认 inventory。 */
  async configReset(): Promise<ConfigSaveResult> {
    this.requireReady()
    const template = defaultInventoryText(this.settings)
    if (template === null) throw new EngineRequestError('config_unavailable', 503, '找不到内置 inventory 模板')
    return this.configSave({ yaml: template })
  }

  async overview(): Promise<Overview> {
    const { store } = this.requireReady()
    const snapshot = this.snapshot()
    return buildOverview(store, snapshot.inventory, this.now(), snapshot.metadata)
  }

  async inventory(): Promise<Inventory> {
    const snapshot = this.snapshot()
    return { ...snapshot.inventory, config: snapshot.metadata }
  }

  async graph(): Promise<Graph> {
    const { store } = this.requireReady()
    const snapshot = this.snapshot()
    return buildGraph(store, snapshot.inventory, this.now(), snapshot.metadata)
  }

  async target(request: TargetRequest): Promise<NodeDetail> {
    const { store } = this.requireReady()
    const snapshot = this.snapshot()
    // Go 的节点路由不做 trim：' lab-pve ' 是未知节点，不能被静默接受。
    const id = rawOptional(request?.target)
    if (id === null) throw new EngineRequestError('invalid_target', 400, 'target 不能为空')
    const detail = buildNodeDetail(store, snapshot.inventory, id)
    if (detail === null) throw new EngineRequestError('node_not_found', 404, `节点不存在：${id}`)
    return { ...detail, grafanaExploreUrl: grafanaExploreUrl(process.env.NESTWATCH_GRAFANA_URL) }
  }

  async history(request: HistoryRequest = {}): Promise<HistoryResponse> {
    const { store } = this.requireReady()
    const snapshot = this.snapshot()
    return historyResponse(store, snapshot.inventory, this.now(), request)
  }

  async projection(request: ProjectionRequest): Promise<OverviewProjection> {
    const { store } = this.requireReady()
    const id = Number(request?.id)
    if (!Number.isInteger(id) || id < 1) throw new EngineRequestError('invalid_run_id', 400, 'run id 非法')
    const run = store.getRun(id)
    if (run === null) throw new EngineRequestError('run_not_found', 404, `run 不存在：${id}`)
    if (run.finishedAt === null) throw new EngineRequestError('run_not_finished', 409, `run 尚未完成：${id}`)
    return buildProjectionAt(store, snapshotInventory(this.snapshot()), new Date(run.finishedAt))
  }

  async run(request: RunRequest = {}): Promise<EnqueuedRun> {
    const { snapshots } = this.requireReady()
    const queue = this.queue
    if (queue === null) throw new EngineUnavailableError('engine_unavailable', '采集队列未启动')
    // 不做 trim/空串归一：Go ValidateRequest 会拒绝带前后空格的 module，
    // 空字符串应报 unknown module 而不是退化成全量巡检。
    const module = request?.module ?? null
    const target = request?.target ?? null
    try {
      return await queue.enqueue({ module, target }, 'manual')
    } catch (error) {
      if (error instanceof QueueError) throw queueError(error)
      throw error
    }
  }

  async runStatus(request: RunStatusRequest): Promise<Run> {
    const { store } = this.requireReady()
    const id = Number(request?.id)
    if (!Number.isInteger(id) || id < 1) throw new EngineRequestError('invalid_run_id', 400, 'run id 非法')
    const run = store.getRun(id)
    if (run === null) throw new EngineRequestError('run_not_found', 404, `run 不存在：${id}`)
    return presentRun(run)
  }

  async ackAnomaly(request: AckAnomalyRequest): Promise<Anomaly> {
    const { store } = this.requireReady()
    const id = Number(request?.id)
    if (!Number.isInteger(id) || id < 1) throw new EngineRequestError('invalid_anomaly_id', 400, 'anomaly id 非法')
    const now = this.now()
    let expiresAt: Date | null = null
    if (request.duration === '7d') expiresAt = new Date(now.getTime() + 7 * 24 * HOURLY_MS)
    else if (request.duration === '30d') expiresAt = new Date(now.getTime() + 30 * 24 * HOURLY_MS)
    else if (request.duration !== 'forever') {
      throw new EngineRequestError('invalid_duration', 400, 'duration 必须是 7d、30d 或 forever')
    }
    const found = store.ackAnomaly(id, expiresAt, request.note ?? null, now)
    return this.anomalyAfterAction(store, id, found)
  }

  async unackAnomaly(request: { id: number }): Promise<Anomaly> {
    const { store } = this.requireReady()
    const id = Number(request?.id)
    if (!Number.isInteger(id) || id < 1) throw new EngineRequestError('invalid_anomaly_id', 400, 'anomaly id 非法')
    return this.anomalyAfterAction(store, id, store.unackAnomaly(id))
  }

  private anomalyAfterAction(store: Store, id: number, found: boolean): Anomaly {
    const now = this.now()
    if (!found) {
      const current = store.getAnomaly(id)
      if (current === null) throw new EngineRequestError('anomaly_not_found', 404, `异常不存在：${id}`)
      throw new EngineRequestError('anomaly_closed', 409, `异常已关闭：${id}`)
    }
    const value = store.getAnomaly(id)
    if (value === null) throw new EngineRequestError('anomaly_not_found', 404, `异常不存在：${id}`)
    return presentAnomaly(value, now)
  }

  async observabilityContext(request: TargetRequest): Promise<ObservabilityContext> {
    const { store } = this.requireReady()
    const snapshot = this.snapshot()
    return observabilityContextOf(store, snapshot, this.now(), optionalString(request?.target))
  }

  async metricsRead(request: MetricsReadRequest): Promise<MetricsReadResult> {
    const snapshot = this.snapshot()
    assertRegisteredSelector(snapshot.inventory, request?.target, request?.selector, true)
    const client = this.observability
    if (client === null) throw new EngineUnavailableError('observability_unavailable', '可观测性客户端未配置')
    try {
      return await client.metricsRead(request)
    } catch (error) {
      throw observabilityError(error)
    }
  }

  async logsRead(request: LogsReadRequest): Promise<LogsReadResult> {
    const snapshot = this.snapshot()
    assertRegisteredSelector(snapshot.inventory, request?.target, request?.selector, false)
    const client = this.observability
    if (client === null) throw new EngineUnavailableError('observability_unavailable', '可观测性客户端未配置')
    try {
      return await client.logsRead(request)
    } catch (error) {
      throw observabilityError(error)
    }
  }

  async storage(request: StorageRequest = {}): Promise<StorageOverview> {
    this.requireReady()
    const client = this.requireScrutiny()
    const duration = storageDurationOf(request?.duration)
    try {
      return await client.overview(duration)
    } catch (error) {
      throw scrutinyError(error)
    }
  }

  async storageDevice(request: StorageDeviceRequest): Promise<StorageDeviceDetail> {
    this.requireReady()
    const client = this.requireScrutiny()
    const { source, id } = deviceIdentity(request)
    try {
      const detail = await client.device(source, id)
      if (detail === null) throw new EngineRequestError('device_not_found', 404, `磁盘不存在：${source}/${id}`)
      return detail
    } catch (error) {
      throw scrutinyError(error)
    }
  }

  async storageRead(request: StorageReadRequest): Promise<StorageReadResult> {
    this.requireReady()
    const client = this.requireScrutiny()
    const { source, id } = deviceIdentity(request)
    try {
      return await client.read({ ...request, source, id })
    } catch (error) {
      throw scrutinyError(error)
    }
  }

  async protection(request: ProtectionRequest = {}): Promise<ProtectionOverview> {
    const { store } = this.requireReady()
    const snapshot = this.snapshot()
    const window = protectionWindowOf(request?.window)
    const refreshError = request?.refresh === true ? await this.refreshProtection() : null
    const overview = buildProtectionOverview(store, snapshot.inventory, this.now(), window)
    return refreshError === null ? overview : { ...overview, refreshError }
  }

  async protectionJob(request: ProtectionJobRequest): Promise<ProtectionDetail> {
    const { store } = this.requireReady()
    const snapshot = this.snapshot()
    // 详情在来源不可用时仍可用：受影响 job 投影为 unknown 并保留来源错误。
    if (request?.refresh === true) await this.refreshProtection()
    const jobId = optionalString(request?.jobId)
    if (jobId === null) throw new EngineRequestError('invalid_protection_job', 400, 'jobId 不能为空')
    const detail = buildProtectionDetail(store, snapshot.inventory, jobId, this.now(), protectionWindowOf(request?.window))
    if (detail === null) throw new EngineRequestError('protection_job_not_found', 404, `保护任务不存在：${jobId}`)
    return detail
  }

  async protectionHistory(request: ProtectionJobRequest): Promise<ProtectionHistory> {
    const detail = await this.protectionJob(request)
    return {
      totalCount: detail.totalCount,
      returnedCount: detail.returnedCount,
      truncated: detail.truncated,
      executions: detail.executions
    }
  }

  async protectionExecution(request: ProtectionExecutionRequest): Promise<ProtectionExecution> {
    const { store } = this.requireReady()
    const executionId = optionalString(request?.executionId)
    if (executionId === null) throw new EngineRequestError('invalid_protection_execution', 400, 'executionId 不能为空')
    const value = buildProtectionExecution(store, executionId)
    if (value === null) throw new EngineRequestError('protection_execution_not_found', 404, `执行记录不存在：${executionId}`)
    return value
  }

  private requireScrutiny(): ScrutinyClient {
    if (this.scrutiny === null) {
      throw new EngineUnavailableError('storage_unavailable', 'Scrutiny 数据源未配置或绑定无效')
    }
    return this.scrutiny
  }
}

/* -------------------------------------------------------------------------- */
/* 共享查询实现（引擎方法与对拍入口共用）                                       */
/* -------------------------------------------------------------------------- */

function snapshotInventory(snapshot: Snapshot): Inventory {
  return snapshot.inventory
}

function historyResponse(store: Store, inventory: Inventory, now: Date, request: HistoryRequest): HistoryResponse {
  const module = rawOptional(request.module)
  const target = rawOptional(request.target)
  if (module !== null && !(inventory.checks ?? []).some((binding) => binding.module === module)) {
    throw new EngineRequestError('invalid_module', 400, `未知模块：${module}`)
  }
  if (target !== null) {
    const bound = (inventory.checks ?? []).some(
      (binding) => (module === null || binding.module === module) && (binding.targets ?? []).includes(target)
    )
    if (!bound) throw new EngineRequestError('invalid_target', 400, 'target 未绑定到请求的模块')
  }

  const endRaw = request.end ?? request.until
  let end = now
  if (endRaw != null && endRaw !== '') {
    const parsed = parseRfc3339(endRaw, 'invalid_end')
    if (parsed.getTime() > now.getTime()) throw new EngineRequestError('invalid_end', 400, 'end 不能在未来')
    end = parsed
  }
  let since = new Date(end.getTime() - HISTORY_WINDOW_MS)
  const sinceRaw = request.since ?? request.start
  if (sinceRaw != null && sinceRaw !== '') {
    const parsed = parseRfc3339(sinceRaw, 'invalid_since')
    if (parsed.getTime() > now.getTime()) throw new EngineRequestError('invalid_since', 400, 'since 不能在未来')
    if (parsed.getTime() > since.getTime()) since = parsed
  }
  if (since.getTime() >= end.getTime()) throw new EngineRequestError('invalid_range', 400, 'start 必须早于 end')

  const limit = request.limit ?? HISTORY_LIMIT_DEFAULT
  if (!Number.isInteger(limit) || limit < 1 || limit > HISTORY_LIMIT_MAX) {
    throw new EngineRequestError('invalid_limit', 400, `limit 必须在 1..${HISTORY_LIMIT_MAX}`)
  }
  const bucketName = request.bucket ?? request.granularity ?? ''
  const bucketSeconds = historyBucketSeconds(bucketName, end.getTime() - since.getTime())
  return buildHistoryWindow(store, module, target, since, end, bucketSeconds, limit)
}

function observabilityContextOf(
  store: Store,
  snapshot: Snapshot,
  now: Date,
  targetId: string | null
): ObservabilityContext {
  if (targetId === null) throw new EngineRequestError('invalid_target', 400, 'target 不能为空')
  const inventory = snapshot.inventory
  if (!(inventory.nodes ?? []).some((node) => node.id === targetId)) {
    throw new EngineRequestError('invalid_target', 400, `未知目标：${targetId}`)
  }
  const overview = buildOverview(store, inventory, now, snapshot.metadata)
  const detail = buildNodeDetail(store, inventory, targetId)
  if (detail === null) throw new EngineRequestError('node_not_found', 404, `节点不存在：${targetId}`)
  const target = (overview.nodes ?? []).find((node) => node.id === targetId)
  if (target === undefined) throw new EngineRequestError('node_not_found', 404, `节点不存在：${targetId}`)

  const neighbors: ObservabilityContext['neighbors'] = []
  const index = new Map<string, number>()
  for (const edge of inventory.edges ?? []) {
    const neighborId = edge.from === targetId ? edge.to : edge.to === targetId ? edge.from : ''
    if (neighborId === '') continue
    let position = index.get(neighborId)
    if (position === undefined) {
      const node = (overview.nodes ?? []).find((candidate) => candidate.id === neighborId)
      if (node === undefined) continue
      position = neighbors.length
      index.set(neighborId, position)
      neighbors.push({ node, edges: [] })
    }
    neighbors[position].edges.push(edge)
  }

  const anomalies = (overview.anomalies ?? []).filter((anomaly) => anomaly.target === targetId)
  const site = (inventory.sites ?? []).find((candidate) => candidate.id === target.site) ?? null
  const observability = (target as OverviewNode).observability
  return {
    generatedAt: overview.generatedAt,
    target: { ...target, latest: detail.latest },
    site,
    anomalies,
    neighbors,
    sources: {
      prometheus: mappingOf(observability?.prometheus?.selectors),
      loki: mappingOf(observability?.loki?.selectors)
    }
  }
}

function mappingOf(selectors: Record<string, string>[] | undefined): { configured: boolean; selectors: Record<string, string>[] } {
  const copied = (selectors ?? []).map((selector) => ({ ...selector }))
  return { configured: copied.length > 0, selectors: copied }
}

/** 与 Go `registeredSelector` 一致：target 必须是 inventory 节点，selector 必须精确登记。 */
function assertRegisteredSelector(
  inventory: Inventory,
  target: string | undefined,
  selector: Record<string, string> | undefined,
  prometheus: boolean
): void {
  const node = (inventory.nodes ?? []).find((candidate) => candidate.id === target)
  if (node === undefined || selector == null || Object.keys(selector).length === 0) {
    throw new EngineRequestError('invalid_observability_selector', 400, `selector 未登记到目标：${target ?? ''}`)
  }
  const registered = (prometheus ? node.observability?.prometheus?.selectors : node.observability?.loki?.selectors) ?? []
  const matched = registered.some((candidate) => {
    const keys = Object.keys(candidate)
    if (keys.length !== Object.keys(selector).length) return false
    return keys.every((key) => selector[key] === candidate[key])
  })
  if (!matched) {
    throw new EngineRequestError('invalid_observability_selector', 400, `selector 未登记到目标：${target ?? ''}`)
  }
}

function queueError(error: QueueError): EngineRequestError {
  switch (error.code) {
    case 'queue_closed': return new EngineRequestError('collector_stopping', 503, error.message)
    case 'config_degraded': return new EngineRequestError('config_degraded', 503, error.message)
    case 'invalid_run_request': return new EngineRequestError('invalid_run_request', 400, error.message)
    case 'scheduled_duplicate': return new EngineRequestError('scheduled_duplicate', 409, error.message)
    default: return new EngineRequestError(error.code, 500, error.message)
  }
}

function scrutinyError(error: unknown): Error {
  if (error instanceof ScrutinyError) return new EngineRequestError(error.code, scrutinyStatus(error.code), error.message)
  return error instanceof Error ? error : new Error(String(error))
}

function observabilityError(error: unknown): Error {
  if (error instanceof ObservabilityError) {
    return new EngineRequestError(error.kind, observabilityStatus(error.kind), error.message)
  }
  return error instanceof Error ? error : new Error(String(error))
}

function deviceIdentity(request: StorageDeviceRequest): { source: string; id: string } {
  const source = optionalString(request?.source)
  const id = optionalString(request?.id)
  if (source === null || id === null || source.includes('/') || id.includes('/')) {
    throw new EngineRequestError('invalid_device', 400, '存储设备路径非法')
  }
  return { source, id }
}

/* -------------------------------------------------------------------------- */
/* 来源构造                                                                    */
/* -------------------------------------------------------------------------- */

/** Grafana 根地址只接受 http(s)；未配置或格式不符时不提供跳转，不猜测地址。 */
export function grafanaExploreUrl(value: string | undefined): string | null {
  const raw = value?.trim()
  if (!raw) return null
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  url.pathname = url.pathname.replace(/\/*$/, '') + '/explore'
  url.search = ''
  url.hash = ''
  return url.toString()
}

function observabilityConfig() {
  const env = process.env
  return {
    prometheusUrl: env.NESTWATCH_PROMETHEUS_URL,
    prometheusBearerToken: env.NESTWATCH_PROMETHEUS_BEARER_TOKEN,
    lokiUrl: env.NESTWATCH_LOKI_URL,
    lokiBearerToken: env.NESTWATCH_LOKI_BEARER_TOKEN,
    lokiTenantId: env.NESTWATCH_LOKI_TENANT_ID
  }
}

/** 与 Go `cmd/collector` 的 resolveScrutinyBinding 一致：按 protection job 的
 * scrutiny target 找到覆盖它们的 check binding；缺失时 storage 降级为 503。 */
function createScrutinyClient(repoRoot: string, inventory: Inventory): ScrutinyClient | null {
  const targets = new Set<string>()
  for (const job of inventory.protectionJobs ?? []) {
    if (job.provider === 'scrutiny' && job.target !== '') targets.add(job.target)
  }
  if (targets.size === 0) return null
  for (const binding of inventory.checks ?? []) {
    const covered = new Set(binding.targets ?? [])
    let matches = true
    for (const target of targets) {
      if (!covered.has(target)) {
        matches = false
        break
      }
    }
    if (!matches) continue
    try {
      return new ScrutinyClient(repoRoot, { module: binding.module, conf: binding.conf, targets: binding.targets })
    } catch {
      return null
    }
  }
  return null
}

/* -------------------------------------------------------------------------- */
/* 对拍入口（scripts/collector-parity.js 使用）                                */
/* -------------------------------------------------------------------------- */

export interface ParitySettings {
  repoRoot: string
  dataDir: string
  databasePath: string
  inventoryPath: string
  runId: number
  modules: string[]
  endpointKeys: string[]
}

export interface ParitySnapshot {
  endpoints: Record<string, { status: number; body: unknown }>
  rows: {
    runs: unknown[]
    moduleResults: unknown[]
    targetResults: unknown[]
    checkResults: unknown[]
    anomalyOccurrences: unknown[]
  }
}

/**
 * 读取 Go 采集器写出的数据库与 golden 端点，按同一批 key 输出 TS 侧结果。
 * 只读：不启动队列、不写库（SnapshotManager 在配置未变化时不会发布新快照）。
 */
export async function collectParitySnapshot(settings: ParitySettings): Promise<ParitySnapshot> {
  const store = Store.open(settings.databasePath)
  try {
    const snapshots = new SnapshotManager(settings.repoRoot, store)
    const snapshot = snapshots.current()
    const now = new Date()
    const endpoints: ParitySnapshot['endpoints'] = {}
    for (const key of settings.endpointKeys) {
      endpoints[key] = parityEndpoint(store, snapshot, now, key)
    }
    return { endpoints, rows: parityRows(settings.databasePath) }
  } finally {
    store.close()
  }
}

function parityEndpoint(
  store: Store,
  snapshot: Snapshot,
  now: Date,
  key: string
): { status: number; body: unknown } {
  const [path, rawQuery = ''] = key.split('?')
  const query = new URLSearchParams(rawQuery)
  try {
    if (path === 'health') return { status: 200, body: { ok: true } }
    if (path === 'inventory') return { status: 200, body: { ...snapshot.inventory, config: snapshot.metadata } }
    if (path === 'overview') return { status: 200, body: buildOverview(store, snapshot.inventory, now, snapshot.metadata) }
    if (path === 'graph') return { status: 200, body: buildGraph(store, snapshot.inventory, now, snapshot.metadata) }
    if (path.startsWith('node:')) {
      const detail = buildNodeDetail(store, snapshot.inventory, path.slice('node:'.length))
      return detail === null ? { status: 404, body: { error: 'node_not_found' } } : { status: 200, body: detail }
    }
    if (path === 'history') {
      const request: HistoryRequest = {
        module: query.get('module') ?? undefined,
        target: query.get('target') ?? undefined,
        since: query.get('since') ?? query.get('start') ?? undefined,
        end: query.get('end') ?? query.get('until') ?? undefined,
        bucket: (query.get('bucket') ?? query.get('granularity') ?? undefined) as HistoryRequest['bucket'],
        limit: query.get('limit') === null ? undefined : Number(query.get('limit'))
      }
      return { status: 200, body: historyResponse(store, snapshot.inventory, now, request) }
    }
    if (path.startsWith('projection:')) {
      const id = Number(path.slice('projection:'.length))
      const run = store.getRun(id)
      if (run === null || run.finishedAt === null) return { status: 409, body: { error: 'run_not_finished' } }
      return { status: 200, body: buildProjectionAt(store, snapshot.inventory, new Date(run.finishedAt)) }
    }
    if (path.startsWith('run:')) {
      const run = store.getRun(Number(path.slice('run:'.length)))
      return run === null ? { status: 404, body: { error: 'run_not_found' } } : { status: 200, body: presentRun(run) }
    }
    if (path === 'observability/context') {
      return { status: 200, body: observabilityContextOf(store, snapshot, now, query.get('target')) }
    }
    return { status: 404, body: { error: 'not_found', key } }
  } catch (error) {
    if (error instanceof EngineRequestError) return { status: error.status, body: { error: error.code, message: error.message } }
    return { status: 500, body: { error: 'internal_error', message: messageOf(error) } }
  }
}

function parityRows(databasePath: string): ParitySnapshot['rows'] {
  const db = new DatabaseSync(databasePath, { readOnly: true })
  try {
    const runs = db.prepare(
      'SELECT id,source,requested_module,requested_target,status,queued_at,config_version,started_at,finished_at,error,valid FROM runs ORDER BY id'
    ).all().map((row) => ({
      id: Number(row.id),
      source: String(row.source),
      requestedModule: row.requested_module === null ? null : String(row.requested_module),
      requestedTarget: row.requested_target === null ? null : String(row.requested_target),
      status: String(row.status),
      queuedAt: String(row.queued_at),
      configVersion: String(row.config_version),
      startedAt: row.started_at === null ? null : String(row.started_at),
      finishedAt: row.finished_at === null ? null : String(row.finished_at),
      error: row.error === null ? null : String(row.error),
      valid: Number(row.valid) === 1
    }))
    const moduleResults = db.prepare(
      'SELECT run_id,module,status,error,exit_code,observed_at,raw_output,valid FROM module_results ORDER BY run_id,module'
    ).all().map((row) => ({
      runId: Number(row.run_id),
      module: String(row.module),
      status: String(row.status),
      error: row.error === null ? null : String(row.error),
      exitCode: Number(row.exit_code),
      observedAt: String(row.observed_at),
      rawOutput: row.raw_output === null ? null : String(row.raw_output),
      valid: Number(row.valid) === 1
    }))
    const targetResults = db.prepare(
      'SELECT run_id,module,target,status,error,observed_at FROM target_results ORDER BY run_id,module,target'
    ).all().map((row) => ({
      runId: Number(row.run_id),
      module: String(row.module),
      target: String(row.target),
      status: String(row.status),
      error: row.error === null ? null : String(row.error),
      observedAt: String(row.observed_at)
    }))
    const checkResults = db.prepare(
      'SELECT run_id,module,target,check_id,status,label,message FROM check_results ORDER BY run_id,module,target,check_id'
    ).all().map((row) => ({
      runId: Number(row.run_id),
      module: String(row.module),
      target: String(row.target),
      checkId: String(row.check_id),
      status: String(row.status),
      label: String(row.label),
      message: String(row.message)
    }))
    const anomalyOccurrences = db.prepare(
      'SELECT id,module,target,check_id,opened_at,closed_at,last_status,last_run_id,acknowledged_at,ack_expires_at,ack_note FROM anomaly_occurrences ORDER BY id'
    ).all().map((row) => ({
      id: Number(row.id),
      module: String(row.module),
      target: String(row.target),
      checkId: String(row.check_id),
      openedAt: String(row.opened_at),
      closedAt: row.closed_at === null ? null : String(row.closed_at),
      lastStatus: String(row.last_status),
      lastRunId: Number(row.last_run_id),
      acknowledgedAt: row.acknowledged_at === null ? null : String(row.acknowledged_at),
      ackExpiresAt: row.ack_expires_at === null ? null : String(row.ack_expires_at),
      ackNote: row.ack_note === null ? null : String(row.ack_note)
    }))
    return { runs, moduleResults, targetResults, checkResults, anomalyOccurrences }
  } finally {
    db.close()
  }
}
