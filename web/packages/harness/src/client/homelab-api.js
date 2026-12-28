export function createHomelabApi(remote) {
  return {
    call(endpoint, payload = {}) {
      switch (endpoint) {
        case 'homelab/engine-status': return remote['engine-status']()
        case 'homelab/config-read': return remote['config-read']()
        case 'homelab/config-validate': return remote['config-validate'](payload)
        case 'homelab/config-save': return remote['config-save'](payload)
        case 'homelab/config-history': return remote['config-history'](payload)
        case 'homelab/config-draft': return remote['config-draft'](payload)
        case 'homelab/overview': return remote.overview()
        case 'homelab/inventory': return remote.inventory()
        case 'homelab/graph': return remote.graph()
        case 'homelab/observability-context': return remote['observability-context'](payload)
        case 'homelab/metrics-read': return remote['metrics-read'](payload)
        case 'homelab/logs-read': return remote['logs-read'](payload)
        case 'homelab/target': return remote.target(payload)
        case 'homelab/history': return remote.history(payload)
        case 'homelab/storage': return remote.storage(payload)
        case 'homelab/storage-device': return remote['storage-device'](payload)
        case 'homelab/storage-read': return remote['storage-read'](payload)
        case 'homelab/protection': return remote.protection(payload)
        case 'homelab/protection-job': return remote['protection-job'](payload)
        case 'homelab/protection-history': return remote['protection-history'](payload)
        case 'homelab/protection-execution': return remote['protection-execution'](payload)
        case 'homelab/run': return remote.run(payload)
        case 'homelab/run-status': return remote['run-status'](payload)
        case 'homelab/projection': return remote.projection(payload)
        case 'homelab/ack-anomaly': return remote['ack-anomaly'](payload)
        case 'homelab/unack-anomaly': return remote['unack-anomaly'](payload)
        default: throw new Error(`未知 Homelab Remote：${endpoint}`)
      }
    }
  }
}
