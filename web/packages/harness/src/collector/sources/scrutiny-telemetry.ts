import type { StorageDisk, StorageDuration, StorageOverview } from '../../types.js'
import type {
  ProtectionDefinition,
  ProtectionObservation,
  ProtectionObject,
  ProtectionStatus
} from '../model.js'
import type { ProtectionSource } from './protection.js'
import { nextAt } from './protection-time.js'
import { formatInstant } from '../time.js'
import {
  safeRawString,
  attachAggregateError,
  newObservationExecution,
  observationFor,
  observedItem,
  aggregateObservedStatus
} from './protection-evidence.js'
import { messageOf } from '../util.js'

// ---------------------------------------------------------------------------
// Scrutiny 遥测（← scrutiny.go）
// ---------------------------------------------------------------------------

/** Scrutiny 客户端最小接口，便于注入 `sources/scrutiny.ts` 的 ScrutinyClient。 */
export interface ScrutinyOverviewSource {
  overview(duration: StorageDuration, signal?: AbortSignal): Promise<StorageOverview>
}

/** 返回硬盘匹配到的登记对象：硬盘 id，或 `host:<host_id>` 选中该主机的全部硬盘；不按主机名猜测。 */
function matchedScrutinyObjects(disk: StorageDisk, expected: Map<string, ProtectionObject>): string[] {
  const matched: string[] = []
  if (expected.has(disk.id)) matched.push(disk.id)
  for (const id of expected.keys()) {
    if (id.startsWith('host:') && id.slice('host:'.length).toLowerCase() === disk.hostId.toLowerCase()) matched.push(id)
  }
  return matched
}

function optionalTimeID(value: string | null): string {
  return value ?? ''
}

/**
 * Scrutiny 来源：读取集中采集摘要，按磁盘 collectorDate、设备状态和 RPO 判定。
 * 这是遥测上传任务，不计入备份成功；旧/缺失 collectorDate 或设备状态失败必须显式暴露。
 */
export class ScrutinySource implements ProtectionSource {
  constructor(private readonly client: ScrutinyOverviewSource | null) {}

  async collect(
    definition: ProtectionDefinition,
    now: Date,
    signal?: AbortSignal
  ): Promise<ProtectionObservation> {
    if (this.client == null) throw new Error('Scrutiny client is not configured')
    let value: StorageOverview
    try {
      value = await this.client.overview('week', signal)
    } catch (error) {
      throw new Error(`read Scrutiny overview: ${messageOf(error)}`)
    }
    const execution = newObservationExecution(
      definition,
      now,
      nextAt(definition.schedule, definition.timezone, now)
    )
    const observedAt = formatInstant(now)
    execution.evidence = [
      {
        kind: 'scrutiny-summary',
        ref: `scrutiny://${definition.target}/api/summary`,
        runId: null,
        observedAt,
        summary: 'Scrutiny centralized disk data'
      }
    ]
    execution.rawEvidence = safeRawString(value)

    const expected = new Map<string, ProtectionObject>()
    for (const object of definition.included) expected.set(object.id, object)
    // 执行级完成时间只跟随最新的 collectorDate（Go 只在更新时覆盖）。
    let executionFinishedAt: Date | null = null
    // 登记对象被覆盖 = 至少一块硬盘匹配到它（硬盘 id 或 host: 选择器）。
    const covered = new Set<string>()
    for (const disk of value.disks) {
      const matched = matchedScrutinyObjects(disk, expected)
      if (matched.length === 0) continue
      for (const id of matched) covered.add(id)
      const collectedAt = disk.collectedAt == null ? null : new Date(disk.collectedAt)
      if (collectedAt != null && Number.isNaN(collectedAt.getTime())) {
        throw new Error(`Scrutiny disk ${disk.id} has an invalid collector timestamp`)
      }
      let status: ProtectionStatus = 'ok'
      let message = 'Scrutiny collector data is within the configured observation window'
      if (disk.deviceStatus !== 0) {
        status = 'fail'
        message = `device status ${disk.deviceStatus}`
      } else if (collectedAt == null) {
        status = 'unknown'
        message = 'Scrutiny has no collector timestamp'
      } else if (
        definition.rpoSeconds != null &&
        now.getTime() - collectedAt.getTime() > definition.rpoSeconds * 1000
      ) {
        status = 'fail'
        message = 'Scrutiny collector data is beyond the RPO'
      }
      const name = disk.label != null && disk.label !== '' ? disk.label : `${disk.hostId} / ${disk.deviceName}`
      const item = observedItem(
        disk.id,
        'disk',
        name,
        status,
        now,
        optionalTimeID(disk.collectedAt),
        `scrutiny://${definition.target}/device/${disk.id}`,
        message
      )
      if (collectedAt != null) {
        item.startedAt = formatInstant(collectedAt)
        item.finishedAt = formatInstant(collectedAt)
        item.durationSeconds = 0
        if (executionFinishedAt == null || collectedAt.getTime() > executionFinishedAt.getTime()) {
          executionFinishedAt = collectedAt
          execution.startedAt = formatInstant(collectedAt)
          execution.finishedAt = formatInstant(collectedAt)
          execution.durationSeconds = 0
        }
      }
      execution.items.push(item)
    }
    for (const object of definition.included) {
      if (covered.has(object.id)) continue
      const message = 'Scrutiny did not return this registered object'
      execution.items.push({
        objectId: object.id,
        objectType: object.kind,
        name: object.name,
        status: 'unknown',
        startedAt: null,
        finishedAt: null,
        durationSeconds: null,
        error: message,
        runId: null,
        observedAt,
        evidence: [
          {
            kind: 'scrutiny-summary',
            ref: `scrutiny://${definition.target}/api/summary`,
            runId: null,
            observedAt,
            summary: message
          }
        ]
      })
    }
    if (execution.items.length === 0) {
      const message = 'Scrutiny returned no registered objects'
      execution.error = message
      execution.status = 'unknown'
      execution.condition = 'unknown'
      return observationFor(definition, execution, now)
    }
    const [status, condition] = aggregateObservedStatus(execution.items)
    execution.status = status
    execution.condition = condition
    attachAggregateError(execution)
    return observationFor(definition, execution, now)
  }
}
