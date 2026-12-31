import * as React from 'react'
import { MantineProvider, createTheme } from '@mantine/core'
import { IconLayoutDashboard } from '@tabler/icons-react'
import mantineStyles from '@mantine/core/styles.css'
import xyflowStyles from '@xyflow/react/dist/style.css'
import styles from './styles.css'
import protectionStyles from './protection.css'
import configStyles from './config-editor.css'
import workspaceStyles from './config-workspace.css'
import { TYPERT_REMOTE } from '../../lib/typert.remote-client.js'
import { createHomelabApi } from './homelab-api.js'
import { createConfigApi } from './config-api.js'
import { createEngineStatusLoader } from './engine-status.js'
import { createProjectionStore } from './projection-store.js'
import { createSchemeStore, NwSchemeContext } from './theme.js'
import { Cockpit } from './components/Cockpit.jsx'
import { ToolCard } from './components/ToolCard.jsx'
import { Settings } from './components/Settings.jsx'
import { createPanelNavigation, analysisPrompt, inventoryDraftPrompt } from './panel-routes.js'
import { TOOL_TITLES } from './tool-record.js'

const demoMode = __NESTWATCH_DEMO_MODE__
const demoFixture = __NESTWATCH_DEMO_DATA__
const theme = createTheme({
  primaryColor: 'cyan',
  defaultRadius: 'md',
  fontFamily: '-apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", "Segoe UI", sans-serif',
  headings: { fontFamily: '-apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", "Segoe UI", sans-serif' },
  fontFamilyMonospace: 'ui-monospace, SFMono-Regular, Menlo, "Cascadia Mono", monospace'
})
const injectedStyles = `${mantineStyles}\n${xyflowStyles}\n${styles}\n${protectionStyles}\n${configStyles}\n${workspaceStyles}`

function ensureStyles(ctx) {
  const tag = document.createElement('style')
  tag.setAttribute('data-nestwatch', '')
  tag.textContent = injectedStyles
  document.head.appendChild(tag)
  ctx.effect(() => () => tag.remove())
}

function createDemoApi(fixture) {
  let polls = 0
  let runId = 9000
  let request
  const reference = fixture.history.filter((row) => row.runId === 7001)
  const runOutcome = fixture.runOutcome || { status: 'finished', error: null, valid: true }
  return { async call(endpoint, payload) {
    if (endpoint === 'homelab/overview') return { ok: true, value: fixture.overview }
    if (endpoint === 'homelab/inventory') return { ok: true, value: fixture.inventory }
    if (endpoint === 'homelab/graph') return { ok: true, value: fixture.graph || { generatedAt: fixture.overview.generatedAt, nodes: fixture.overview.nodes, services: fixture.inventory.services || [], relations: fixture.inventory.relations || [], observations: [] } }
    if (endpoint === 'homelab/history') {
      const matches = fixture.history.filter((row) =>
        (!payload.module || row.module === payload.module) && (!payload.target || row.target === payload.target) &&
        (!payload.since || Date.parse(row.observedAt) >= Date.parse(payload.since)) &&
        (!payload.end || Date.parse(row.observedAt) <= Date.parse(payload.end)))
      const results = matches.slice(0, payload.limit || 80)
      const groups = new Map()
      for (const result of results) {
        const start = new Date(Math.floor(Date.parse(result.observedAt) / 3600000) * 3600000).toISOString()
        const bucket = groups.get(start) || { start, end: new Date(Date.parse(start) + 3600000).toISOString(), count: 0, status: 'ok', statusCounts: { ok: 0, warn: 0, fail: 0 }, evidenceMode: 'representative', evidence: [] }
        bucket.count += 1; bucket.statusCounts[result.status] = (bucket.statusCounts[result.status] || 0) + 1
        if (({ fail: 2, warn: 1, ok: 0 }[result.status] || 0) > ({ fail: 2, warn: 1, ok: 0 }[bucket.status] || 0)) bucket.status = result.status
        bucket.evidence.push({ runId: result.runId, module: result.module, target: result.target, checkId: '', status: result.status, observedAt: result.observedAt, configVersion: result.configVersion || 'demo-config' })
        groups.set(start, bucket)
      }
      return { ok: true, value: { start: results.at(-1)?.observedAt || new Date().toISOString(), end: results[0]?.observedAt || new Date().toISOString(), granularity: '1h', bucketSeconds: 3600, bucketsComplete: true, complete: results.length === matches.length, truncated: results.length < matches.length, totalCount: matches.length, returnedCount: results.length, results, buckets: [...groups.values()] } }
    }
    if (endpoint === 'homelab/engine-status') return { ok: true, value: fixture.engineStatus }
    if (endpoint === 'homelab/storage') return { ok: true, value: { ...fixture.storage, duration: payload?.duration || 'week' } }
    if (endpoint === 'homelab/storage-device') return fixture.storageDetails[`${payload?.source}:${payload?.id}`] ? { ok: true, value: fixture.storageDetails[`${payload.source}:${payload.id}`] } : { ok: false, error: { message: 'DEMO 磁盘不存在' } }
    if (endpoint === 'homelab/protection') return { ok: true, value: { ...fixture.protection, window: payload?.window || '24h' } }
    if (endpoint === 'homelab/protection-job') return fixture.protectionDetails[payload?.jobId] ? { ok: true, value: fixture.protectionDetails[payload.jobId] } : { ok: false, error: { message: 'DEMO 保护任务不存在' } }
    if (endpoint === 'homelab/protection-history') return fixture.protectionDetails[payload?.jobId] ? { ok: true, value: fixture.protectionDetails[payload.jobId] } : { ok: false, error: { message: 'DEMO 保护任务不存在' } }
    if (endpoint === 'homelab/protection-execution') {
      const detail = Object.values(fixture.protectionDetails).find((item) => item.executions.some((execution) => execution.executionId === payload?.executionId))
      const execution = detail?.executions.find((item) => item.executionId === payload?.executionId)
      return execution ? { ok: true, value: execution } : { ok: false, error: { message: 'DEMO 执行记录不存在' } }
    }
    if (endpoint === 'homelab/target') return fixture.details[payload?.target] ? { ok: true, value: fixture.details[payload.target] } : { ok: false, error: { message: 'DEMO 节点不存在' } }
    if (endpoint === 'homelab/run') {
      polls = 0
      request = payload
      return { ok: true, value: { id: ++runId, position: 1 } }
    }
    if (endpoint === 'homelab/projection') {
      if (fixture.projectionErrors?.[payload?.id]) return { ok: false, error: { message: fixture.projectionErrors[payload.id] } }
      const history = fixture.history.filter((result) => result.runId === payload?.id)
      if (!history.length) return { ok: false, error: { message: 'DEMO run 不存在' } }
      const generatedAt = history.reduce((latest, result) => result.observedAt > latest ? result.observedAt : latest, history[0].observedAt)
      return { ok: true, value: {
        ...fixture.overview,
        generatedAt,
        running: null,
        queued: [],
        anomalies: fixture.overview.anomalies.filter((anomaly) => anomaly.openedAt <= generatedAt)
      } }
    }
    if (endpoint === 'homelab/ack-anomaly' || endpoint === 'homelab/unack-anomaly') {
      const anomaly = fixture.overview.anomalies.find((item) => item.id === payload?.id)
      if (!anomaly) return { ok: false, error: { message: 'DEMO 异常不存在' } }
      if (endpoint === 'homelab/ack-anomaly') {
        const duration = payload?.duration
        if (!['7d', '30d', 'forever'].includes(duration)) return { ok: false, error: { message: 'duration must be 7d, 30d, or forever' } }
        const days = duration === '7d' ? 7 : duration === '30d' ? 30 : 0
        anomaly.acknowledged = true
        anomaly.ackExpiresAt = days ? new Date(Date.now() + days * 86400000).toISOString() : null
        anomaly.ackNote = payload?.note || null
      } else {
        anomaly.acknowledged = false
        anomaly.ackExpiresAt = null
        anomaly.ackNote = null
      }
      return { ok: true, value: anomaly }
    }
    if (endpoint === 'homelab/run-status') {
      if (payload.id !== runId) {
        const row = fixture.history.find((item) => item.runId === payload.id)
        if (!row) return { ok: false, error: { message: 'DEMO run 不存在' } }
        return { ok: true, value: { id: payload.id, status: 'finished', valid: true, startedAt: row.observedAt, finishedAt: row.observedAt } }
      }
      const at = (seconds) => new Date(Date.parse('2026-08-24T12:30:00Z') + (runId - 9000) * 60000 + seconds * 1000).toISOString()
      const finished = ++polls > 1
      if (polls === 2 && runOutcome.valid) {
        // DEMO 也按请求范围生成独立记录，避免把全量结果当作单设备复查。
        for (const row of reference) {
          if ((request.module && request.module !== row.module) || (request.target && request.target !== row.target)) continue
          const result = { ...row, runId, observedAt: at(3) }
          fixture.history.unshift(result)
          const latest = fixture.details[row.target]?.latest.find((item) => item.module === row.module)
          if (latest) Object.assign(latest, { runId, observedAt: result.observedAt })
          for (const event of fixture.overview.anomalies) {
            if (event.module === row.module && event.target === row.target) event.lastRunId = runId
          }
        }
      }
      return { ok: true, value: {
        id: runId, source: 'manual', ...request, status: finished ? runOutcome.status : 'running',
        queuedAt: at(0), startedAt: at(1), finishedAt: finished ? at(4) : null,
        error: finished ? runOutcome.error : null, valid: finished && runOutcome.valid
      } }
    }
    return { ok: false, error: { message: `未知 DEMO RPC：${endpoint}` } }
  } }
}

export const name = 'homelab-harness'
function applyPanels(ctx) {
  ensureStyles(ctx)
  const api = demoMode ? createDemoApi(demoFixture) : createHomelabApi(ctx.remote.homelab)
  // 巡检配置写操作只在真实引擎下可用；DEMO fixture 没有可写 workspace，ConfigEditor 自己禁用。
  const configApi = demoMode ? null : createConfigApi(api)
  const schemeStore = createSchemeStore(ctx)
  const navigation = createPanelNavigation(window.sessionStorage)
  const projection = createProjectionStore(api)
  const open = (page, target) => { navigation.open(page, target); ctx.layout.selectPanel('nestwatch') }
  function Theme({ children }) {
    const scheme = React.useSyncExternalStore(schemeStore.subscribe, schemeStore.getScheme)
    return <NwSchemeContext.Provider value={scheme}><MantineProvider theme={theme} forceColorScheme={scheme} cssVariablesSelector=".nw-cockpit">{children}</MantineProvider></NwSchemeContext.Provider>
  }
  function Panel() {
    const route = React.useSyncExternalStore(navigation.subscribe, navigation.getSnapshot)
    return <Theme><Cockpit projection={projection} demoMode={demoMode} page={route.page} target={route.target} onOpen={open} onBackToChat={() => ctx.layout.selectPanel(null)} onToggleSidebar={() => ctx.layout.toggleSidebar()} onAnalyze={(detail, review) => ctx.uiWorkspace.startSession(undefined, { agentPreset: 'homelab-readonly', prompt: analysisPrompt(detail, review), whenDraftExists: 'append' })} config={configApi} onAiDraft={(description, yaml) => ctx.uiWorkspace.startSession(undefined, { agentPreset: 'homelab-config-draft', prompt: inventoryDraftPrompt(description, yaml), whenDraftExists: 'append' })} /></Theme>
  }
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: 'nestwatch' }, Panel))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: 'nestwatch', order: 60, label: '巢巡' }, ({ size }) => <IconLayoutDashboard size={size || 18} aria-hidden="true" />))
  for (const toolName of Object.keys(TOOL_TITLES)) {
    ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({ name: 'tool.call.toolview', key: toolName }, (props) => <ToolCard {...props} onOpen={open} />))
  }
  // 采集引擎随宿主启动，设置页只读引擎状态（路径、inventory 摘要、最近运行与下次计划）。
  const engineStatus = createEngineStatusLoader(api)
  ctx.slots.inject('settings.section', () => ctx.slots.register({ name: 'settings.section', id: 'nestwatch', label: 'NestWatch', order: 70 }, () => <Settings engineStatus={engineStatus} />))
}

export const inject = ['remote']
export async function apply(ctx) {
  const disposeRemote = await ctx.remote.$mount(TYPERT_REMOTE)
  const panels = ctx.inject(['slots', 'remote:homelab', 'theme', 'layout', 'uiWorkspace'], applyPanels)
  try { await panels } catch (error) { await disposeRemote(); throw error }
  return async () => { await panels.dispose(); await disposeRemote() }
}
