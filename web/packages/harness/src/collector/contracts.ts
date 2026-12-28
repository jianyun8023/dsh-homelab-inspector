import type {
  AckAnomalyRequest,
  Anomaly,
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
  OverviewProjection,
  ProjectionRequest,
  ProtectionDetail,
  ProtectionExecution,
  ProtectionExecutionRequest,
  ProtectionHistory,
  ProtectionJobRequest,
  ProtectionOverview,
  ProtectionRequest,
  Run,
  RunRequest,
  RunStatusRequest,
  StorageDeviceDetail,
  StorageDeviceRequest,
  StorageOverview,
  StorageReadRequest,
  StorageReadResult,
  StorageRequest,
  TargetRequest,
  ConfigReadResult,
  ConfigSaveRequest,
  ConfigDraftRequest,
  ConfigDraftResult,
  ConfigHistoryRequest,
  ConfigHistoryResult,
  ConfigValidateResult,
  ConfigSaveResult
} from '../types.js'

/** 已解析的引擎路径与运行参数，见 `config.ts`。 */
export interface EngineSettings {
  /** 初始化时为 inventory 模板目录，运行时为可写工作区。 */
  repoRoot: string
  /** 可写工作区：脚本、用户 inventory 与生成的 conf 都落在这里。 */
  workspaceDir: string
  /** 插件包内 resources 目录，唯一的巡检脚本来源。 */
  bundledRoot: string
  dataDir: string
  databasePath: string
  inventoryPath: string
  checkTimeoutMs: number
  disableScheduler: boolean
  /** 关闭后台保护来源刷新（测试/离线验收），不影响手动 run。 */
  disableProtectionRefresh: boolean
}

/** 插件配置里与引擎相关的原始字段。 */
export interface EngineConfigInput {
  repoRoot?: string
  dataDir?: string
  inventoryPath?: string
  checkTimeoutSeconds?: number
  disableScheduler?: boolean
  disableProtectionRefresh?: boolean
}

export interface EngineInventorySummary {
  version: string
  digest: string
  /** active 表示当前配置有效；degraded 表示正在使用 last-known-good。 */
  state: string
  nodes: number
  targets: number
  modules: number
}

export interface EngineRunSummary {
  id: number
  status: 'queued' | 'running' | 'finished' | 'failed'
  startedAt: string | null
  finishedAt: string | null
  error: string | null
}

/**
 * 引擎只读诊断：设置页与测试用它替代原来的“测试已保存连接”。
 * 所有字段都来自实际启动状态，不得用默认值伪装就绪。
 */
export interface EngineStatus {
  state: 'disabled' | 'starting' | 'ready' | 'failed'
  repoRoot: string
  dataDir: string
  databasePath: string
  inventoryPath: string
  inventory: EngineInventorySummary | null
  lastRun: EngineRunSummary | null
  nextScheduledAt: string | null
  error: string | null
}

/**
 * 插件内采集引擎对外暴露的能力，与 Typert Remote 一一对应。
 * 网关按 Remote 方法名委托，客户端契约保持不变。
 */
export interface CollectorEngineApi {
  engineStatus(): Promise<EngineStatus>
  overview(signal?: AbortSignal): Promise<Overview>
  inventory(signal?: AbortSignal): Promise<Inventory>
  graph(signal?: AbortSignal): Promise<Graph>
  observabilityContext(request: TargetRequest, signal?: AbortSignal): Promise<ObservabilityContext>
  metricsRead(request: MetricsReadRequest, signal?: AbortSignal): Promise<MetricsReadResult>
  logsRead(request: LogsReadRequest, signal?: AbortSignal): Promise<LogsReadResult>
  target(request: TargetRequest, signal?: AbortSignal): Promise<NodeDetail>
  history(request: HistoryRequest, signal?: AbortSignal): Promise<HistoryResponse>
  storage(request: StorageRequest, signal?: AbortSignal): Promise<StorageOverview>
  storageDevice(request: StorageDeviceRequest, signal?: AbortSignal): Promise<StorageDeviceDetail>
  storageRead(request: StorageReadRequest, signal?: AbortSignal): Promise<StorageReadResult>
  protection(request: ProtectionRequest, signal?: AbortSignal): Promise<ProtectionOverview>
  protectionJob(request: ProtectionJobRequest, signal?: AbortSignal): Promise<ProtectionDetail>
  protectionHistory(request: ProtectionJobRequest, signal?: AbortSignal): Promise<ProtectionHistory>
  protectionExecution(request: ProtectionExecutionRequest, signal?: AbortSignal): Promise<ProtectionExecution>
  run(request: RunRequest, signal?: AbortSignal): Promise<EnqueuedRun>
  runStatus(request: RunStatusRequest, signal?: AbortSignal): Promise<Run>
  projection(request: ProjectionRequest, signal?: AbortSignal): Promise<OverviewProjection>
  ackAnomaly(request: AckAnomalyRequest, signal?: AbortSignal): Promise<Anomaly>
  unackAnomaly(request: { id: number }, signal?: AbortSignal): Promise<Anomaly>
  configRead(signal?: AbortSignal): Promise<ConfigReadResult>
  configValidate(request: { yaml: string }, signal?: AbortSignal): Promise<ConfigValidateResult>
  configSave(request: ConfigSaveRequest, signal?: AbortSignal): Promise<ConfigSaveResult>
  configHistory(request: ConfigHistoryRequest, signal?: AbortSignal): Promise<ConfigHistoryResult>
  configDraft(request: ConfigDraftRequest, signal?: AbortSignal): Promise<ConfigDraftResult>
}

/** 引擎尚未就绪或某个阶段尚未接线时的显式错误，避免静默返回空数据。 */
export class EngineUnavailableError extends Error {
  constructor(readonly code: string, message: string, readonly cause?: unknown) {
    super(message)
    this.name = 'EngineUnavailableError'
  }
}
