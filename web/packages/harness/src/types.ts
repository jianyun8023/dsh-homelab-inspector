export type HealthStatus = 'ok' | 'warn' | 'fail'
export type RunSource = 'manual' | 'scheduled'
export type RunStatus = 'queued' | 'running' | 'finished' | 'failed'

export interface Site {
  id: string
  name: string
  cidrs: string[]
}

export interface InventoryNode {
  id: string
  name: string
  site: string
  address: string
  /** 节点运行的组件（注册表 id），决定巡检绑定、保护来源与展示。 */
  components?: string[]
  x: number
  y: number
  observability?: ObservabilityMapping
}

export interface SelectorSet {
  selectors: Record<string, string>[]
}

export interface ObservabilityMapping {
  prometheus: SelectorSet
  loki: SelectorSet
}

export interface Edge {
  from: string
  to: string
  kind: string
  label?: string
}

export interface Endpoint {
  protocol: string
  host: string
  port: number
}

export interface Service {
  id: string
  name: string
  runsOn: string
  /** 服务运行的组件（注册表 id）。 */
  components?: string[]
  endpoints?: Endpoint[]
}

export interface Relation {
  from: string
  to: string
  kind: string
  protocol?: string
}

export interface CheckBinding {
  module: string
  conf: string
  targets: string[]
}

export interface Inventory {
  schemaVersion: number
  sites: Site[]
  nodes: InventoryNode[]
  edges: Edge[]
  services?: Service[]
  relations?: Relation[]
  /** 由 components 推导的巡检绑定（只读）；不出现在 inventory 文件中，也不进入 canonical。 */
  checks: CheckBinding[]
  protectionJobs?: ProtectionDefinition[]
  config?: ConfigMetadata
}

export interface ConfigMetadata {
  version: string
  digest: string
  schemaVersion: number
  state: 'active' | 'degraded' | 'unavailable' | string
  loadedAt: string
  source: { kind: string; path: string; revision?: string | null }
  error?: { code: string; message: string } | null
}

export type ReadMode = 'summary' | 'raw'
export type ReadBucket = 'auto' | '1h' | '1d' | '1w'

export interface NumberRange {
  min?: number
  max?: number
}

export interface MetricsReadRequest {
  target: string
  selector: Record<string, string>
  metric: string
  labels?: Record<string, string>
  transform?: 'raw' | 'rate' | 'increase'
  lookback?: string
  mode?: ReadMode
  start: string
  end: string
  step?: string
  bucket?: ReadBucket
  min?: number
  max?: number
  limit?: number
  order?: 'asc' | 'desc'
}

export interface MetricPoint {
  time: string
  value: number
}

export interface MetricSummary {
  first: number | null
  last: number | null
  delta: number | null
  min: number | null
  max: number | null
  avg: number | null
  validCount: number
  regressions: number
  buckets: Array<{ start: string; end: string; first: number; last: number; min: number; max: number; avg: number; count: number }>
  evidence: MetricPoint[]
}

export interface MetricsReadResult {
  source: 'prometheus'
  target: string
  selector: Record<string, string>
  mode: ReadMode
  query: string
  start: string
  end: string
  step: string
  bucket?: string
  range: NumberRange
  matchedCount: number
  returnedCount: number
  series: Array<{ labels: Record<string, string>; summary?: MetricSummary; samples?: MetricPoint[] }>
  warnings: string[]
  truncated: boolean
  queriedAt: string
}

export interface LogsReadRequest {
  target: string
  selector: Record<string, string>
  labels?: Record<string, string>
  contains?: string
  regex?: string
  groupBy?: string[]
  mode?: 'trend' | 'raw'
  start: string
  end: string
  bucket?: ReadBucket
  limit?: number
  direction?: 'forward' | 'backward'
}

export interface LogsReadResult {
  source: 'loki'
  target: string
  selector: Record<string, string>
  mode: 'trend' | 'raw'
  query: string
  start: string
  end: string
  bucket?: string
  direction?: 'forward' | 'backward'
  returnedCount: number
  complete: boolean
  trend?: Array<{ labels: Record<string, string>; points: MetricPoint[]; total: number }>
  entries?: Array<{ time: string; labels: Record<string, string>; line: string }>
  warnings: string[]
  truncated: boolean
  queriedAt: string
}

export interface ObservabilityContext {
  generatedAt: string
  target: OverviewNode & { latest: Result[] }
  site: Site | null
  anomalies: Anomaly[]
  neighbors: Array<{ node: OverviewNode; edges: Edge[] }>
  sources: {
    prometheus: { configured: boolean; selectors: Record<string, string>[] }
    loki: { configured: boolean; selectors: Record<string, string>[] }
  }
}

export interface Run {
  id: number
  source: RunSource
  module: string | null
  target: string | null
  status: RunStatus
  queuedAt: string
  startedAt: string | null
  finishedAt: string | null
  error: string | null
  valid: boolean
  configVersion: string
}

export interface OverviewNode extends InventoryNode {
  modules: string[]
  status: HealthStatus | 'unmonitored'
  stale: boolean
  updatedAt: string | null
}

export interface Anomaly {
  id: number
  module: string
  target: string
  checkId: string
  openedAt: string
  closedAt: string | null
  lastStatus: HealthStatus
  lastRunId: number
  acknowledged: boolean
  ackExpiresAt: string | null
  ackNote: string | null
}

export type AckDuration = '7d' | '30d' | 'forever'

export interface AckAnomalyRequest {
  id: number
  duration: AckDuration
  note?: string
}

export interface OverviewProjection {
  generatedAt: string
  counts: {
    unmonitored: number
    ok: number
    warn: number
    fail: number
  }
  nodes: OverviewNode[]
  running: Run | null
  queued: Run[]
  anomalies: Anomaly[]
}

export interface Overview extends OverviewProjection {
  config: ConfigMetadata
}

export type GraphStatus = HealthStatus | 'unknown'

export interface GraphObservation {
  type: string
  resourceId: string
  resourceType?: string
  relationFrom?: string
  relationTo?: string
  status?: HealthStatus
  condition: 'ok' | 'unknown' | 'stale'
  module: string
  target: string
  runId: number
  observedAt: string
  evidence?: Record<string, string | number | boolean | null>
  endpoint?: Endpoint
}

export interface GraphService extends Service {
  status?: GraphStatus
  condition: 'ok' | 'unknown' | 'stale'
  stale: boolean
  observation: GraphObservation | null
}

export interface GraphRelation extends Relation {
  status?: GraphStatus
  condition: 'ok' | 'unknown' | 'stale'
  stale: boolean
  observation: GraphObservation | null
}

export interface Graph {
  generatedAt: string
  config: ConfigMetadata
  nodes: OverviewNode[]
  services: GraphService[]
  relations: GraphRelation[]
  observations: GraphObservation[]
}

export interface CheckResult {
  checkId: string
  status: HealthStatus
  label: string
  message: string
}

export interface Result {
  runId: number
  module: string
  target: string
  status: HealthStatus
  error: string | null
  observedAt: string
  checks?: CheckResult[]
  rawOutput: string | null
  configVersion: string
}

export interface NodeDetail extends InventoryNode {
  modules: string[]
  latest: Result[]
  /** 由 NESTWATCH_GRAFANA_URL 派生；未配置时为 null。 */
  grafanaExploreUrl?: string | null
}

export interface TargetRequest {
  target: string
}

export interface HistoryRequest {
  module?: string
  target?: string
  since?: string
  start?: string
  end?: string
  until?: string
  bucket?: 'auto' | '1h' | '1d' | '1w'
  granularity?: 'auto' | '1h' | '1d' | '1w'
  limit?: number
}

export interface HistoryEvidence {
  runId: number
  module: string
  target: string
  checkId: string
  status: HealthStatus
  observedAt: string
  configVersion: string
}

export interface HistoryBucket {
  evidenceMode: 'representative'
  start: string
  end: string
  count: number
  status: HealthStatus
  statusCounts: Record<string, number>
  evidence: HistoryEvidence[]
}

export interface HistoryResponse {
  bucketsComplete: boolean
  start: string
  end: string
  granularity: string
  bucketSeconds: number
  complete: boolean
  truncated: boolean
  totalCount: number
  returnedCount: number
  results: Result[]
  buckets: HistoryBucket[]
}

export interface RunRequest {
  module?: string
  target?: string
}

export interface RunStatusRequest {
  id: number
}

export interface ProjectionRequest {
  id: number
}

export interface EnqueuedRun {
  id: number
  position: number
  configVersion: string
}

export type StorageDuration = 'week' | 'month' | 'year' | 'forever'

export interface TemperaturePoint {
  date: string
  temp: number
}

export interface StorageDisk {
  id: string
  source: string
  hostId: string
  deviceName: string
  label?: string
  modelName: string
  manufacturer?: string
  protocol: string
  deviceType?: string
  formFactor?: string
  capacity: number
  deviceStatus: number
  temp: number | null
  powerOnHours: number | null
  percentageUsed: number | null
  riskScore: number | null
  riskCategory: string | null
  collectedAt: string | null
  temperatureHistory: TemperaturePoint[]
}

export interface StorageOverview {
  generatedAt: string
  duration: StorageDuration
  disks: StorageDisk[]
}

export interface StorageRequest {
  duration?: StorageDuration
}

export interface StorageDeviceRequest {
  source: string
  id: string
}

export type StorageField = 'temp' | 'deviceStatus' | 'powerOnHours' | 'powerCycleCount' | 'dataUnitsRead' | 'dataUnitsWritten' | 'controllerBusyTime' | 'percentageUsed' | 'mediaErrors' | 'unsafeShutdowns' | 'sectorsRead' | 'sectorsWritten' | 'reallocatedSectors' | 'pendingSectors' | 'offlineUncorrectable' | 'crcErrors' | 'commandTimeouts'

export interface StorageReadRequest extends StorageDeviceRequest {
  mode?: ReadMode
  start: string
  end: string
  fields?: StorageField[]
  ranges?: Partial<Record<StorageField, NumberRange>>
  bucket?: ReadBucket
  limit?: number
  order?: 'asc' | 'desc'
}

export interface StorageReadResult {
  source: string
  id: string
  mode: ReadMode
  start: string
  end: string
  fields: StorageField[]
  ranges: Partial<Record<StorageField, NumberRange>>
  bucket?: string
  logicalBlockSize?: number
  matchedCount: number
  returnedCount: number
  truncated: boolean
  dataStart: string | null
  dataEnd: string | null
  generatedAt: string
  summaries?: Array<{
    field: StorageField
    first: number | null
    last: number | null
    delta: number | null
    min: number | null
    max: number | null
    avg: number | null
    validCount: number
    missingCount: number
    regressions: number
    buckets: Array<{ start: string; end: string; first: number; last: number; min: number; max: number; avg: number; count: number }>
    evidence: Array<{ date: string; value: number }>
  }>
  samples?: Array<{ date: string; values: Partial<Record<StorageField, number | null>> }>
}

export interface WorkloadSnapshot {
  date: string
  temp: number | null
  deviceStatus: number
  powerOnHours: number | null
  powerCycleCount: number | null
  dataUnitsRead: number | null
  dataUnitsWritten: number | null
  controllerBusyTime: number | null
  percentageUsed: number | null
  mediaErrors: number | null
  unsafeShutdowns: number | null
  sectorsRead: number | null
  sectorsWritten: number | null
  reallocatedSectors: number | null
  pendingSectors: number | null
  offlineUncorrectable: number | null
  crcErrors: number | null
  commandTimeouts: number | null
}

export interface StorageDeviceDetail {
  source: string
  id: string
  snapshots: WorkloadSnapshot[]
  logicalBlockSize?: number
}

export type ProtectionCategory = 'backup' | 'sync' | 'telemetry'
export type ProtectionStatus = 'ok' | 'warn' | 'fail' | 'unknown'
export type ProtectionCondition = 'on_time' | 'observed' | 'late' | 'partial' | 'failed' | 'missed' | 'stale' | 'unknown' | 'never_verified'
export type ProtectionWindow = '24h' | '7d' | '30d'
/** 来源能给出的证据强度，由 provider 决定；只用于展示，不改变状态判断。 */
export type EvidenceLevel = 'state' | 'artifact' | 'execution'
/**
 * 任务状态的原因代码，界面负责翻译；`detail` 携带来源错误或对象说明原文。
 * - `current`：结果在保护时限内；`awaiting_result`：最近一次尚无结果，按上次成功判断
 * - `latest_failed` / `latest_warn`：最近一次执行失败 / 需要关注
 * - `no_evidence`：没有任何记录；`no_result`：来源没有给出可用结果；`no_completion_time`：结果没有完成或副本时间
 * - `missing_evidence`：成功记录缺少证据；`source_error`：最近一次读取来源失败
 * - `rpo_exceeded` / `rpo_near`：超过 / 接近保护时限；`observation_stale`：超过 2 小时没有新观测
 * - `coverage_gap`：登记对象没有成功结果
 */
export type ProtectionReason =
  | 'current' | 'awaiting_result' | 'latest_failed' | 'latest_warn' | 'no_evidence' | 'no_result'
  | 'no_completion_time' | 'missing_evidence' | 'source_error' | 'rpo_exceeded' | 'rpo_near'
  | 'observation_stale' | 'coverage_gap'

export interface ProtectionObject {
  id: string
  kind: string
  name: string
  reason?: string
}

export interface ProtectionRetention {
  keepLast?: number
  daily?: number
  weekly?: number
  monthly?: number
  yearly?: number
}

/** 备份来源的站点参数；可用字段与格式由 `collector/protection-params.ts` 按 provider 校验。 */
export interface ProtectionParams {
  taskId?: number
  storageName?: string
  taskName?: string
  directory?: string
  prefix?: string
  device?: string
  targetDir?: string
  scheduleTask?: number
  database?: string
  remote?: string
  script?: string
  rcloneConfig?: string
  namespace?: string
  cronJob?: string
}

export interface ProtectionDefinition {
  jobId: string
  provider: string
  category: ProtectionCategory
  name: string
  source: string
  target: string
  timezone: string
  schedule: string
  rpoSeconds?: number
  retention?: ProtectionRetention
  params?: ProtectionParams
  included: ProtectionObject[]
  excluded: ProtectionObject[]
}

export interface ProtectionEvidence {
  artifactAt?: string
  kind: string
  ref: string
  runId?: string | null
  observedAt: string
  summary?: string
}

export interface ProtectionItem {
  objectId: string
  objectType: string
  name: string
  status: ProtectionStatus
  startedAt?: string | null
  finishedAt?: string | null
  durationSeconds?: number | null
  error?: string | null
  runId?: string | null
  observedAt: string
  evidence: ProtectionEvidence[]
}

export interface ProtectionExecution {
  executionId: string
  jobId: string
  scheduledAt?: string | null
  startedAt?: string | null
  finishedAt?: string | null
  nextAt?: string | null
  status: ProtectionStatus
  condition: ProtectionCondition
  durationSeconds?: number | null
  items: ProtectionItem[]
  error?: string | null
  runId?: string | null
  observedAt: string
  evidence: ProtectionEvidence[]
  rawEvidence?: string
}

export interface ProtectionCoverageGap {
  jobId: string
  objectId: string
  objectType: string
  name: string
  status: ProtectionStatus
  reason: string
}

export interface ProtectionCoverage {
  included: ProtectionObject[]
  excluded: ProtectionObject[]
  includedCount: number
  coveredCount: number
  missingCount: number
  excludedCount: number
  status: 'complete' | 'partial' | 'unknown'
  gaps: ProtectionCoverageGap[]
}

export interface ProtectionRecoverySummary {
  status: ProtectionStatus
  condition: ProtectionCondition
  lastVerifiedAt?: string | null
  verificationCount: number
  verifiedCount: number
}

export interface ProtectionJob {
  jobId: string
  provider: string
  category: ProtectionCategory
  name: string
  source: string
  target: string
  timezone: string
  schedule: string
  rpoSeconds?: number | null
  retention?: ProtectionRetention | null
  nextAt?: string | null
  evidenceLevel: EvidenceLevel
  status: ProtectionStatus
  condition: ProtectionCondition
  stale: boolean
  reason: ProtectionReason
  detail: string | null
  /** 最近一次尝试，可能是失败或尚无结果的执行。 */
  latest?: ProtectionExecution | null
  /** 最近一次成功；状态快照来源没有逐次结果，为 `null`。 */
  lastSuccess?: ProtectionExecution | null
  coverage: ProtectionCoverage
  recovery: ProtectionRecoverySummary
  observedAt?: string | null
  configObservedAt?: string | null
  configError?: string | null
}

export interface ProtectionTimelineEntry {
  artifactAt?: string
  jobId: string
  jobName: string
  category: ProtectionCategory
  executionId: string
  scheduledAt?: string | null
  startedAt?: string | null
  finishedAt?: string | null
  status: ProtectionStatus
  condition: ProtectionCondition
  durationSeconds?: number | null
  runId?: string | null
  observedAt: string
}

export interface ProtectionFailure {
  jobId: string
  jobName: string
  executionId: string
  status: ProtectionStatus
  condition: ProtectionCondition
  finishedAt?: string | null
  error?: string | null
  /** 当前投影失败而窗口内没有失败执行时的原因代码。 */
  reason?: ProtectionReason
  items: ProtectionItem[]
}

export interface ProtectionAuditEvent {
  eventId: string
  jobId: string
  executionId?: string
  objectId?: string | null
  actor: string
  action: string
  status: ProtectionStatus
  at: string
  evidence: ProtectionEvidence[]
}

export interface ProtectionOverview {
  totalCount: number
  returnedCount: number
  truncated: boolean
  generatedAt: string
  window: ProtectionWindow
  refreshError?: string
  counts: { ok: number; warn: number; fail: number; unknown: number }
  jobs: ProtectionJob[]
  timeline: ProtectionTimelineEntry[]
  recentFailures: ProtectionFailure[]
  coverageGaps: ProtectionCoverageGap[]
  recovery: ProtectionRecoverySummary
}

export interface ProtectionRecovery {
  verificationId: string
  jobId: string
  objectId?: string | null
  status: ProtectionStatus
  condition: ProtectionCondition
  verifiedAt?: string | null
  method: string
  evidence: ProtectionEvidence[]
  error?: string | null
  observedAt: string
}

export interface ProtectionHistory {
  totalCount: number
  returnedCount: number
  truncated: boolean
  executions: ProtectionExecution[]
}

export interface ProtectionDetail extends ProtectionHistory {
  job: ProtectionJob
  recovery: ProtectionRecovery[]
  audit: ProtectionAuditEvent[]
}

export interface ProtectionRequest {
  window?: ProtectionWindow
  refresh?: boolean
}

export interface ProtectionJobRequest extends ProtectionRequest {
  jobId: string
}

export interface ProtectionExecutionRequest {
  executionId: string
}

/**
 * 引擎只读诊断（`homelab/engine-status`）。定义在 `collector/contracts.ts`，
 * 这里按 Typert 的要求从公共 `./types` 子路径导出 Remote 边界类型。
 */
export type { EngineInventorySummary, EngineRunSummary, EngineStatus } from './collector/contracts.js'

/* -------------------------------------------------------------------------- */
/* 可视化巡检配置                                                             */
/* -------------------------------------------------------------------------- */

/** 配置校验错误；`path` 为字段路径（能定位时给出，否则为空）。 */
export interface ConfigValidationIssue {
  code: string
  resource?: string
  relatedPaths?: string[]
  line?: number
  column?: number
  path: string
  message: string
}

/** 由 inventory 生成的目标清单文件预览。 */
export interface ConfigFilePreview {
  path: string
  content: string
}

/** 仅投影表单需要的声明。参数值、命令和校验函数不属于此元数据。 */
export interface ProviderForm {
  label: string
  category: ProtectionCategory
  scheduleHint: string | null
  id: string
  sourceComponent: string | null
  targetComponent: string | null
  minObjects: number
  maxObjects: number | null
  params: Array<{ key: string; label: string; hint: string; kind: 'text' | 'number' }>
}

/** `config-read`：当前生效的 inventory 文本与版本信息。 */
export interface ConfigReadResult {
  sourceDigest: string
  state: string
  error?: { code: string; message: string } | null
  capabilities: Array<{ id: string; inspection: boolean }>
  dataSources: { prometheus: boolean; loki: boolean }
  providerForms: ProviderForm[]
  yaml: string
  /** `bundled` 表示仍是插件默认模板，`user` 表示已被修改。 */
  source: 'bundled' | 'user'
  version: string
  digest: string
  inventoryPath: string
  workspacePath: string
}

/** `config-validate`：不落盘的校验结果与生成文件预览。 */
export interface ConfigValidateResult {
  textChanged: boolean
  baseVersion: string
  baseSourceDigest: string
  impact: ConfigImpact | null
  reviewKeys: string[]
  ok: boolean
  issues: ConfigValidationIssue[]
  version: string | null
  digest: string | null
  /** 与当前生效配置相比是否变化。 */
  changed: boolean
  files: ConfigFilePreview[]
  warnings: string[]
}

export interface ConfigChange {
  key: string
  kind: string
  fields: string[]
  before?: string
  after?: string
  reviewKey?: string
}

export interface ConfigImpact {
  resources: ConfigChange[]
  targets: ConfigChange[]
  jobs: ConfigChange[]
  selectors: ConfigChange[]
  files: ConfigChange[]
}

export interface ConfigHistoryRequest {
  beforeSequence?: number
  limit?: number
}

export interface ConfigHistoryResult {
  entries: Array<{ sequence: number; occurredAt: string; oldVersion: string | null; newVersion: string; restorable: boolean }>
  nextBeforeSequence: number | null
}

export type ConfigDraftRequest = { kind: 'version'; version: string } | { kind: 'template' }

export interface ConfigDraftResult {
  yaml: string
  kind: 'version' | 'template'
  version: string | null
  warnings: string[]
}

export interface ConfigSaveRequest {
  yaml: string
  baseVersion: string
  baseSourceDigest: string
  acknowledged: string[]
}

/** 仅当文件、来源与快照一致时返回成功。 */
export interface ConfigSaveResult {
  sourceDigest: string
  saved: boolean
  version: string
  digest: string
  files: ConfigFilePreview[]
  warnings: string[]
}
