/**
 * 服务图投影，移植 `internal/projection/graph.go`。
 *
 * 图是「inventory 声明」与「最新显式观测」的只读合并：
 * - 只有声明、没有观测的服务/关系是 `unknown`，不能当作正常；
 * - 过期观测（>2h）保留 `stale` 条件，`ok` 会降为 `warn`，绝不提升为健康；
 * - 声明被删除后，历史观测仍留在库里，但不再出现在投影中。
 */

import type {
  ConfigMetadata,
  Graph,
  GraphObservation as GraphObservationDTO,
  GraphRelation,
  GraphService,
  GraphStatus,
  Inventory
} from '../../types.js'
import type { GraphObservation, Status } from '../model.js'
import type { Store } from '../store.js'
import { buildOverviewNodes } from './overview.js'
import { formatTimeString, formatTimestamp, timeFromDate } from './time.js'

/** 观测状态 + 条件 → 对外图状态；stale 的 ok 必须降级为 warn。 */
function graphHealthStatus(status: Status | '', condition: GraphObservation['condition']): GraphStatus {
  if (condition === 'stale' && status === 'ok') return 'warn'
  if (status === '') return 'unknown'
  return status
}

/**
 * 观测展示，对应 Go `presentGraphObservation`。
 * 空字符串字段按 Go `omitempty` 省略；`evidence`/`endpoint` 为空时不输出。
 */
export function presentGraphObservation(value: GraphObservation): GraphObservationDTO {
  const presented: GraphObservationDTO = {
    type: value.observationType,
    resourceId: value.resourceId,
    condition: value.condition,
    module: value.module,
    target: value.target,
    runId: value.runId,
    observedAt: value.observedAt === '' ? '' : formatTimeString(value.observedAt)
  }
  if (value.resourceType !== '') presented.resourceType = value.resourceType
  if (value.relationFrom !== '') presented.relationFrom = value.relationFrom
  if (value.relationTo !== '') presented.relationTo = value.relationTo
  if (value.status !== '') presented.status = value.status
  if (value.evidence !== null && Object.keys(value.evidence).length > 0) {
    presented.evidence = value.evidence as GraphObservationDTO['evidence']
  }
  if (value.endpoint !== null) {
    presented.endpoint = {
      protocol: value.endpoint.protocol,
      host: value.endpoint.host,
      port: value.endpoint.port
    }
  }
  return presented
}

/** 服务图（带配置元数据），对应 Go `BuildGraphWithConfig`。 */
export function buildGraph(
  store: Store,
  inventory: Inventory,
  now: Date,
  config: ConfigMetadata
): Graph {
  const nodes = buildOverviewNodes(store, inventory, now)
  const observations = store.latestGraphObservations(now)

  const services: GraphService[] = (inventory.services ?? []).map((service) => {
    const observation = observations.find(
      (candidate) => candidate.observationType === 'service_status' && candidate.resourceId === service.id
    )
    if (observation === undefined) {
      return { ...service, status: 'unknown', condition: 'unknown', stale: false, observation: null }
    }
    return {
      ...service,
      status: graphHealthStatus(observation.status, observation.condition),
      condition: observation.condition,
      stale: observation.condition === 'stale',
      observation: presentGraphObservation(observation)
    }
  })

  const relations: GraphRelation[] = (inventory.relations ?? []).map((relation) => {
    const observation = observations.find(
      (candidate) =>
        candidate.observationType === 'relation_observed' &&
        candidate.relationFrom === relation.from &&
        candidate.relationTo === relation.to
    )
    if (observation === undefined) {
      return { ...relation, status: 'unknown', condition: 'unknown', stale: false, observation: null }
    }
    return {
      ...relation,
      status: graphHealthStatus(observation.status, observation.condition),
      condition: observation.condition,
      stale: observation.condition === 'stale',
      observation: presentGraphObservation(observation)
    }
  })

  return {
    generatedAt: formatTimestamp(timeFromDate(now)),
    config,
    nodes,
    services,
    relations,
    observations: observations.map((observation) => presentGraphObservation(observation))
  }
}
