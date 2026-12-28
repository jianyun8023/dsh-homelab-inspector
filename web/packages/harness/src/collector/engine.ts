import fs from 'node:fs'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { Service, type Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-timer'
import type {
  AckAnomalyRequest,
  ConfigDraftRequest,
  ConfigDraftResult,
  ConfigHistoryRequest,
  ConfigHistoryResult,
  ConfigReadResult,
  ConfigSaveRequest,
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
  validateConfigText,
  withRunWorkspace
} from './workspace.js'
import { ConfigSnapshotError, SnapshotManager, type Snapshot } from './config-snapshot.js'
import { reviewConfig } from './config-review.js'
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
import { protectionSources } from '../registry/sources.js'
import { RunQueue, QueueError } from './runner.js'
import { executeScript } from './executor.js'
import { ObservabilityClient, ObservabilityError, observabilityStatus } from './sources/observability.js'
import { inspectionRuntime, providerForms } from '../registry/runtime.js'
import { COMPONENTS } from '../registry/components.js'
import { ProtectionCollector } from './sources/protection.js'
import { createCommandRunner } from './sources/protection-command.js'
import { readReflectorMetadata } from './sources/reflector.js'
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

/** 原文与语义版本分开，注释和换行变化也不能被旧草稿覆盖。 */
function sourceDigest(text: string): string {
  return 'sha256:' + createHash('sha256').update(text, 'utf8').digest('hex')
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
  static inject = ['std:timer', 'subprocess', 'credentials']

  private state: EngineStatus['state'] = 'starting'
  private error: string | null = null
  private store: Store | null = null
  private snapshots: SnapshotManager | null = null
  private queue: RunQueue | null = null
  private scrutiny: ScrutinyClient | null = null
  private observability: ObservabilityClient | null = null
  private dataSources = { prometheus: false, loki: false }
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
      try {
        prepareWorkspace(this.settings)
      } catch (error) {
        // 由 SnapshotManager 重新严格校验源与派生清单，并在无效时验证库中快照。
        if (!(error instanceof ConfigError && error.code === 'config_invalid')) throw error
      }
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
      const snapshot = snapshots.current()
      if (snapshot.metadata.state === 'active') this.bindSources(this.prepareSources(store, snapshot.inventory))
      const config = observabilityConfig()
      this.dataSources = { prometheus: Boolean(config.prometheusUrl?.trim()), loki: Boolean(config.lokiUrl?.trim()) }
      this.observability = new ObservabilityClient(config)

      const queue = new RunQueue(store, snapshots, withRunWorkspace.bind(null, this.settings),
        this.runtime.checkTimeoutMs, executeScript.bind(null, this.ctx))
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

  private prepareSources(store: Store, inventory: Inventory) {
    const scrutiny = createScrutinyClient(this.runtime.repoRoot, inventory)
    const protectionCollector = new ProtectionCollector(store, inventory, protectionSources({
      run: createCommandRunner(this.ctx),
      readReflectorMetadata: (context, signal) => readReflectorMetadata(this.ctx, context, {}, signal),
      scrutiny
    }))
    return { scrutiny, protectionCollector }
  }

  /** 只有 SQLite 发布成功后才切换来源。降级时禁止发起新查询。 */
  private bindSources(next: { scrutiny: ScrutinyClient | null; protectionCollector: ProtectionCollector } | null): void {
    this.scrutiny = next?.scrutiny ?? null
    this.protectionCollector = next?.protectionCollector ?? null
    this.protectionError = null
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
    if (queue === null || this.snapshots?.current().metadata.state !== 'active') return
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
      error: this.error ?? snapshot?.metadata.error?.message ?? this.protectionError
    }
  }

  /* ---------------------------------------------------------------------- */
  /* 可视化巡检配置                                                          */
  /* ---------------------------------------------------------------------- */

  /** 原文来自工作区；运行版本与降级状态来自已发布的快照。 */
  async configRead(): Promise<ConfigReadResult> {
    const { metadata } = this.snapshot()
    const yaml = readConfigText(this.settings)
    return {
      providerForms: providerForms(),
      capabilities: COMPONENTS.map(({ id }) => ({ id, inspection: inspectionRuntime(id) !== null })),
      dataSources: { ...this.dataSources },
      yaml,
      source: configSource(this.settings),
      sourceDigest: sourceDigest(yaml),
      version: metadata.version,
      digest: metadata.digest,
      state: metadata.state,
      error: metadata.error,
      inventoryPath: this.runtime.inventoryPath,
      workspacePath: this.runtime.workspaceDir
    }
  }

  async configValidate(request: { yaml: string }): Promise<ConfigValidateResult> {
    return this.previewConfig(typeof request?.yaml === 'string' ? request.yaml : '', this.snapshot(), readConfigText(this.settings))
  }

  private previewConfig(yaml: string, current: Snapshot, source: string): ConfigValidateResult {
    const base = {
      baseVersion: current.metadata.version,
      baseSourceDigest: sourceDigest(source),
      textChanged: yaml !== source
    }
    const invalid = {
      ...base, ok: false, changed: false, version: null, digest: null, files: [], impact: null, reviewKeys: [], warnings: []
    }
    try {
      const { parsed, issues, impact, reviewKeys, warnings } = reviewConfig(this.runtime.repoRoot, yaml, current.inventory, source)
      if (!parsed || issues.length > 0) return { ...invalid, issues }
      const preview = validateConfigText(this.settings, yaml, parsed)
      return {
        ...base, ...preview, ok: true, issues, impact, reviewKeys, warnings,
        changed: current.metadata.state !== 'active' || preview.digest !== current.metadata.digest
      }
    } catch (error) {
      return { ...invalid, issues: [{ code: 'invalid_config', path: '', message: messageOf(error) }] }
    }
  }

  /** 同步核对原文基线、最终草稿和确认项，模板与历史也只走这条写入路径。 */
  async configSave(request: ConfigSaveRequest): Promise<ConfigSaveResult> {
    const { store, snapshots } = this.requireReady()
    if (typeof request?.yaml !== 'string' || !request.baseVersion || !request.baseSourceDigest ||
        !Array.isArray(request.acknowledged) || !request.acknowledged.every(key => typeof key === 'string')) {
      throw new EngineRequestError('invalid_config', 400, '缺少配置基线或确认项，请重新打开面板')
    }
    const current = snapshots.current()
    const source = readConfigText(this.settings)
    if (current.metadata.version !== request.baseVersion || sourceDigest(source) !== request.baseSourceDigest) {
      throw new EngineRequestError('base_changed', 409, '工作区原文或运行版本已改变，请保留草稿并重新核对')
    }
    const { yaml, acknowledged } = request
    const review = this.previewConfig(yaml, current, source)
    if (!review.ok || !review.digest) {
      throw new EngineRequestError('invalid_config', 400, review.issues.map(issue => issue.message).join('、') || '配置无效')
    }
    if (review.reviewKeys.some(key => !acknowledged.includes(key))) {
      throw new EngineRequestError('review_required', 409, '请核对并确认本次变更影响')
    }
    if (!review.changed && !review.textChanged) {
      return { saved: false, version: current.metadata.version, digest: review.digest, sourceDigest: review.baseSourceDigest,
        files: [], warnings: ['配置没有变化'] }
    }
    try {
      const applied = saveConfigText(this.settings, yaml, () => {
        const sources = snapshots.publishWorkspace(inventory => this.prepareSources(store, inventory))
        this.bindSources(sources)
      }, { digest: review.digest, files: review.files })
      return { ...applied, saved: true, sourceDigest: sourceDigest(yaml), warnings: review.warnings }
    } catch (error) {
      if (error instanceof ConfigError && error.code === 'recovery_required') {
        this.bindSources(null)
        const reason = `工作区未能恢复，已暂停采集。最后可用版本 ${current.metadata.version}`
        try {
          snapshots.markDegraded(error.code, reason)
        } catch (auditError) {
          throw new EngineRequestError(error.code, 500, `${reason}。降级记录失败：${messageOf(auditError)}。${error.message}`)
        }
        throw new EngineRequestError(error.code, 500, `${reason}。${error.message}`)
      }
      throw new EngineRequestError('config_apply_failed', 500, `应用失败，仍使用版本 ${current.metadata.version}：${messageOf(error)}`)
    }
  }

  async configHistory(request: ConfigHistoryRequest = {}): Promise<ConfigHistoryResult> {
    const { store } = this.requireReady()
    const limit = request?.limit ?? 20
    const before = request?.beforeSequence ?? null
    if (!Number.isInteger(limit) || limit < 1 || limit > 100 ||
        (before !== null && (!Number.isSafeInteger(before) || before < 1))) {
      throw new EngineRequestError('invalid_page', 400, '历史分页参数无效')
    }
    const entries = store.publishedConfigs(before, limit + 1)
    const more = entries.length > limit
    if (more) entries.pop()
    return { entries, nextBeforeSequence: more ? entries[limit - 1].sequence : null }
  }

  async configDraft(request: ConfigDraftRequest): Promise<ConfigDraftResult> {
    const { snapshots } = this.requireReady()
    if (request?.kind === 'template') {
      const yaml = defaultInventoryText(this.settings)
      if (yaml === null) throw new EngineRequestError('config_unavailable', 503, '找不到内置 inventory 模板')
      return { kind: 'template', yaml, version: null, warnings: ['模板将替换整份草稿，应用前请检查全部目标'] }
    }
    if (request?.kind !== 'version' || typeof request.version !== 'string' || !request.version) {
      throw new EngineRequestError('invalid_config', 400, '请选择有效的历史版本或插件示例')
    }
    try {
      const yaml = snapshots.historyDraft(request.version)
      return { kind: 'version', yaml, version: request.version, warnings: ['历史仅保留声明，原文注释、格式和键序无法恢复'] }
    } catch (error) {
      const code = error instanceof ConfigSnapshotError ? error.code : 'snapshot_invalid'
      throw new EngineRequestError(code, code === 'snapshot_unavailable' ? 404 : 400, messageOf(error))
    }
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
    this.requireReady()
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
/* 共享查询实现                                                                                                      */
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
  // inventory 校验保证遥测任务的 target 都是声明了 scrutiny 组件的服务，因此都在该组件的绑定里。
  const binding = (inventory.checks ?? []).find((candidate) => candidate.module === 'scrutiny')
  if (binding === undefined) return null
  return new ScrutinyClient(repoRoot, { module: binding.module, conf: binding.conf, targets: binding.targets })
}
