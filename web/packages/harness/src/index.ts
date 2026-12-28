import type { Context } from '@deepseek-ai/cordis'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { CollectorEngine } from './collector/engine.js'
import { resolveEngineSettings } from './collector/config.js'
import { EngineUnavailableError } from './collector/contracts.js'
import type { CollectorEngineApi } from './collector/contracts.js'
import z from '@deepseek-ai/schemastery'

import type {
  AckAnomalyRequest,
  Anomaly,
  ConfigReadResult,
  ConfigSaveRequest,
  ConfigDraftRequest,
  ConfigDraftResult,
  ConfigHistoryRequest,
  ConfigHistoryResult,
  ConfigSaveResult,
  ConfigValidateResult,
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
  Overview,
  OverviewProjection,
  ObservabilityContext,
  ProjectionRequest,
  ProtectionDetail,
  ProtectionHistory,
  ProtectionExecution,
  ProtectionExecutionRequest,
  ProtectionJobRequest,
  ProtectionOverview,
  EngineStatus,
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
  TargetRequest
} from './types.js'

/**
 * 插件配置。
 *
 * 采集引擎随插件启动，全部字段都有默认值：路径未显式配置时回落到
 * `NESTWATCH_REPO_ROOT` / `NESTWATCH_DATA_DIR` / `DSH_HOME`，见 `collector/config.ts`。
 * TP-Link 密码由 DSH 凭据服务解析，其他数据源凭据由宿主环境提供。
 */
export const Config = z.object({
  repoRoot: z.string().default(''),
  dataDir: z.string().default(''),
  inventoryPath: z.string().default(''),
  checkTimeoutSeconds: z.number().default(180),
  disableScheduler: z.boolean().default(false),
  disableProtectionRefresh: z.boolean().default(false)
})

declare module '@deepseek-ai/cordis' {
  interface Context { homelab: HomelabGateway }
}

/** 只带 `signal` 的 Remote 方法：Agent 工具调用时没有请求体。 */
const SIGNAL_ONLY_ENDPOINTS = new Set(['overview', 'inventory', 'graph', 'engine-status', 'config-read'])

export type * from './types.js'
export { DiagnosisContractError, DiagnosisService, DIAGNOSIS_SCHEMA_VERSION, DIAGNOSIS_STATUSES, createDiagnosisOrchestrator, createDiagnosisRequest } from './diagnosis.js'

/**
 * Official Typert Remote boundary between the Harness Browser and the in-plugin collector engine.
 *
 * 每个 Remote 方法直接委托 `ctx.nestwatchCollector`；方法名与返回形状保持 `/v1` 时代不变。
 * @typert service homelab
 */
export class HomelabGateway extends TypertRemoteService {
  constructor(private readonly context: Context) {
    super(context, 'homelab')
  }

  /**
   * 引擎未启动时显式失败，不静默返回空数据。
   *
   * 用 `ctx.get()` 读取服务：引擎由本插件的 `apply()` 注册，网关不能声明
   * `inject: ['nestwatchCollector']`（那会与自身注册形成依赖环）；`ctx.get()` 是
   * Cordis 提供的“无 inject 需求”只读访问，引擎未就绪/已卸载时返回 undefined。
   */
  private get engine(): CollectorEngineApi {
    const engine = this.context?.get?.('nestwatchCollector')
    if (!engine) {
      throw new EngineUnavailableError('engine_unavailable', '采集引擎未启动：homelab-harness 插件只委托插件内引擎')
    }
    return engine as unknown as CollectorEngineApi
  }

  /** 引擎只读诊断：设置页展示启动状态、真实路径、inventory 摘要与最近一次运行。 */
  @Remote('engine-status')
  async engineStatus(signal: AbortSignal): Promise<EngineStatus> {
    // 状态读取是同步快照，没有可中断阶段；保留 signal 只为与其它 Remote 的取消契约一致。
    void signal
    return this.engine.engineStatus()
  }

  /* -------------------------- 可视化巡检配置 -------------------------- */

  /** 读取当前生效的 inventory 文本与版本（配置页加载）。 */
  @Remote('config-read')
  async configRead(signal: AbortSignal): Promise<ConfigReadResult> {
    void signal
    return this.engine.configRead()
  }

  /** 校验未落盘的配置，返回字段错误与生成的 conf 预览。 */
  @Remote('config-validate')
  async configValidate(request: { yaml: string }, signal: AbortSignal): Promise<ConfigValidateResult> {
    void signal
    return this.engine.configValidate(request)
  }

  /** 保存并热重载配置；无效配置不落盘。 */
  @Remote('config-save')
  async configSave(request: ConfigSaveRequest, signal: AbortSignal): Promise<ConfigSaveResult> {
    void signal
    return this.engine.configSave(request)
  }

  @Remote('config-history')
  async configHistory(request: ConfigHistoryRequest, signal: AbortSignal): Promise<ConfigHistoryResult> {
    void signal
    return this.engine.configHistory(request)
  }

  @Remote('config-draft')
  async configDraft(request: ConfigDraftRequest, signal: AbortSignal): Promise<ConfigDraftResult> {
    void signal
    return this.engine.configDraft(request)
  }

  @Remote('overview')
  async overview(signal: AbortSignal): Promise<Overview> {
    return this.engine.overview(signal)
  }

  @Remote('inventory')
  async inventory(signal: AbortSignal): Promise<Inventory> {
    return this.engine.inventory(signal)
  }

  @Remote('graph')
  async graph(signal: AbortSignal): Promise<Graph> {
    return this.engine.graph(signal)
  }

  @Remote('observability-context')
  async observabilityContext(request: TargetRequest, signal: AbortSignal): Promise<ObservabilityContext> {
    return this.engine.observabilityContext(request, signal)
  }

  @Remote('metrics-read')
  async metricsRead(request: MetricsReadRequest, signal: AbortSignal): Promise<MetricsReadResult> {
    return this.engine.metricsRead(request, signal)
  }

  @Remote('logs-read')
  async logsRead(request: LogsReadRequest, signal: AbortSignal): Promise<LogsReadResult> {
    return this.engine.logsRead(request, signal)
  }

  @Remote('target')
  async target(request: TargetRequest, signal: AbortSignal): Promise<NodeDetail> {
    return this.engine.target(request, signal)
  }

  @Remote('history')
  async history(request: HistoryRequest, signal: AbortSignal): Promise<HistoryResponse> {
    return this.engine.history(request, signal)
  }

  @Remote('storage')
  async storage(request: StorageRequest, signal: AbortSignal): Promise<StorageOverview> {
    return this.engine.storage(request, signal)
  }

  @Remote('storage-device')
  async storageDevice(request: StorageDeviceRequest, signal: AbortSignal): Promise<StorageDeviceDetail> {
    return this.engine.storageDevice(request, signal)
  }

  @Remote('storage-read')
  async storageRead(request: StorageReadRequest, signal: AbortSignal): Promise<StorageReadResult> {
    return this.engine.storageRead(request, signal)
  }

  @Remote('protection')
  async protection(request: ProtectionRequest, signal: AbortSignal): Promise<ProtectionOverview> {
    return this.engine.protection(request, signal)
  }

  @Remote('protection-job')
  async protectionJob(request: ProtectionJobRequest, signal: AbortSignal): Promise<ProtectionDetail> {
    return this.engine.protectionJob(request, signal)
  }

  @Remote('protection-history')
  async protectionHistory(request: ProtectionJobRequest, signal: AbortSignal): Promise<ProtectionHistory> {
    return this.engine.protectionHistory(request, signal)
  }

  @Remote('protection-execution')
  async protectionExecution(request: ProtectionExecutionRequest, signal: AbortSignal): Promise<ProtectionExecution> {
    return this.engine.protectionExecution(request, signal)
  }

  @Remote('run')
  async run(request: RunRequest, signal: AbortSignal): Promise<EnqueuedRun> {
    return this.engine.run(request, signal)
  }

  @Remote('run-status')
  async runStatus(request: RunStatusRequest, signal: AbortSignal): Promise<Run> {
    return this.engine.runStatus(request, signal)
  }

  @Remote('projection')
  async projection(request: ProjectionRequest, signal: AbortSignal): Promise<OverviewProjection> {
    return this.engine.projection(request, signal)
  }

  @Remote('ack-anomaly')
  async ackAnomaly(request: AckAnomalyRequest, signal: AbortSignal): Promise<Anomaly> {
    return this.engine.ackAnomaly(request, signal)
  }

  @Remote('unack-anomaly')
  async unackAnomaly(request: { id: number }, signal: AbortSignal): Promise<Anomaly> {
    return this.engine.unackAnomaly(request, signal)
  }

  /**
   * Agent 工具沿用 `/v1` 时代的 endpoint 名（kebab-case）调用网关。
   * 这里只把名称映射到上面的 Remote 方法，没有任何 HTTP/Unix Socket 传输分支。
   */
  async request(endpoint: string, payload: object = {}, signal?: AbortSignal): Promise<any> {
    const method = endpoint.replace(/-([a-z])/g, (_match, letter: string) => letter.toUpperCase())
    const handler = (this as unknown as Record<string, unknown>)[method]
    if (typeof handler !== 'function' || handler === this.request) {
      throw new Error(`未知 Homelab RPC：${endpoint}`)
    }
    const call = handler as (...args: unknown[]) => Promise<unknown>
    return SIGNAL_ONLY_ENDPOINTS.has(endpoint)
      ? await call.call(this, signal)
      : await call.call(this, payload, signal)
  }
}

export const name = 'homelab-harness'

export function apply(ctx: Context, config: ReturnType<typeof Config>) {
  // 巡检代码只从当前插件包加载，配置只能指定 inventory 模板和持久化位置。
  ctx.plugin(CollectorEngine, resolveEngineSettings(config))
  new HomelabGateway(ctx)
}
