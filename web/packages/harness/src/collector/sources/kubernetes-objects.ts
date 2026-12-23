import { rawString, parseJsonValue, asJsonObject, stringValue } from './protection-evidence.js'

// ---------------------------------------------------------------------------
// Kubernetes：Argo CD + Reflector（← kubernetes.go / kubernetes_metadata.go）
// ---------------------------------------------------------------------------

interface KubeObject {
  metadata: {
    name: string
    namespace: string
    resourceVersion: string
    annotations: Record<string, string>
  }
  status: {
    sync: { status: string }
    health: { status: string }
  }
}

export interface KubeList {
  kind: string
  metadata: { resourceVersion: string; continue?: string }
  items: KubeObject[]
}

function parseKubeObject(value: unknown, context: string): KubeObject {
  const record = asJsonObject(value, context)
  const metadata =
    record.metadata == null ? {} : asJsonObject(record.metadata, `${context} metadata`)
  const status = record.status == null ? {} : asJsonObject(record.status, `${context} status`)
  const sync = status.sync == null ? {} : asJsonObject(status.sync, `${context} status.sync`)
  const health = status.health == null ? {} : asJsonObject(status.health, `${context} status.health`)
  const annotations: Record<string, string> = {}
  if (metadata.annotations != null) {
    const rawAnnotations = asJsonObject(metadata.annotations, `${context} annotations`)
    for (const [key, annotation] of Object.entries(rawAnnotations)) {
      annotations[key] = stringValue(annotation)
    }
  }
  return {
    metadata: {
      name: stringValue(metadata.name),
      namespace: stringValue(metadata.namespace),
      resourceVersion: stringValue(metadata.resourceVersion),
      annotations
    },
    status: {
      sync: { status: stringValue(sync.status) },
      health: { status: stringValue(health.status) }
    }
  }
}

export function parseKubeList(raw: string, context: string): KubeList {
  const record = asJsonObject(parseJsonValue(raw), context)
  const metadata = record.metadata == null ? {} : asJsonObject(record.metadata, `${context} metadata`)
  const itemsValue = record.items
  if (itemsValue != null && !Array.isArray(itemsValue)) {
    throw new Error(`${context} items is not an array`)
  }
  const continuation = stringValue(metadata.continue)
  const result: KubeList = {
    kind: stringValue(record.kind),
    metadata: continuation === '' ? { resourceVersion: stringValue(metadata.resourceVersion) } : { resourceVersion: stringValue(metadata.resourceVersion), continue: continuation },
    items: (Array.isArray(itemsValue) ? itemsValue : []).map((item) => parseKubeObject(item, `${context} item`))
  }
  return result
}

export function rawKubeEvidence(list: KubeList): string {
  return rawString(list)
}
