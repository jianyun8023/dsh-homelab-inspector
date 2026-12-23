/**
 * 运行队列，对应 Go `internal/runner/queue.go`。
 *
 * 语义照搬：
 * - 手动巡检优先于定时巡检；同一时刻只执行一个 run（串行）。
 * - 入队时锁定当时的配置快照（version + inventory），之后 reload 不影响已排队
 *   与正在执行的 run。
 * - 定时巡检按「配置版本 + module/target 范围」去重，重复调度返回
 *   `scheduled_duplicate`。
 * - 队列关闭后拒绝新任务；关闭时取消正在执行的脚本，并把仍在排队的 run 标记为
 *   `collector_shutdown` 失败。
 * - 每个 module 的结果写 `persistModule`；超时、启动失败、契约错误等脚本级失败
 *   写 `persistModuleFailure`，并把失败原因汇总进 run.error。
 */
import path from 'node:path'
import { parseJsonl } from './contract.js'
import { validateRunRequest } from './inventory.js'
import type { Execution } from './executor.js'
import type { Store } from './store.js'
import type { CheckBinding, Inventory } from '../types.js'
import type { RunRequest, RunSource, RunStatus } from './model.js'

/** 引擎传入已绑定 DSH 宿主上下文的巡检执行器。 */
export type Executor = (
  file: string,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal
) => Promise<Execution>

/** 配置快照源：`config-snapshot.ts` 的 `SnapshotManager` 满足该结构。 */
export interface InventorySnapshot {
  version: string
  inventory: Inventory
  /** false 表示当前配置已降级（last-known-good 仍可读，但不能用来起新 run）。 */
  ok: boolean
}

export interface InventorySource {
  currentInventorySnapshot(): InventorySnapshot | null
}

/**
 * 入队请求：同时接受公开 API 的可选字段与引擎内部的 nullable 字段，
 * 与 `inventory.ts` 的 `RunRequestInput` 形状一致。内部统一归一化为
 * `model.RunRequest`（null 表示未指定）。
 */
export interface RunRequestInput {
  module?: string | null
  target?: string | null
}

export interface Enqueued {
  id: number
  position: number
  configVersion: string
}

export type QueueErrorCode =
  | 'queue_closed'
  | 'config_degraded'
  | 'invalid_run_request'
  | 'scheduled_duplicate'

/** 入队失败的显式错误；`code` 对应 Go 的 ErrClosed / ErrConfigDegraded 等。 */
export class QueueError extends Error {
  constructor(readonly code: QueueErrorCode, message: string) {
    super(message)
    this.name = 'QueueError'
  }
}

/** 已入队的 run：锁定入队时的 inventory 与配置版本。 */
export interface Job {
  id: number
  request: RunRequest
  source: RunSource
  inventory: Inventory
  version: string
}

/**
 * 校验手动巡检请求，语义与 Go `runner.ValidateRequest` 一致（含 module 前后
 * 空白拒绝、target 必须绑定到 module）。实现复用 `inventory.ts` 的同一份校验，
 * 避免两处规则漂移。
 */
export function validateRequest(request: RunRequestInput, inventory: Inventory): void {
  validateRunRequest(request, inventory)
}

/** 与 Go `store.JoinErrors` 一致：空数组返回 null，否则用 `;` 连接。 */
function joinErrors(values: string[]): string | null {
  return values.length === 0 ? null : values.join(';')
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

type RunWorkspace = (inventory: Inventory, run: (root: string) => Promise<void>) => Promise<void>

export class RunQueue {
  private readonly store: Store
  private readonly snapshots: InventorySource
  private readonly withWorkspace: RunWorkspace
  private readonly timeoutMs: number
  private readonly executor: Executor

  private manual: Job[] = []
  private scheduled: Job[] = []
  private running: Job | null = null
  private closed = false
  private started = false
  private wakePending = false
  private waiter: (() => void) | null = null
  private readonly controller = new AbortController()
  private loopPromise: Promise<void> | null = null

  constructor(
    store: Store,
    snapshots: InventorySource,
    withWorkspace: RunWorkspace,
    timeoutMs: number,
    executor: Executor
  ) {
    this.store = store
    this.snapshots = snapshots
    this.withWorkspace = withWorkspace
    this.timeoutMs = timeoutMs
    this.executor = executor
  }

  /** 启动串行执行循环。重复调用不会创建第二个循环。 */
  start(): void {
    if (this.started) return
    this.started = true
    this.loopPromise = this.loop()
  }

  /** 入队一次巡检；成功后返回 run id、队列位置与锁定的配置版本。 */
  async enqueue(request: RunRequestInput, source: RunSource): Promise<Enqueued> {
    if (this.closed) {
      throw new QueueError('queue_closed', 'run queue is closed')
    }
    const normalized: RunRequest = { module: request.module ?? null, target: request.target ?? null }
    const snapshot = this.snapshots.currentInventorySnapshot()
    if (snapshot === null || !snapshot.ok) {
      throw new QueueError('config_degraded', 'config is degraded')
    }
    const version = snapshot.version
    if (source === 'scheduled' && this.hasScheduled(normalized, version)) {
      throw new QueueError('scheduled_duplicate', 'scheduled run already queued')
    }
    try {
      validateRequest(normalized, snapshot.inventory)
    } catch (error) {
      throw new QueueError('invalid_run_request', `invalid run request: ${errorMessage(error)}`)
    }
    const id = this.store.createRun(source, normalized, new Date(), version)
    const job: Job = { id, request: normalized, source, inventory: snapshot.inventory, version }
    if (source === 'manual') this.manual.push(job)
    else this.scheduled.push(job)
    const position = this.position(id)
    this.wake()
    return { id, position, configVersion: version }
  }

  /**
   * 关闭队列：拒绝新任务、取消正在执行的脚本，并把仍在排队的 run 标记为失败。
   * 返回时执行循环已经结束（没有残留定时器或未处理的 Promise）。
   */
  async close(): Promise<void> {
    this.closed = true
    this.controller.abort()
    this.wake()
    if (this.loopPromise !== null) await this.loopPromise
  }

  private async loop(): Promise<void> {
    while (true) {
      const job = this.next()
      if (job === null) {
        await this.waitForWake()
        if (this.controller.signal.aborted) {
          this.failQueued('collector_shutdown')
          return
        }
        continue
      }
      await this.run(this.controller.signal, job)
      this.running = null
      if (this.controller.signal.aborted) {
        this.failQueued('collector_shutdown')
        return
      }
    }
  }

  /** 取下一个 job：手动优先，其次定时；取出的 job 记为正在执行。 */
  private next(): Job | null {
    let job: Job | undefined
    if (this.manual.length > 0) job = this.manual.shift()
    else if (this.scheduled.length > 0) job = this.scheduled.shift()
    if (job === undefined) return null
    this.running = job
    return job
  }

  /** 等待新任务或关闭信号；与 Go 的 `wake` 通道一样合并重复唤醒。 */
  private waitForWake(): Promise<void> {
    if (this.wakePending) {
      this.wakePending = false
      return Promise.resolve()
    }
    return new Promise<void>((resolve) => {
      this.waiter = resolve
    })
  }

  private wake(): void {
    const waiter = this.waiter
    this.waiter = null
    if (waiter !== null) waiter()
    else this.wakePending = true
  }

  /** 定时巡检去重：配置版本相同且 module/target 范围完全一致即视为重复。 */
  private hasScheduled(request: RunRequest, version: string): boolean {
    const matchScope = (job: Job): boolean => {
      if (job.version !== version) return false
      if (request.module === null && job.request.module === null) return true
      if (request.module !== null && job.request.module !== null && request.module === job.request.module) {
        if (request.target === null && job.request.target === null) return true
        if (request.target !== null && job.request.target !== null && request.target === job.request.target) {
          return true
        }
      }
      return false
    }
    if (this.scheduled.some(matchScope)) return true
    return this.running !== null && this.running.source === 'scheduled' && matchScope(this.running)
  }

  /** 队列位置：1 表示下一个执行；有 run 正在执行时整体后移一位。 */
  private position(id: number): number {
    let position = 1
    if (this.running !== null) position++
    for (const job of [...this.manual, ...this.scheduled]) {
      if (job.id === id) return position
      position++
    }
    return 0
  }

  private async run(signal: AbortSignal, job: Job): Promise<void> {
    try {
      this.store.startRun(job.id, new Date())
    } catch (error) {
      try {
        this.store.finishRun(job.id, 'failed', `start_run:${errorMessage(error)}`, false, new Date())
      } catch {
        // 与 Go 一致：启动失败后的收尾错误不再上报。
      }
      return
    }

    const result = { valid: false, failures: [] as string[] }
    try {
      await this.withWorkspace(job.inventory, root => this.runModules(signal, job, root, result))
    } catch (error) {
      result.failures.push(`run_workspace:${errorMessage(error)}`)
    }
    const status: RunStatus = result.failures.length > 0 ? 'failed' : 'finished'
    try {
      this.store.finishRun(job.id, status, joinErrors(result.failures), result.valid, new Date())
    } catch {
      // 与 Go 一致：结束 run 失败时不再抛出，避免中断执行循环。
    }
  }

  private async runModules(
    signal: AbortSignal, job: Job, root: string, result: { valid: boolean; failures: string[] }
  ): Promise<void> {
    const bindings = this.selectedBindings(job.request, job.inventory)
    const { failures } = result
    for (const binding of bindings) {
      let targets = binding.targets
      const args = ['--format=jsonl']
      if (job.request.target !== null) {
        targets = [job.request.target]
        args.push(job.request.target)
      }
      const file = path.join(root, 'checks', binding.module, 'check.sh')
      const execution = await this.executor(file, args, this.timeoutMs, signal)
      const raw = execution.stdout + execution.stderr
      if (execution.canceled) {
        failures.push(this.persistFailure(job.id, binding.module, targets, 'collector_shutdown', raw))
        break
      }
      if (execution.timedOut) {
        failures.push(this.persistFailure(job.id, binding.module, targets, 'timeout', raw))
        continue
      }
      if (execution.startError !== null) {
        failures.push(
          this.persistFailure(job.id, binding.module, targets, 'process_start', raw + execution.startError.message)
        )
        continue
      }
      let parsed
      try {
        parsed = parseJsonl(execution.stdout, binding.module, targets, execution.exitCode)
      } catch (error) {
        const failure = this.persistFailure(job.id, binding.module, targets, 'invalid_output', raw)
        failures.push(`${failure}:${errorMessage(error)}`)
        continue
      }
      let moduleValid: boolean
      try {
        moduleValid = this.store.persistModule(
          job.id,
          binding.module,
          parsed,
          raw,
          execution.exitCode,
          new Date()
        )
      } catch (error) {
        failures.push(`${binding.module}:persist:${errorMessage(error)}`)
        continue
      }
      result.valid ||= moduleValid
      if (parsed.moduleEnd.error !== null) {
        failures.push(`${binding.module}:${parsed.moduleEnd.error}`)
      }
    }
  }

  private persistFailure(runId: number, module: string, targets: string[], code: string, raw: string): string {
    try {
      this.store.persistModuleFailure(runId, module, targets, 2, code, raw, new Date())
    } catch (error) {
      return `${module}:persist_failure:${errorMessage(error)}`
    }
    return `${module}:${code}`
  }

  /** 请求指定的 module 绑定；未指定时按 inventory 声明顺序执行全部模块。 */
  private selectedBindings(request: RunRequest, inventory: Inventory): CheckBinding[] {
    if (request.module === null) return [...(inventory.checks ?? [])]
    const binding = (inventory.checks ?? []).find((candidate) => candidate.module === request.module)
    if (binding === undefined) return []
    return [binding]
  }

  /** 关闭时把仍在排队的 run 标记为失败（与 Go `failQueued` 一致）。 */
  private failQueued(code: string): void {
    const jobs = [...this.manual, ...this.scheduled]
    this.manual = []
    this.scheduled = []
    for (const job of jobs) {
      try {
        this.store.finishRun(job.id, 'failed', code, false, new Date())
      } catch {
        // 与 Go 一致：关闭期间落库失败不阻塞退出。
      }
    }
  }
}
