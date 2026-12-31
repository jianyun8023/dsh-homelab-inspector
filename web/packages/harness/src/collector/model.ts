/**
 * 引擎内部数据模型，对应 Go 侧 `internal/model` 与 `internal/store` 的公开结构。
 * 时间统一为 UTC ISO 字符串（与 Go 的 RFC3339Nano 输出一致），便于直接比较与落库。
 */

export type Status = 'ok' | 'warn' | 'fail'
export type RunSource = 'manual' | 'scheduled'
export type RunStatus = 'queued' | 'running' | 'finished' | 'failed'

/** 采集结果超过该时长未更新即视为 stale：节点、保护任务与图观测共用（Go `staleAfter`）。 */
export const STALE_AFTER_MS = 2 * 60 * 60 * 1000

export function statusRank(value: Status): number {
  return value === 'fail' ? 2 : value === 'warn' ? 1 : 0
}

/** JSONL marker-v2 的单个事件，字段与 Go `model.Event` 对应。 */
export interface Event {
  schemaVersion: number
  type: string
  module: string
  collectorTarget: string
  observedAt: string
  checkId: string
  label: string
  message: string
  status: Status
  exitCode: number
  error: string | null
  resourceId: string
  resourceType: string
  endpoint: { protocol: string; host: string; port: number } | null
  relationFrom: string
  relationTo: string
  evidence: Record<string, unknown> | null
}

export interface ParsedModule {
  events: Event[]
  moduleEnd: Event
}

export interface RunRequest {
  module: string | null
  target: string | null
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

export interface ModuleResult {
  runId: number
  module: string
  status: Status
  error: string | null
  exitCode: number
  observedAt: string
  rawOutput: string | null
  valid: boolean
}

export interface TargetResult {
  runId: number
  module: string
  target: string
  status: Status
  error: string | null
  observedAt: string
}

export interface CheckResult {
  runId: number
  module: string
  target: string
  checkId: string
  status: Status
  label: string
  message: string
}

export interface Anomaly {
  id: number
  module: string
  target: string
  checkId: string
  openedAt: string
  closedAt: string | null
  lastStatus: Status
  lastRunId: number
  acknowledgedAt: string | null
  ackExpiresAt: string | null
  ackNote: string | null
}

export type GraphObservationType =
  | 'service_observed'
  | 'endpoint_observed'
  | 'relation_observed'
  | 'service_status'

/** 落库后的图观测，对应 Go `store.GraphObservation`。 */
export interface GraphObservation {
  observationType: GraphObservationType
  resourceId: string
  resourceType: string
  relationFrom: string
  relationTo: string
  status: Status | ''
  condition: 'ok' | 'unknown' | 'stale'
  module: string
  target: string
  runId: number
  observedAt: string
  evidence: Record<string, unknown> | null
  endpoint: Endpoint | null
}

/** 图观测里的端点信息（Go `model.Endpoint`）。 */
export interface Endpoint {
  protocol: string
  host: string
  port: number
}

export interface ConfigSnapshotRecord {
  version: string
  digest: string
  schemaVersion: number
  state: string
  inventoryJson: string
  loadedAt: string
  publishedAt: string
  sourceKind: string
  sourcePath: string
  sourceRevision: string | null
  errorCode: string | null
  errorMessage: string | null
}

export interface ConfigAuditEvent {
  sequence?: number
  event: string
  occurredAt: string
  oldVersion: string | null
  newVersion: string | null
  digest?: string | null
  schemaVersion?: number | null
  sourceRevision: string | null
  result: string
  errorCode: string | null
  errorMessage: string | null
}

export interface HistoryResult extends TargetResult {
  configVersion: string
  checks: CheckResult[]
}

export interface HistoryBucket {
  start: string
  count: number
  statusCounts: Record<string, number>
  sample: HistoryResult
  checkId: string
  checkStatus: Status
}

export type ProtectionCategory = 'backup' | 'sync' | 'telemetry'
export type ProtectionStatus = 'ok' | 'warn' | 'fail' | 'unknown'
export type ProtectionCondition =
  | 'on_time'
  | 'observed'
  | 'late'
  | 'partial'
  | 'failed'
  | 'missed'
  | 'stale'
  | 'unknown'
  | 'never_verified'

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
  rpoSeconds?: number | null
  retention?: ProtectionRetention | null
  params?: ProtectionParams | null
  included: ProtectionObject[]
  excluded: ProtectionObject[]
}

export interface ProtectionEvidence {
  artifactAt?: string
  kind: string
  ref: string
  runId?: string | null
  observedAt: string
  summary?: string | null
}

export interface ProtectionItem {
  objectId: string
  objectType: string
  name: string
  status: ProtectionStatus
  startedAt: string | null
  finishedAt: string | null
  durationSeconds: number | null
  error: string | null
  runId: string | null
  observedAt: string
  evidence: ProtectionEvidence[]
}

export interface ProtectionExecution {
  executionId: string
  jobId: string
  scheduledAt: string | null
  startedAt: string | null
  finishedAt: string | null
  nextAt: string | null
  status: ProtectionStatus
  condition: ProtectionCondition
  durationSeconds: number | null
  items: ProtectionItem[]
  error: string | null
  runId: string | null
  observedAt: string
  evidence: ProtectionEvidence[]
  rawEvidence?: string | null
}

export interface ProtectionRecoveryVerification {
  verificationId: string
  jobId: string
  objectId: string | null
  status: ProtectionStatus
  condition: ProtectionCondition
  verifiedAt: string | null
  method: string
  evidence: ProtectionEvidence[]
  error: string | null
  observedAt: string
}

export interface ProtectionJobState {
  jobId: string
  configObserved: boolean
  schedule: string | null
  target: string | null
  retention: ProtectionRetention | null
  observedAt: string
  error: string | null
}

export interface ProtectionObservation {
  history?: ProtectionExecution[]
  jobId: string
  configObserved: boolean
  schedule: string | null
  target: string | null
  retention: ProtectionRetention | null
  execution: ProtectionExecution | null
  error: string | null
  observedAt: string
}
