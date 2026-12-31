import type { ProtectionDefinition, ProtectionObservation, ProtectionStatus } from '../model.js'
import type { ProtectionSource } from './protection.js'
import { nextAt } from './protection-time.js'
import { formatInstant } from '../time.js'
import {
  pointerString,
  attachAggregateError,
  newObservationExecution,
  observationFor,
  observedItem,
  aggregateObservedStatus
} from './protection-evidence.js'
import { messageOf } from '../util.js'
import type { CommandRunner } from './protection-command.js'
import { type KubeList, parseKubeList, rawKubeEvidence } from './kubernetes-objects.js'

export class ArgoCDSource implements ProtectionSource {
  readonly listEvidenceKinds = ['kubectl-application-list']

  constructor(private readonly run: CommandRunner) {}

  async collect(
    definition: ProtectionDefinition,
    now: Date,
    signal?: AbortSignal
  ): Promise<ProtectionObservation> {
    let raw: string
    try {
      raw = await this.run(
        'kubectl',
        ['--context', definition.source, '-n', 'argocd', 'get', 'applications.argoproj.io', '-o', 'json'],
        signal
      )
    } catch (error) {
      throw new Error(`read Argo CD applications: ${messageOf(error)}`)
    }
    let list: KubeList
    try {
      list = parseKubeList(raw, 'Argo CD applications')
    } catch (error) {
      throw new Error(`decode Argo CD applications: ${messageOf(error)}`)
    }
    const execution = newObservationExecution(
      definition,
      now,
      nextAt(definition.schedule, definition.timezone, now)
    )
    const observedAt = formatInstant(now)
    const listRun = pointerString(list.metadata.resourceVersion)
    execution.evidence = [
      {
        kind: 'kubectl-application-list',
        ref: `kubectl://${definition.source}/argocd/applications`,
        runId: listRun,
        observedAt,
        summary: 'Argo CD Application status'
      }
    ]
    execution.rawEvidence = rawKubeEvidence(list)
    if (list.items.length === 0) {
      const message = 'Argo CD returned no Application objects'
      execution.error = message
      execution.status = 'unknown'
      execution.condition = 'unknown'
      return observationFor(definition, execution, now)
    }
    for (const object of list.items) {
      // Argo 只暴露当前 sync/health 状态，没有逐次 reconciliation 结果；任务的证据等级是
      // `state`，投影不按完成时间计算 RPO。Synced/Healthy 是当前状态正常，其它状态需要关注。
      const { sync, health } = object.status
      let status: ProtectionStatus = sync.status === 'Synced' && health.status === 'Healthy' ? 'ok' : 'warn'
      if (health.status === 'Degraded' || health.status === 'Missing') status = 'fail'
      const objectID =
        object.metadata.namespace === ''
          ? object.metadata.name
          : `${object.metadata.namespace}/${object.metadata.name}`
      const summary = `${sync.status} / ${health.status}`.trim()
      execution.items.push(
        observedItem(
          objectID,
          'application',
          object.metadata.name,
          status,
          now,
          object.metadata.resourceVersion,
          `kubectl://${definition.source}/applications/${object.metadata.name}`,
          summary
        )
      )
    }
    const [status, condition] = aggregateObservedStatus(execution.items)
    execution.status = status
    execution.condition = condition
    attachAggregateError(execution)
    return observationFor(definition, execution, now)
  }
}
