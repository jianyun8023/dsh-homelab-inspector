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
      // Argo 只暴露当前 sync/health 状态，没有最近一次 reconciliation 完成时间。
      // 因此即使 Synced/Healthy 也保持 warn，不能当作有 RPO 证据的备份成功。
      let status: ProtectionStatus = 'warn'
      if (object.status.health.status === 'Degraded' || object.status.health.status === 'Missing') {
        status = 'fail'
      }
      const objectID =
        object.metadata.namespace === ''
          ? object.metadata.name
          : `${object.metadata.namespace}/${object.metadata.name}`
      let summary = `${object.status.sync.status} / ${object.status.health.status}`.trim()
      if (status === 'warn') summary += '; reconciliation completion timestamp not exposed'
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
