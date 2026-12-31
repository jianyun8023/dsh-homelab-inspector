import type { Inventory } from '../../types.js'
import type {
  ProtectionDefinition,
  ProtectionEvidence,
  ProtectionExecution,
  ProtectionObservation
} from '../model.js'
import type { Store } from '../store.js'
import { formatInstant } from '../time.js'
import { abortReason } from './protection-evidence.js'
import { messageOf } from '../util.js'

/**
 * 保护面来源与刷新编排，对应 Go `internal/protection`（source/snapshot/schedule/
 * proxmox-pbs/argocd/reflector/scrutiny）。
 *
 * 语义约定（与 Go 一致，不得简化）：
 * - 配置存在、Argo CD 控制器 Healthy、对象列表非空都不能单独产生 `ok`；来源只能给
 *   状态快照时保留 `warn`，没有对象级证据时保持 `unknown`。
 * - Proxmox 只通过 `ssh <source> pvesh get ...` 读取配置、任务列表与选中任务日志；
 *   Argo CD 只通过 `kubectl get applications.argoproj.io`；Reflector 元数据只通过
 *   短生命周期、私有 Unix Socket 上的 `kubectl proxy` 读取 `PartialObjectMetadataList`，
 *   分页读取 Secrets/ConfigMaps，HTTP 非 200 或非元数据响应直接失败，绝不回退全量读取。
 * - 来源失败必须显式上报：写一条 `unknown` 观测并让 `refresh()` 以聚合错误失败。
 * - 连续相同的状态快照复用执行记录（仅更新 observedAt）；PVE/PBS 有来源任务 ID 的
 *   真实执行保留原身份。A→B→A 是三次状态段。
 * - 恢复验证属于投影层，本模块不写入 `recovery_verifications`；没有真实演练记录时
 *   保持 `unknown / never_verified`。
 *
 * 时间统一格式化为 UTC RFC3339Nano 风格字符串（整秒不带小数）。
 */
// ---------------------------------------------------------------------------
// 常量与错误
// ---------------------------------------------------------------------------

/** 单次来源刷新超时，对应 Go `refreshTimeout`。 */
export const REFRESH_TIMEOUT_MS = 60_000

/** 并发刷新拒绝，对应 Go `ErrRefreshInProgress`。 */
export class ProtectionRefreshInProgressError extends Error {
  readonly code = 'protection_refresh_in_progress'
  constructor() {
    super('protection refresh already in progress')
    this.name = 'ProtectionRefreshInProgressError'
  }
}

/** 单个或多个来源失败时抛出；每个来源的 unknown 观测已经落库。 */
export class ProtectionRefreshError extends Error {
  constructor(readonly failures: string[]) {
    super(failures.join('; '))
    this.name = 'ProtectionRefreshError'
  }
}

// ---------------------------------------------------------------------------
// 快照去重（← snapshot.go）
// ---------------------------------------------------------------------------

interface SnapshotEvidence {
  artifactAt?: string
  kind: string
  ref: string
  runId: string | null
  summary: string | null
}

function snapshotEvidence(values: ProtectionEvidence[], listKinds: readonly string[] = []): SnapshotEvidence[] {
  return values.map((item) => ({
    kind: item.kind,
    artifactAt: item.artifactAt,
    ref: item.ref,
    runId: listKinds.includes(item.kind) ? null : (item.runId ?? null),
    summary: item.summary ?? null
  }))
}

function snapshotState(value: ProtectionExecution, listKinds: readonly string[]): unknown {
  return {
    jobId: value.jobId,
    scheduledAt: value.scheduledAt ?? null,
    startedAt: value.startedAt ?? null,
    finishedAt: value.finishedAt ?? null,
    status: value.status,
    condition: value.condition,
    durationSeconds: value.durationSeconds ?? null,
    items: [...value.items]
      .sort((left, right) => (left.objectId < right.objectId ? -1 : left.objectId > right.objectId ? 1 : 0))
      .map((item) => ({
        objectId: item.objectId,
        objectType: item.objectType,
        name: item.name,
        status: item.status,
        startedAt: item.startedAt ?? null,
        finishedAt: item.finishedAt ?? null,
        durationSeconds: item.durationSeconds ?? null,
        error: item.error ?? null,
        runId: item.runId ?? null,
        evidence: snapshotEvidence(item.evidence)
      })),
    error: value.error ?? null,
    runId: value.runId ?? null,
    evidence: snapshotEvidence(value.evidence, listKinds)
  }
}

/**
 * 连续相同的观测只更新 last-seen；状态、对象版本、完成时间或来源错误变化才开新记录。
 * Provider 任务 ID（PVE/PBS）保留自己的执行身份。`listEvidenceKinds` 见 `ProtectionSource`。
 */
export function sameSnapshot(
  left: ProtectionExecution,
  right: ProtectionExecution,
  listEvidenceKinds: readonly string[] = []
): boolean {
  return JSON.stringify(snapshotState(left, listEvidenceKinds)) === JSON.stringify(snapshotState(right, listEvidenceKinds))
}

// ---------------------------------------------------------------------------
// 刷新编排（← source.go）
// ---------------------------------------------------------------------------

/** 保护来源：参数顺序对应 Go `Collect(ctx, definition, now)`。 */
export interface ProtectionSource {
  collect(definition: ProtectionDefinition, now: Date, signal?: AbortSignal): Promise<ProtectionObservation>
  /** 执行 id 来自来源自身的任务标识，相同快照不复用上一次的 id。 */
  readonly stableExecutionIds?: boolean
  /**
   * 执行级列表证据的 kind：其 runId 是列表 resourceVersion，任何对象变化都会变，
   * 比较快照时忽略，避免每次刷新都开新执行记录。
   */
  readonly listEvidenceKinds?: readonly string[]
}

/** 默认未知观测：来源不可用时仍保留可审计证据，不得静默跳过。 */
function unknownObservation(definition: ProtectionDefinition, now: Date, cause: unknown): ProtectionObservation {
  const errorValue = messageOf(cause)
  const observedAt = formatInstant(now)
  return {
    jobId: definition.jobId,
    configObserved: false,
    schedule: null,
    target: null,
    retention: null,
    error: errorValue,
    observedAt,
    execution: {
      executionId: `${definition.jobId}-${now.getTime()}`,
      jobId: definition.jobId,
      scheduledAt: null,
      startedAt: null,
      finishedAt: null,
      nextAt: null,
      status: 'unknown',
      condition: 'unknown',
      durationSeconds: null,
      items: [],
      error: errorValue,
      runId: null,
      observedAt,
      evidence: [
        {
          kind: 'collector-source-error',
          ref: definition.provider,
          runId: null,
          observedAt,
          summary: errorValue
        }
      ]
    }
  }
}

/**
 * 遍历 inventory.protectionJobs，调用 provider 对应来源并落库。
 *
 * 与 Go `Collector.Refresh` 一致：
 * - 并发刷新立即失败（`ProtectionRefreshInProgressError`）。
 * - 每个来源最多 60 秒（`sourceTimeoutMs`，测试可调），超时/异常写 `unknown` 观测后继续下一个。
 * - 单个来源失败不会阻止后续任务；全部处理完后以 `ProtectionRefreshError` 显式上报。
 * - 落库失败立即中止并抛出（不能带着不一致状态继续）。
 * 定时器由 engine 调度（15 分钟），本类只提供 `refresh()`。
 */
export class ProtectionCollector {
  /** 单个来源超时；对应 Go 未导出字段 `sourceTimeout`，测试可覆盖。 */
  sourceTimeoutMs = REFRESH_TIMEOUT_MS
  private refreshing = false

  constructor(
    private readonly store: Store,
    private readonly inventory: Inventory | (() => Inventory),
    private readonly sources: Record<string, ProtectionSource>,
    private readonly clock: () => Date = () => new Date()
  ) {}

  async refresh(signal?: AbortSignal): Promise<void> {
    if (this.refreshing) throw new ProtectionRefreshInProgressError()
    this.refreshing = true
    const failures: string[] = []
    try {
      const inventory = typeof this.inventory === 'function' ? this.inventory() : this.inventory
      for (const definition of inventory.protectionJobs ?? []) {
        if (signal?.aborted) throw abortReason(signal)
        const now = this.clock()
        const source = this.sources[definition.provider]
        let observation: ProtectionObservation
        if (source == null) {
          const error = new Error(`protection provider ${definition.provider} is not configured`)
          observation = unknownObservation(definition, now, error)
          failures.push(`${definition.jobId}: ${error.message}`)
        } else {
          const controller = new AbortController()
          const timer = setTimeout(() => controller.abort(new Error('context deadline exceeded')), this.sourceTimeoutMs)
          const onAbort = (): void => controller.abort(abortReason(signal as AbortSignal))
          signal?.addEventListener('abort', onAbort, { once: true })
          try {
            observation = await source.collect(definition, now, controller.signal)
          } catch (error) {
            observation = unknownObservation(definition, now, error)
            failures.push(`${definition.jobId}: ${messageOf(error)}`)
          } finally {
            clearTimeout(timer)
            signal?.removeEventListener('abort', onAbort)
          }
        }
        // 卸载中断不代表来源异常，不写入本次未完成的观测。
        if (signal?.aborted) throw abortReason(signal)
        if (observation.jobId === '') observation.jobId = definition.jobId
        if (!observation.observedAt) observation.observedAt = formatInstant(now)
        const execution = observation.execution
        if (execution != null) {
          if (execution.jobId === '') execution.jobId = definition.jobId
          if (!execution.observedAt) execution.observedAt = observation.observedAt
          if (source?.stableExecutionIds !== true || observation.error != null) {
            const previous = this.store.latestProtectionExecution(definition.jobId)
            if (previous != null && sameSnapshot(previous, execution, source?.listEvidenceKinds)) {
              execution.executionId = previous.executionId
            }
          }
        }
        try {
          this.store.persistProtectionObservation(observation)
        } catch (error) {
          throw new Error(`persist protection ${definition.jobId}: ${messageOf(error)}`)
        }
      }
      if (failures.length > 0) throw new ProtectionRefreshError(failures)
    } finally {
      this.refreshing = false
    }
  }
}
