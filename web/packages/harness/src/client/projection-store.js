import { isRunFinished, runResults } from './inspection.js'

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

  const publish = (patch) => {
    snapshot = { ...snapshot, ...patch }
    for (const listener of listeners) listener()
  }
  const call = (endpoint, payload = {}) => api.call(endpoint, payload)
  const messageOf = (result, fallback) => result?.error?.message || fallback

  // RPC 失败与调用异常在各加载器里处理相同：统一成 { value } 或 { error }。
  const request = async (endpoint, payload, fallback) => {
    try {
      const result = await call(endpoint, payload)
      return result.ok ? { value: result.value } : { error: messageOf(result, fallback) }
    } catch (cause) {
      return { error: cause instanceof Error ? cause.message : fallback }
    }
  }

  const refreshOverview = async () => {
    const { value, error } = await request('homelab/overview', {}, 'Collector 不可用')
    if (error !== undefined) {
      publish({ error })
      return
    }
    const previousVersion = snapshot.data?.config?.version
    publish({ data: value, error: null })
    const nextVersion = value?.config?.version
    if (previousVersion && nextVersion && previousVersion !== nextVersion) {
      await Promise.all([refreshInventory(), loadGraph()])
    }
  }

  const refreshInventory = async () => {
    const { value, error } = await request('homelab/inventory', {}, 'inventory 不可用')
    publish(error === undefined ? { inventory: value, inventoryError: null } : { inventoryError: error })
  }

  const loadGraph = async () => {
    publish({ graphLoading: true, graphError: null })
    const { value, error } = await request('homelab/graph', {}, '服务关系图不可用')
    if (error !== undefined) {
      publish({ graphLoading: false, graphError: error })
      return null
    }
    publish({ graph: value, graphLoading: false, graphError: null })
    return value
  }

  const loadHistory = async (payload = { limit: 80 }) => {
    publish({ historyLoading: true, historyError: null })
    const { value, error } = await request('homelab/history', payload, '历史数据不可用')
    if (error !== undefined) {
      publish({ history: [], historyMeta: null, historyLoading: false, historyError: error })
      return []
    }
    publish({ history: value.results, historyMeta: value, historyLoading: false, historyError: null })
    return value.results
  }

  const loadStorage = async (duration = 'week') => {
    const generation = ++storageGeneration
    publish({ storageLoading: true, storageError: null })
    const { value, error } = await request('homelab/storage', { duration }, 'Scrutiny 数据不可用')
    if (generation !== storageGeneration) return null
    if (error !== undefined) {
      publish({ storage: null, storageLoading: false, storageError: error })
      return null
    }
    publish({ storage: value, storageLoading: false, storageError: null })
    return value
  }

  const loadStorageDevice = async (source, id) => {
    const generation = ++diskGeneration
    publish({ storageDetail: null, storageDetailLoading: true, storageDetailError: null })
    const { value, error } = await request('homelab/storage-device', { source, id }, '磁盘历史不可用')
    if (generation !== diskGeneration) return null
    if (error !== undefined) {
      publish({ storageDetail: null, storageDetailLoading: false, storageDetailError: error })
      return null
    }
    publish({ storageDetail: value, storageDetailLoading: false, storageDetailError: null })
    return value
  }

  const loadProjection = async (runId) => {
    if (!runId) return null
    const generation = ++projectionGeneration
    publish({ projection: null, projectionRunId: runId, projectionLoading: true, projectionError: null })
    const { value, error } = await request('homelab/projection', { id: runId }, '历史投影不可用')
    if (generation !== projectionGeneration) return null
    if (error !== undefined) {
      publish({ projectionLoading: false, projectionError: error })
      return null
    }
    publish({ projection: value, projectionRunId: runId, projectionLoading: false, projectionError: null })
    return value
  }

  const clearProjection = () => {
    projectionGeneration++
    publish({ projection: null, projectionRunId: null, projectionError: null, projectionLoading: false })
  }

  const loadProtection = async (window = '24h', refresh = false) => {
    publish({ protectionLoading: true, protectionError: null })
    const { value, error } = await request('homelab/protection', { window, refresh }, '备份与同步数据不可用')
    if (error !== undefined) {
      publish({ protection: null, protectionLoading: false, protectionError: error })
      return null
    }
    publish({ protection: value, protectionLoading: false, protectionError: value?.refreshError || null })
    return value
  }

  const loadProtectionDetail = async (jobId, window = '24h', refresh = false) => {
    if (!jobId) return null
    publish({ protectionDetail: null, protectionDetailLoading: true, protectionDetailError: null })
    const { value, error } = await request('homelab/protection-job', { jobId, window, refresh }, '保护任务详情不可用')
    if (error !== undefined) {
      publish({ protectionDetail: null, protectionDetailLoading: false, protectionDetailError: error })
      return null
    }
    publish({ protectionDetail: value, protectionDetailLoading: false, protectionDetailError: null })
    return value
  }

  const normalizeRun = (value, fallback) => ({
    ...fallback,
    id: value.id,
    source: value.source,
    module: value.module ?? fallback.module,
    target: value.target ?? fallback.target,
    status: value.status,
    queuedAt: value.queuedAt ?? fallback.queuedAt,
    startedAt: value.startedAt ?? null,
    finishedAt: value.finishedAt ?? null,
    error: value.error ?? null,
    valid: Boolean(value.valid),
    configVersion: value.configVersion ?? fallback.configVersion ?? null,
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
    const { value, error } = await request('homelab/run-status', { id }, '任务状态读取失败')
    if (users === 0 || generation !== runGeneration || snapshot.activeRun?.id !== id) return
    if (error !== undefined) {
      publish({ activeRun: { ...snapshot.activeRun, pollError: error } })
      scheduleRunPoll(id, generation)
      return
    }
    const activeRun = normalizeRun(value, snapshot.activeRun)
    publish({ activeRun })
    if (isRunFinished(activeRun)) {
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
      if (users === 1 && snapshot.activeRun && !isRunFinished(snapshot.activeRun)) {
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
      if (snapshot.activeRun && !isRunFinished(snapshot.activeRun)) {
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
        configVersion: result.value.configVersion ?? null,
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
