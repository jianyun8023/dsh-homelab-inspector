import { runResults } from './inspection.js'

export function createProjectionStore(api, options = {}) {
  const overviewPollMs = options.overviewPollMs ?? 5000
  const runPollMs = options.runPollMs ?? 1000
  const setIntervalFn = options.setInterval ?? setInterval
  const clearIntervalFn = options.clearInterval ?? clearInterval
  const setTimeoutFn = options.setTimeout ?? setTimeout
  const clearTimeoutFn = options.clearTimeout ?? clearTimeout
  let snapshot = {
    data: null,
    inventory: null,
    graph: null,
    history: [],
    historyMeta: null,
    error: null,
    inventoryError: null,
    graphError: null,
    graphLoading: false,
    historyError: null,
    historyLoading: false,
    storage: null,
    storageError: null,
    storageLoading: false,
    storageDetail: null,
    storageDetailError: null,
    storageDetailLoading: false,
    protection: null,
    protectionError: null,
    protectionLoading: false,
    protectionDetail: null,
    protectionDetailError: null,
    protectionDetailLoading: false,
    projection: null,
    projectionRunId: null,
    projectionError: null,
    projectionLoading: false,
    activeRun: null
  }
  let overviewTimer = null
  let runTimer = null
  let runGeneration = 0
  let projectionGeneration = 0
  let storageGeneration = 0
  let diskGeneration = 0
  let users = 0
  const listeners = new Set()
  const terminalStatuses = new Set(['finished', 'failed'])

  const publish = (patch) => {
    snapshot = { ...snapshot, ...patch }
    for (const listener of listeners) listener()
  }
  const call = (endpoint, payload = {}) => api.call(endpoint, payload)
  const messageOf = (result, fallback) => result?.error?.message || fallback

  const refreshOverview = async () => {
    try {
      const result = await call('homelab/overview')
      if (!result.ok) {
        publish({ data: snapshot.data, error: messageOf(result, 'Collector 不可用') })
        return
      }
      const previousVersion = snapshot.data?.config?.version
      publish({ data: result.value, error: null })
      const nextVersion = result.value?.config?.version
      if (previousVersion && nextVersion && previousVersion !== nextVersion) {
        await Promise.all([refreshInventory(), loadGraph()])
      }
    } catch (cause) {
      publish({ data: snapshot.data, error: cause instanceof Error ? cause.message : 'Collector 不可用' })
    }
  }

  const refreshInventory = async () => {
    try {
      const result = await call('homelab/inventory')
      publish(result.ok
        ? { inventory: result.value, inventoryError: null }
        : { inventory: snapshot.inventory, inventoryError: messageOf(result, 'inventory 不可用') })
    } catch (cause) {
      publish({ inventory: snapshot.inventory, inventoryError: cause instanceof Error ? cause.message : 'inventory 不可用' })
    }
  }

  const loadGraph = async () => {
    publish({ graphLoading: true, graphError: null })
    try {
      const result = await call('homelab/graph')
      if (!result.ok) {
        publish({ graph: snapshot.graph, graphLoading: false, graphError: messageOf(result, '服务关系图不可用') })
        return null
      }
      publish({ graph: result.value, graphLoading: false, graphError: null })
      return result.value
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : '服务关系图不可用'
      publish({ graph: snapshot.graph, graphLoading: false, graphError: message })
      return null
    }
  }

  const loadHistory = async (payload = { limit: 80 }) => {
    publish({ historyLoading: true, historyError: null })
    try {
      const result = await call('homelab/history', payload)
      if (!result.ok) {
        publish({ history: [], historyMeta: null, historyLoading: false, historyError: messageOf(result, '历史数据不可用') })
        return []
      }
      const history = Array.isArray(result.value) ? result.value : (Array.isArray(result.value?.results) ? result.value.results : [])
      const historyMeta = Array.isArray(result.value) ? null : result.value
      publish({ history, historyMeta, historyLoading: false, historyError: null })
      return history
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : '历史数据不可用'
      publish({ history: [], historyMeta: null, historyLoading: false, historyError: message })
      return []
    }
  }

  const loadStorage = async (duration = 'week') => {
    const generation = ++storageGeneration
    publish({ storageLoading: true, storageError: null })
    try {
      const result = await call('homelab/storage', { duration })
      if (generation !== storageGeneration) return null
      if (!result.ok) {
        publish({ storage: null, storageLoading: false, storageError: messageOf(result, 'Scrutiny 数据不可用') })
        return null
      }
      publish({ storage: result.value, storageLoading: false, storageError: null })
      return result.value
    } catch (cause) {
      if (generation !== storageGeneration) return null
      const message = cause instanceof Error ? cause.message : 'Scrutiny 数据不可用'
      publish({ storage: null, storageLoading: false, storageError: message })
      return null
    }
  }

  const loadStorageDevice = async (source, id) => {
    const generation = ++diskGeneration
    publish({ storageDetail: null, storageDetailLoading: true, storageDetailError: null })
    try {
      const result = await call('homelab/storage-device', { source, id })
      if (generation !== diskGeneration) return null
      if (!result.ok) {
        publish({ storageDetail: null, storageDetailLoading: false, storageDetailError: messageOf(result, '磁盘历史不可用') })
        return null
      }
      publish({ storageDetail: result.value, storageDetailLoading: false, storageDetailError: null })
      return result.value
    } catch (cause) {
      if (generation !== diskGeneration) return null
      const message = cause instanceof Error ? cause.message : '磁盘历史不可用'
      publish({ storageDetail: null, storageDetailLoading: false, storageDetailError: message })
      return null
    }
  }

  const loadProjection = async (runId) => {
    if (!runId) return null
    const generation = ++projectionGeneration
    publish({ projection: null, projectionRunId: runId, projectionLoading: true, projectionError: null })
    try {
      const result = await call('homelab/projection', { id: runId })
      if (generation !== projectionGeneration) return null
      if (!result.ok) {
        publish({ projectionLoading: false, projectionError: messageOf(result, '历史投影不可用') })
        return null
      }
      publish({ projection: result.value, projectionRunId: runId, projectionLoading: false, projectionError: null })
      return result.value
    } catch (cause) {
      if (generation !== projectionGeneration) return null
      const message = cause instanceof Error ? cause.message : '历史投影不可用'
      publish({ projectionLoading: false, projectionError: message })
      return null
    }
  }

  const clearProjection = () => {
    projectionGeneration++
    publish({ projection: null, projectionRunId: null, projectionError: null, projectionLoading: false })
  }

  const loadProtection = async (window = '24h', refresh = false) => {
    publish({ protectionLoading: true, protectionError: null })
    try {
      const result = await call('homelab/protection', { window, refresh })
      if (!result.ok) {
        publish({ protection: null, protectionLoading: false, protectionError: messageOf(result, '备份与同步数据不可用') })
        return null
      }
      publish({ protection: result.value, protectionLoading: false, protectionError: result.value?.refreshError || null })
      return result.value
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : '备份与同步数据不可用'
      publish({ protection: null, protectionLoading: false, protectionError: message })
      return null
    }
  }

  const loadProtectionDetail = async (jobId, window = '24h', refresh = false) => {
    if (!jobId) return null
    publish({ protectionDetail: null, protectionDetailLoading: true, protectionDetailError: null })
    try {
      const result = await call('homelab/protection-job', { jobId, window, refresh })
      if (!result.ok) {
        publish({ protectionDetail: null, protectionDetailLoading: false, protectionDetailError: messageOf(result, '保护任务详情不可用') })
        return null
      }
      publish({ protectionDetail: result.value, protectionDetailLoading: false, protectionDetailError: null })
      return result.value
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : '保护任务详情不可用'
      publish({ protectionDetail: null, protectionDetailLoading: false, protectionDetailError: message })
      return null
    }
  }

  const normalizeRun = (value, fallback) => ({
    ...fallback,
    id: value.id,
    source: value.source,
    module: value.module ?? value.requested_module ?? fallback.module,
    target: value.target ?? value.requested_target ?? fallback.target,
    status: value.status,
    queuedAt: value.queuedAt ?? value.queued_at ?? fallback.queuedAt,
    startedAt: value.startedAt ?? value.started_at ?? null,
    finishedAt: value.finishedAt ?? value.finished_at ?? null,
    error: value.error ?? null,
    valid: Boolean(value.valid),
    configVersion: value.configVersion ?? value.config_version ?? fallback.configVersion ?? 'legacy-unknown',
    pollError: null
  })
  const clearRunTimer = () => {
    if (runTimer !== null) clearTimeoutFn(runTimer)
    runTimer = null
  }
  const scheduleRunPoll = (id, generation, delay = runPollMs) => {
    if (users === 0 || generation !== runGeneration) return
    clearRunTimer()
    runTimer = setTimeoutFn(() => {
      runTimer = null
      void pollRun(id, generation)
    }, delay)
  }
  const pollRun = async (id, generation) => {
    if (users === 0 || generation !== runGeneration || snapshot.activeRun?.id !== id) return
    let result
    try {
      result = await call('homelab/run-status', { id })
    } catch (cause) {
      result = { ok: false, error: { message: cause instanceof Error ? cause.message : '任务状态读取失败' } }
    }
    if (users === 0 || generation !== runGeneration || snapshot.activeRun?.id !== id) return
    if (!result.ok) {
      publish({ activeRun: { ...snapshot.activeRun, pollError: messageOf(result, '任务状态读取失败') } })
      scheduleRunPoll(id, generation)
      return
    }
    const activeRun = normalizeRun(result.value, snapshot.activeRun)
    publish({ activeRun })
    if (terminalStatuses.has(activeRun.status)) {
      clearRunTimer()
      void refreshOverview()
      void loadGraph()
    } else {
      scheduleRunPoll(id, generation)
    }
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    start() {
      users++
      if (overviewTimer === null) {
        void refreshOverview()
        void refreshInventory()
        void loadGraph()
        overviewTimer = setIntervalFn(refreshOverview, overviewPollMs)
      }
      if (users === 1 && snapshot.activeRun && !terminalStatuses.has(snapshot.activeRun.status)) {
        runGeneration++
        scheduleRunPoll(snapshot.activeRun.id, runGeneration, 0)
      }
      let stopped = false
      return () => {
        if (stopped) return
        stopped = true
        users--
        if (users === 0) {
          if (overviewTimer !== null) clearIntervalFn(overviewTimer)
          overviewTimer = null
          runGeneration++
          clearRunTimer()
        }
      }
    },
    refresh: refreshOverview,
    refreshInventory,
    loadGraph,
    loadHistory,
    loadStorage,
    loadStorageDevice,
    loadProtection,
    loadProtectionDetail,
    loadProjection,
    clearProjection,
    // 单次证据不更新历史页的窗口、选中项或当前投影。
    async readRunResults({ id, target, module, startedAt, finishedAt }) {
      if (!startedAt) {
        const status = await call('homelab/run-status', { id })
        if (!status.ok) throw new Error(messageOf(status, '无法读取巡检时间'))
        startedAt = status.value.startedAt
        finishedAt = status.value.finishedAt
      }
      if (!startedAt) throw new Error('该次巡检没有开始时间')
      // 巡检脚本的时间标记只精确到秒，不能按入库毫秒数截掉首条记录。
      const since = new Date(Math.floor(Date.parse(startedAt) / 1000) * 1000).toISOString()
      const payload = { since, limit: 200 }
      if (Date.parse(finishedAt) > Date.parse(since)) payload.end = finishedAt
      if (module) payload.module = module
      if (target) payload.target = target
      const history = await call('homelab/history', payload)
      if (!history.ok) throw new Error(messageOf(history, '无法读取本次结果'))
      return runResults({ id, module, target }, history.value)
    },
    async target(target) {
      const result = await call('homelab/target', { target })
      if (!result.ok) throw new Error(messageOf(result, '详情加载失败'))
      return result.value
    },
    async ackAnomaly(id, duration, note) {
      const result = await call('homelab/ack-anomaly', { id, duration, note: note || undefined })
      if (!result.ok) throw new Error(messageOf(result, '确认异常失败'))
      await refreshOverview()
      return result.value
    },
    async unackAnomaly(id) {
      const result = await call('homelab/unack-anomaly', { id })
      if (!result.ok) throw new Error(messageOf(result, '取消确认失败'))
      await refreshOverview()
      return result.value
    },
    async run(module, target, event) {
      if (snapshot.activeRun && !terminalStatuses.has(snapshot.activeRun.status)) {
        throw new Error(`巡检 #${snapshot.activeRun.id} 尚未结束`)
      }
      const request = { module: module ?? undefined, target: target ?? undefined }
      const result = await call('homelab/run', request)
      if (!result.ok) throw new Error(messageOf(result, '巡检排队失败'))
      runGeneration++
      clearRunTimer()
      const activeRun = {
        id: result.value.id,
        review: event && { checkId: event.checkId, lastRunId: event.lastRunId, lastStatus: event.lastStatus },
        position: result.value.position,
        source: 'manual',
        module: request.module,
        target: request.target,
        configVersion: result.value.configVersion ?? 'legacy-unknown',
        status: 'queued',
        queuedAt: null,
        startedAt: null,
        finishedAt: null,
        error: null,
        valid: false,
        pollError: null
      }
      publish({ activeRun })
      if (users > 0) scheduleRunPoll(activeRun.id, runGeneration, 0)
      return activeRun
    }
  }
}
