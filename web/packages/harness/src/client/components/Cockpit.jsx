import * as React from 'react'
import {
  ActionIcon,
  Alert,
  Badge,
  Button,
  Card,
  Group,
  Modal,
  Paper,
  SegmentedControl,
  Textarea
} from '@mantine/core'
import { deviceList, DEVICE_FILTERS, DEVICE_STATUS, freshnessLabel } from '../devices.js'
import { DeviceIcon } from './DeviceIcon.jsx'
import { focusFirst, haCoreUpdateUrl } from '../inspection.js'
import { EventsPanel, HaCoreUpdateLink, RunStatus } from './Inspections.jsx'
import { PANEL_GROUPS, PANEL_PAGES } from '../panel-routes.js'
import {
  IconAlertTriangle,
  IconArrowBackUp,
  IconClock,
  IconExternalLink,
  IconPlayerPlay,
  IconRefresh,
  IconLayoutSidebarLeftCollapse,
  IconMessageCircle,
  IconBell, IconCircleCheck, IconCircleX, IconCloud, IconDatabase,
  IconDevices, IconHelpCircle, IconHistory, IconMapPin, IconSearch,
  IconSettings, IconShieldOff, IconSitemap, IconWorld,
} from '@tabler/icons-react'
import { DnsPage } from './Dns.jsx'
import { ConfigEditor } from './ConfigEditor.jsx'
import { ProtectionPage } from './Protection.jsx'
import { SiteGroups } from './Sites.jsx'
import { StoragePage } from './Storage.jsx'
import { Empty, InlineError, NodeList, WorkspaceHead } from './shared.jsx'
import { Topology } from './Topology.jsx'
import { useNwScheme } from '../theme.js'
import { formatClock, formatTime, moduleLabel, statusColor } from '../utils.js'

const NAV_ICONS = {
  nodes: IconDevices, overview: IconBell, sites: IconMapPin, topology: IconSitemap, storage: IconDatabase,
  protection: IconCloud, dns: IconWorld, time: IconHistory, config: IconSettings
}
const VIEW_LABELS = { nodes: '设备列表', sites: '按站点', overview: '未恢复异常' }
const MORE_GROUPS = PANEL_GROUPS.filter((group) => group.more)
const FILTER_ICONS = {
  all: IconDevices, ok: IconCircleCheck, warn: IconAlertTriangle, fail: IconCircleX, unmonitored: IconShieldOff, unknown: IconHelpCircle
}
const STATUS_RANK = { ok: 0, warn: 1, fail: 2 }

function isRunActive(run) { return run && run.status !== 'finished' && run.status !== 'failed' }

function ObservabilityStatus({ observability, exploreUrl }) {
  const metricsConfigured = Boolean(observability?.prometheus?.selectors?.length)
  const logsConfigured = Boolean(observability?.loki?.selectors?.length)
  const configured = metricsConfigured || logsConfigured
  return <details className="nw-observability-card" aria-label="可观测性数据源">
    <summary>指标与日志来源</summary>
    <div className="nw-observability-content">
      <div className="nw-observability-sources">
        <div><span>Metrics</span><Badge size="xs" color={metricsConfigured ? 'cyan' : 'gray'} variant="light">{metricsConfigured ? '已配置' : '未映射'}</Badge></div>
        <div><span>Logs</span><Badge size="xs" color={logsConfigured ? 'cyan' : 'gray'} variant="light">{logsConfigured ? '已配置' : '未映射'}</Badge></div>
      </div>
      {!configured ? <p>未登记 Prometheus/Loki selector；不会按地址自动猜测。</p> : exploreUrl ? <a className="nw-observability-link" href={exploreUrl} target="_blank" rel="noreferrer">在 Grafana Explore 打开<IconExternalLink size={13} aria-hidden="true" /></a> : <p>未配置 NESTWATCH_GRAFANA_URL，不提供 Grafana 跳转。</p>}
    </div>
  </details>
}

function DetailPanel({ selected, focus, detail, detailError, loading, onRun, runActive, onBack, backPage, onAnalyze, analyzing, siteName, freshness, onLocate, onEdit }) {
  const [requestedModule, setModule] = React.useState(focus?.module)
  const module = requestedModule ? detail?.modules.includes(requestedModule) && requestedModule : detail?.modules[0]
  const review = focus?.module === module ? focus : undefined
  const results = focusFirst(detail?.latest || [], (item) => item.module === module)
  return <section className="nw-detail-panel nw-detail-body" aria-label="节点详情">
    <Button className="nw-detail-back" variant="subtle" size="compact-sm" leftSection={<IconArrowBackUp size={16} />} onClick={onBack}>返回{PANEL_PAGES[backPage]}</Button>
    <header className="nw-detail-head">
      <DeviceIcon components={detail?.components} />
      <div><h2>{detail?.name || selected}{freshness && <Badge color="gray" variant="light" ml="xs">{freshness}</Badge>}</h2>
        <span>{detail?.address || '地址未配置'}{detail && ` · ${siteName || detail.site} · ${detail.components?.map(moduleLabel).join(' / ') || '未声明组件'}`}</span>
      </div>
      {detail && <div className="nw-detail-actions">
        {onEdit && <Button variant="default" size="compact-sm" onClick={onEdit}>编辑此设备</Button>}
        {backPage !== 'topology' && <Button variant="default" size="compact-sm" leftSection={<IconSitemap size={14} />} onClick={onLocate}>在拓扑中定位</Button>}
        {detail.modules?.length > 1 && <select className="nw-select" aria-label="选择巡检模块" value={module || ''} onChange={(event) => setModule(event.target.value)}>
          {!module && <option value="" disabled>请选择模块</option>}
          {detail.modules.map((value) => <option key={value} value={value}>{moduleLabel(value)}</option>)}
        </select>}
        <Button size="compact-sm" variant="default" leftSection={<IconRefresh size={14} />} disabled={runActive || !module} onClick={() => onRun(module, detail.id, review)}>{runActive ? '巡检进行中…' : '触发只读巡检'}</Button>
        <Button size="compact-sm" variant="default" leftSection={<IconMessageCircle size={14} />} loading={analyzing} onClick={() => onAnalyze(detail, review)}>在对话中分析</Button>
      </div>}
    </header>
    {loading && <Empty title="读取节点详情" state="loading">正在从 Collector 获取最新结果。</Empty>}
    {detailError && <InlineError className="nw-inline-error">{detailError}</InlineError>}
    {detail && <>
      <section className="nw-detail-results">
        <div className="nw-section-title"><h3>最新巡检结果</h3><span>{detail.latest?.length || 0} 个模块</span></div>
        {!detail.latest?.length && <Empty title="无有效历史">该节点还没有可展示的有效巡检结果。</Empty>}
        {requestedModule && !module && <p className="nw-warn-text">当前设备未绑定 {moduleLabel(requestedModule)}，无法复查该模块。</p>}
        {results.map((result) => {
          const checkId = result.module === module ? review?.checkId : null
          const checks = focusFirst(Array.isArray(result.checks) ? result.checks : [], (item) => item.checkId === checkId)
          const updateUrl = !result.error && result.target === detail.id &&
            checks.map((check) => haCoreUpdateUrl(detail, result.module, check.checkId, check.status)).find(Boolean)
          return <Card className={`nw-result status-${result.status}`} key={`${result.module}-${result.runId}`} radius="lg" withBorder>
            <header><Group gap="xs"><span className="nw-status-dot" /><strong>{moduleLabel(result.module)}</strong><Badge size="xs" color={statusColor(result.status)} variant="light">{DEVICE_STATUS[result.status] || result.status}</Badge>
              <HaCoreUpdateLink href={updateUrl} name={detail.name} />
            </Group><div className="nw-result-audit"><span>run #{result.runId}</span>{result.configVersion && <span title={result.configVersion}>配置 {result.configVersion.replace(/^inventory-v[0-9]+-sha256-/, '').slice(0, 10)}</span>}<span>{formatTime(result.observedAt)}</span></div></header>
            {result.error && <p className="nw-error-text">采集错误：{result.error}</p>}
            {checkId && checkId !== 'target.error' && checks[0]?.checkId !== checkId && <p className="nw-warn-text">本次未返回 {checkId}，无法确认恢复。</p>}
            {!checks.length && <p className="nw-muted">无可用检查项；请查看采集错误或原始输出。</p>}
            <div className="nw-checks">{checks.map((check) => <Paper component="details" className={`nw-check status-${check.status}`} open={check.checkId === checkId || undefined} data-focus={check.checkId === checkId || undefined} key={check.checkId} radius="md"><summary><Badge className={`nw-check-status status-${check.status}`} size="xs" color={statusColor(check.status)} variant="light">{DEVICE_STATUS[check.status] || check.status}</Badge><span><strong>{check.label}</strong><small>{check.message}</small></span></summary><code>{check.checkId}</code></Paper>)}</div>
            <details className="nw-raw"><summary>原始输出</summary>{result.configVersion && <p>配置版本 {result.configVersion}</p>}{result.rawOutput ? <pre>{result.rawOutput}</pre> : <p>未保留或未采集</p>}</details>
          </Card>
        })}
      </section>
      <ObservabilityStatus observability={detail.observability} exploreUrl={detail.grafanaExploreUrl} />
    </>}
  </section>
}

function NodesPage({ overview, sites, filters, setFilters, onSelect, grouped, views, runButton, error }) {
  const { filtered, counts, options } = deviceList(overview, sites, filters)
  const active = filters.site || filters.query || filters.staleOnly || filters.status !== 'all'
  const reset = () => setFilters(DEVICE_FILTERS)
  return <div className="nw-page nw-nodes-page">
    <WorkspaceHead title={grouped ? '按站点查看设备' : '设备概览'} views={views}>{runButton}</WorkspaceHead>
    <div className="nw-status-filters" role="group" aria-label="按状态筛选">
      {Object.entries(FILTER_ICONS).map(([value, Icon]) => {
        if (value === 'unknown' && !counts.unknown && filters.status !== value) return null
        return <button key={value} type="button" className={`status-${value}${overview && value !== 'all' && !counts[value] ? ' is-zero' : ''}`} aria-pressed={filters.status === value} disabled={!overview} onClick={() => setFilters({ ...filters, status: value })}>
          <Icon size={22} stroke={1.8} aria-hidden="true" />
          <span>{value === 'all' ? '全部' : DEVICE_STATUS[value]}</span>
          <strong>{overview ? counts[value] : '—'}</strong>
        </button>
      })}
    </div>
    <Paper component="section" className={grouped ? "nw-grouped-panel" : "nw-main-panel nw-table-panel"}>
      <div className="nw-filters">
        <label className="nw-search"><IconSearch size={17} /><input type="search" aria-label="搜索设备" placeholder="搜索设备、地址或组件" value={filters.query} onChange={(event) => setFilters({ ...filters, query: event.target.value })} /></label>
        <select className="nw-select" value={filters.site} onChange={(event) => setFilters({ ...filters, site: event.target.value })} aria-label="按站点筛选">
          <option value="">全部站点</option>
          {options.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          {filters.site && !options.some(([id]) => id === filters.site) && <option value={filters.site}>{filters.site}（无设备）</option>}
        </select>
        <button type="button" className="nw-stale" aria-pressed={filters.staleOnly} onClick={() => setFilters({ ...filters, staleOnly: !filters.staleOnly })}><IconClock size={15} />过期或缺失 {overview ? counts.stale : '—'}</button>
        {active && filtered.length > 0 && <button type="button" className="nw-clear" onClick={reset}>清除筛选</button>}
        <span role="status" className="nw-matches">{overview && `${filtered.length} / ${overview.nodes.length} 台`}</span>
      </div>
      {error && !overview ? <Empty title="尚无设备数据">连接采集引擎后可查看设备状态。</Empty>
        : grouped && filtered.length ? <SiteGroups nodes={filtered} sites={sites} onSelect={onSelect} />
        : <NodeList nodes={filtered} loading={!overview} table onSelect={onSelect} onReset={active ? reset : undefined} />}
    </Paper>
  </div>
}

function runTicks(history) {
  const runs = new Map()
  for (const result of history) {
    const previous = runs.get(result.runId)
    if (!previous || Date.parse(result.observedAt) > Date.parse(previous.observedAt)) {
      runs.set(result.runId, { ...previous, runId: result.runId, observedAt: result.observedAt })
    }
    if (!previous || (STATUS_RANK[result.status] || 0) > (STATUS_RANK[previous.status] || 0)) {
      runs.set(result.runId, { ...runs.get(result.runId), runId: result.runId, status: result.status })
    }
  }
  return [...runs.values()].sort((left, right) => Date.parse(left.observedAt) - Date.parse(right.observedAt))
}

const trendDate = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric' })
const trendStates = ['ok', 'warn', 'fail']

function HistoryTrend({ meta }) {
  if (!meta?.buckets?.length) return null
  const buckets = [...meta.buckets].sort((a, b) => Date.parse(a.start) - Date.parse(b.start))
  const max = Math.max(...buckets.map((bucket) => bucket.count), 1)
  const day = (value) => Number.isFinite(Date.parse(value)) ? trendDate.format(new Date(value)) : '—'
  const showDate = day(buckets[0].start) !== day(buckets.at(-1).start) || meta.bucketSeconds >= 86400
  return <section className="nw-history-trend" aria-label="历史趋势">
    <header>
      <h3>巡检结果趋势</h3>
      <div className="nw-history-meta">
        <span>{meta.granularity} · {formatTime(meta.start)} → {formatTime(meta.end)}</span>
        <span>{meta.bucketsComplete ? '完整窗口统计' : '窗口统计不完整'} · {meta.complete ? '回放明细完整' : `回放明细 ${meta.returnedCount}/${meta.totalCount}`}</span>
      </div>
    </header>
    <div className="nw-trend-legend">{trendStates.map((status) => <span key={status} className={`status-${status}`}>
      {DEVICE_STATUS[status]} {buckets.reduce((total, bucket) => total + (bucket.statusCounts[status] || 0), 0)}
    </span>)}</div>
    <div className="nw-history-bars" role="list">{buckets.map((bucket) => {
      const counts = trendStates.map((status) => `${DEVICE_STATUS[status]} ${bucket.statusCounts[status] || 0}`).join(' · ')
      return <div key={bucket.start} className="nw-history-bar" role="listitem" title={counts} aria-label={`${formatTime(bucket.start)}，${counts}`}>
        <strong>{bucket.count}</strong>
        <div className="nw-history-bar-stack">{trendStates.map((status) =>
          <i key={status} className={`status-${status}`} style={{ height: `${(bucket.statusCounts[status] || 0) / max * 100}%` }} />)}
        </div>
        <time dateTime={bucket.start}>{showDate && day(bucket.start)} {!(meta.bucketSeconds >= 86400) && formatClock(bucket.start)}</time>
      </div>
    })}</div>
    <p className="nw-history-evidence">柱高表示时段内的巡检结果条数。一次巡检可产生多条结果。</p>
  </section>
}

function ReplayAnomalyList({ anomalies = [], nodes = [] }) {
  const nodeMap = new Map(nodes.map((node) => [node.id, node]))
  const sorted = [...anomalies].sort((left, right) => {
    const rank = { fail: 2, warn: 1, ok: 0 }
    return (rank[right.lastStatus] || 0) - (rank[left.lastStatus] || 0) || Date.parse(right.openedAt) - Date.parse(left.openedAt)
  })
  return <Paper component="aside" className="nw-context-panel nw-domain-side" radius="lg">
    <header><div><h2>该时刻异常</h2></div><Badge color={sorted.length ? 'yellow' : 'gray'} variant="light">{sorted.length}</Badge></header>
    {!sorted.length ? <Empty title="该时刻没有未恢复异常">仅显示当时已经出现且尚未恢复的异常。</Empty> : <div className="nw-event-list nw-replay-events">
      {sorted.map((anomaly) => <div key={anomaly.id} className={`nw-event status-${anomaly.lastStatus}`}>
        <span className="nw-event-main">
          <i className="nw-status-mark" aria-hidden="true" />
          <span className="nw-event-copy"><strong title={`${anomaly.module} · ${anomaly.checkId}`}>{anomaly.module} · {anomaly.checkId} <span>{DEVICE_STATUS[anomaly.lastStatus] || '未知'}</span></strong><small>{nodeMap.get(anomaly.target)?.name || anomaly.target}</small><em>run #{anomaly.lastRunId} · 开始于 {formatTime(anomaly.openedAt)}</em></span>
        </span>
      </div>)}
    </div>}
    <footer>异常状态与确认标记均按回放时刻重建。</footer>
  </Paper>
}

function TimeMachinePage({ history, historyMeta, loading, error, views, projection, projectionRunId, projectionError, projectionLoading, onSelectRun, onExitRun, inventory }) {
  const ticks = runTicks(history).reverse()
  const replaying = Boolean(projectionRunId)
  const runTick = ticks.find((tick) => tick.runId === projectionRunId)
  return <div className="nw-page nw-time-page">
    <WorkspaceHead title="巡检历史" views={views} />
    <Paper component="section" className="nw-timeline-panel" radius="lg">
      <header><strong>最近巡检</strong><p>{ticks.length} 次记录 · 选择一次回看设备与异常</p></header>
      {loading ? <Empty title="读取历史" state="loading">正在从 Collector 加载 run 记录。</Empty> : error ? <InlineError>{error}</InlineError> : !ticks.length ? <Empty title="无历史记录">当前查询没有返回历史 run。</Empty> : <div className="nw-timeline" role="list" aria-label="历史巡检 run">{ticks.map((tick) => <button key={tick.runId} type="button" className={`status-${tick.status}${projectionRunId === tick.runId ? ' is-active' : ''}`} title={`run #${tick.runId} · ${formatTime(tick.observedAt)}`} aria-pressed={projectionRunId === tick.runId} aria-label={`回放 run #${tick.runId}`} onClick={() => onSelectRun(tick.runId)}><strong><i />#{tick.runId}</strong><time>{formatClock(tick.observedAt)}</time><span>{DEVICE_STATUS[tick.status] || '未知'}</span></button>)}</div>}
    </Paper>
    {!replaying ? <HistoryTrend meta={historyMeta} /> : <div className="nw-time-grid">
        <Paper component="main" className="nw-main-panel" radius="lg">
          <header className="nw-replay-head">
            <div><h2>回放 #{projectionRunId}{runTick ? ` · ${formatTime(runTick.observedAt)}` : ''}</h2></div>
            {projection && <Group gap="xs">
              <Badge color="green" variant="light">OK {projection.counts?.ok ?? 0}</Badge>
              <Badge color="yellow" variant="light">WARN {projection.counts?.warn ?? 0}</Badge>
              <Badge color="red" variant="light">FAIL {projection.counts?.fail ?? 0}</Badge>
              {projection.counts?.unmonitored > 0 && <Badge color="gray" variant="light">未覆盖 {projection.counts.unmonitored}</Badge>}
            </Group>}
            <Button variant="default" onClick={onExitRun}>退出回放</Button>
          </header>
          {projectionLoading && <Empty title="重建历史投影" state="loading">正在按 run #{projectionRunId} 的完成时刻重建投影。</Empty>}
          {projectionError && <InlineError className="nw-inline-error">{projectionError}</InlineError>}
          {projection && <Topology inventory={inventory} overview={projection} />}
        </Paper>
        {projection && <ReplayAnomalyList anomalies={projection.anomalies} nodes={projection.nodes} />}
      </div>}
    {replaying && <Alert className="nw-history-banner" color="violet" icon={<IconClock size={18} />} role="status" aria-live="polite">回放中的状态与异常来自历史记录，连线使用当前配置。</Alert>}
  </div>
}

export function Cockpit({ projection, demoMode, page, target, visible = true, onOpen, onBackToChat, onToggleSidebar, onAnalyze, config, onAiDraft }) {
  const scheme = useNwScheme()
  const snapshot = React.useSyncExternalStore(projection.subscribe, projection.getSnapshot)
  const { data, inventory, graph, graphError, history, historyMeta, error, inventoryError, historyError, historyLoading, storage, storageError, storageLoading, storageDetail, storageDetailError, storageDetailLoading, protection, protectionError, protectionLoading, protectionDetail, protectionDetailError, protectionDetailLoading, projection: atTimeProjection, projectionRunId, projectionError, projectionLoading, activeRun } = snapshot
  const selected = page === 'node' ? target : null
  const [filters, setFilters] = React.useState(DEVICE_FILTERS)
  const [backPage, setBackPage] = React.useState('nodes')
  const [configOrigin, setConfigOrigin] = React.useState('node')
  const editDevice = id => { setConfigOrigin(page); onOpen('config', 'node/' + id) }
  const [hasDraft, setHasDraft] = React.useState(false)
  const [eventFilter, setEventFilter] = React.useState('all')
  const [eventFocus, setEventFocus] = React.useState(null)
  const [submitting, setSubmitting] = React.useState(false)
  const [dismissedRun, setDismissedRun] = React.useState(null)
  const pending = data?.anomalies?.filter((event) => !event.acknowledged).length
  const setSelected = (id, event) => {
    setEventFocus(event)
    if (page !== 'node') setBackPage(page)
    onOpen('node', id)
  }
  const [detail, setDetail] = React.useState(null)
  const [detailError, setDetailError] = React.useState(null)
  const [notice, setNotice] = React.useState(null)
  const [analyzing, setAnalyzing] = React.useState(false)
  const [ackCandidate, setAckCandidate] = React.useState(null)
  const [ackDuration, setAckDuration] = React.useState('7d')
  const [ackNote, setAckNote] = React.useState('')
  const [ackBusy, setAckBusy] = React.useState(false)
  const [detailRevision, setDetailRevision] = React.useState(0)
  const [storageDuration, setStorageDuration] = React.useState('week')
  const [selectedDisk, setSelectedDisk] = React.useState(null)
  const [protectionFilter, setProtectionFilter] = React.useState('all')
  const [protectionWindow, setProtectionWindow] = React.useState('24h')
  const [selectedProtection, setSelectedProtection] = React.useState(null)
  const [dnsDetails, setDnsDetails] = React.useState(null)
  const handledRunRef = React.useRef(null)
  const contentRef = React.useRef(null)

  React.useEffect(() => { contentRef.current.scrollTop = 0 }, [page, target])
  React.useEffect(() => visible ? projection.start() : undefined, [projection, visible])
  React.useEffect(() => { if (page === 'time') void projection.loadHistory({ limit: 80 }) }, [page, projection])
  React.useEffect(() => { if (page === 'storage') void projection.loadStorage(storageDuration) }, [page, storageDuration, projection])
  React.useEffect(() => { if (page === 'protection') void projection.loadProtection(protectionWindow) }, [page, protectionWindow, projection])
  React.useEffect(() => {
    if (page !== 'protection' || !selectedProtection) return
    void projection.loadProtectionDetail(selectedProtection, protectionWindow)
  }, [page, protectionWindow, selectedProtection, projection])
  React.useEffect(() => {
    if (page === 'storage' && selectedDisk) void projection.loadStorageDevice(selectedDisk.source, selectedDisk.id)
  }, [page, selectedDisk, projection])
  const dnsTargetKey = (data?.nodes || []).filter((node) => (node.components || []).some((component) => component === 'adguard-home' || component === 'openwrt')).map((node) => node.id).join(',')
  React.useEffect(() => {
    if (page !== 'dns') return
    let live = true
    setDnsDetails(null)
    const ids = dnsTargetKey ? dnsTargetKey.split(',') : []
    if (!ids.length) { setDnsDetails({}); return () => { live = false } }
    Promise.all(ids.map((id) => projection.target(id)
      .then((value) => [id, { detail: value }], (cause) => [id, { error: cause.message }])))
      .then((entries) => { if (live) setDnsDetails(Object.fromEntries(entries)) })
    return () => { live = false }
  }, [page, dnsTargetKey, detailRevision, projection])
  React.useEffect(() => {
    if (!selected) { setDetail(null); setDetailError(null); return }
    let live = true
    setDetail(null)
    setDetailError(null)
    projection.target(selected).then((value) => { if (live) setDetail(value) }, (cause) => { if (live) setDetailError(cause.message) })
    return () => { live = false }
  }, [selected, detailRevision, projection])
  React.useEffect(() => {
    if (!activeRun || (activeRun.status !== 'finished' && activeRun.status !== 'failed') || handledRunRef.current === activeRun.id) return
    handledRunRef.current = activeRun.id
    setDetailRevision((value) => value + 1)
  }, [activeRun?.id, activeRun?.status])

  const runActive = submitting || isRunActive(activeRun)
  const run = React.useCallback(async (module, target, event) => {
    setNotice(null)
    setSubmitting(true)
    try { return await projection.run(module, target, event) } catch (cause) { setNotice(cause.message) } finally { setSubmitting(false) }
  }, [projection])
  // 忽略仍在上次概览里的同一次巡检；已关闭的提示不能盖住后续定时任务。
  const scheduled = data?.running?.id !== activeRun?.id ? data?.running : null
  const shownRun = isRunActive(activeRun) ? activeRun : scheduled || (activeRun?.id !== dismissedRun ? activeRun : null)
  const runName = shownRun?.target && (data?.nodes.find((node) => node.id === shownRun.target)?.name
    || inventory?.services?.find((service) => service.id === shownRun.target)?.name)
  const replay = (id) => {
    void projection.loadProjection(id)
    if (page !== 'time') onOpen('time')
    else void projection.loadHistory({ limit: 80 })
  }
  const refresh = () => {
    void projection.refresh()
    setDetailRevision((value) => value + 1)
    if (page === 'topology') {
      void projection.refreshInventory()
      void projection.loadGraph()
    }
  }
  const confirmAck = React.useCallback(async () => {
    if (!ackCandidate || ackBusy) return
    setAckBusy(true)
    setNotice(null)
    try {
      await projection.ackAnomaly(ackCandidate.id, ackDuration, ackNote.trim() || undefined)
      setAckCandidate(null)
      setAckNote('')
      setAckDuration('7d')
    } catch (cause) { setNotice(cause.message) } finally { setAckBusy(false) }
  }, [projection, ackCandidate, ackDuration, ackNote, ackBusy])
  const unack = React.useCallback(async (anomaly) => {
    setNotice(null)
    try { await projection.unackAnomaly(anomaly.id) } catch (cause) { setNotice(cause.message) }
  }, [projection])

  const currentGroup = PANEL_GROUPS.find((group) => group.pages.includes(page === 'node' ? backPage : page))
  const views = currentGroup?.pages.length > 1 && <div className="nw-view-switch" role="group" aria-label="切换视图">
    {currentGroup.pages.map((key) => {
      const Icon = NAV_ICONS[key]
      return <button type="button" key={key} aria-pressed={page === key} onClick={() => onOpen(key)}>
        <Icon size={16} aria-hidden="true" />{VIEW_LABELS[key] || PANEL_PAGES[key]}
      </button>
    })}
  </div>
  const runButton = <Button className="nw-primary" size="sm" leftSection={<IconPlayerPlay size={16} />}
    onClick={() => run(null, null)} disabled={runActive || !data}>{runActive ? '巡检进行中' : '全量只读巡检'}</Button>

  return <div className="nw-cockpit" data-demo={demoMode ? 'true' : 'false'} data-nw-scheme={scheme}>
    <header className="nw-panel-toolbar">
      <div><ActionIcon variant="subtle" color="gray" aria-label="切换 DSH 侧栏" onClick={onToggleSidebar}><IconLayoutSidebarLeftCollapse size={18} /></ActionIcon><strong>巢巡</strong>{demoMode && <Badge className="nw-demo-badge" color="yellow" variant="light">DEMO</Badge>}</div>
      <div><small title={data?.generatedAt ? formatTime(data.generatedAt) : undefined}>{data?.generatedAt ? `刷新于 ${formatClock(data.generatedAt)}` : '等待当前投影'}</small><ActionIcon variant="subtle" color="gray" aria-label="刷新当前状态" onClick={refresh}><IconRefresh size={17} /></ActionIcon><Button variant="subtle" color="gray" size="compact-sm" onClick={onBackToChat}>返回对话</Button></div>
    </header>
    <nav className="nw-workbench-nav" aria-label="巢巡内容">
      {PANEL_GROUPS.map((group) => {
        const { label, pages: [key], more } = group
        const Icon = NAV_ICONS[key]
        return <button type="button" key={key} className={more ? 'nw-nav-extra' : undefined} aria-current={currentGroup === group ? 'page' : undefined} onClick={() => onOpen(key)}>
          <Icon size={17} stroke={1.8} aria-hidden="true" />{label}
          {key === 'config' && hasDraft && <span aria-hidden="true" title="本窗口中有未保存的草稿">草稿</span>}
          {key === 'overview' && pending > 0 && <span aria-hidden="true" title={`${pending} 条待处理异常`}>{pending}</span>}
        </button>
      })}
      <select className="nw-nav-more" aria-label="更多页面" value={currentGroup?.more ? currentGroup.pages[0] : ''} onChange={(event) => onOpen(event.target.value)}>
        <option disabled value="">更多</option>
        {MORE_GROUPS.map(({ label, pages: [key] }) => <option key={key} value={key}>{label}{key === 'config' && hasDraft && ' · 草稿'}</option>)}
      </select>
    </nav>
    <div ref={contentRef} className="nw-content" aria-busy={!data && !error}>
      {(notice || error) && <InlineError className="nw-global-error" title={notice ? '操作未完成' : 'Collector 不可用'}><span>{notice || error}</span>{!notice && <small>{data ? '当前保留上次读取的结果。' : '暂时无法判断设备状态。'}</small>}</InlineError>}
      {page === 'overview' && <div className="nw-page nw-overview">
        <WorkspaceHead title="未恢复异常" views={views}>{runButton}</WorkspaceHead>
        <EventsPanel overview={data} inventory={inventory} loading={!data} filter={eventFilter} onFilter={setEventFilter}
          onSelect={setSelected} onAck={setAckCandidate} onUnack={unack} onRun={run} runActive={runActive} readResults={projection.readRunResults} />
      </div>}
      {(page === 'nodes' || page === 'sites') && <NodesPage overview={data} sites={inventory?.sites} filters={filters} setFilters={setFilters}
        grouped={page === 'sites'} views={views} runButton={runButton} onSelect={setSelected} error={error} />}
      {page === 'topology' && <div className="nw-page nw-topology-page">
        {inventoryError && <InlineError title="设备清单读取失败">{inventoryError}</InlineError>}
        {graphError && <InlineError title="拓扑状态读取失败">{graphError}</InlineError>}
        {(!inventoryError || inventory) && <Topology overview={data} inventory={inventory} graph={graph} initialSelection={target} onSelect={setSelected} onEdit={demoMode ? undefined : editDevice} />}
      </div>}
      {page === 'node' && <div className="nw-node-workspace">
        <aside className="nw-device-index" aria-label="切换设备">
          <NodeList nodes={data?.nodes || []} loading={!data} selected={selected} onSelect={setSelected} />
        </aside>
        <DetailPanel key={selected} selected={selected} backPage={backPage}
          focus={eventFocus?.target === selected ? eventFocus : undefined}
          freshness={freshnessLabel(data?.nodes.find((node) => node.id === selected))}
          onEdit={demoMode ? undefined : () => editDevice(selected)}
          onLocate={() => onOpen('topology', selected)}
          siteName={inventory?.sites.find((site) => site.id === detail?.site)?.name}
          detail={detail} detailError={detailError} loading={Boolean(selected && !detail && !detailError)}
          onRun={run} runActive={runActive}
          onBack={() => onOpen(backPage, backPage === 'topology' ? selected : backPage === 'config' ? 'node/' + selected : undefined)}
          analyzing={analyzing} onAnalyze={async (value, review) => {
            setAnalyzing(true)
            setNotice(null)
            try { await onAnalyze(value, review) } catch (cause) { setNotice(cause.message) } finally { setAnalyzing(false) }
          }} />
      </div>}
      {page === 'protection' && <ProtectionPage filter={protectionFilter} onFilter={setProtectionFilter} protection={protection} loading={protectionLoading} error={protectionError} window={protectionWindow} onWindow={(value) => { setProtectionWindow(value); setSelectedProtection(null) }} onRefresh={() => projection.loadProtection(protectionWindow, true)} selected={selectedProtection} onSelect={setSelectedProtection} detail={protectionDetail} detailLoading={protectionDetailLoading} detailError={protectionDetailError} onCloseDetail={() => setSelectedProtection(null)} />}
      {page === 'storage' && <StoragePage storage={storage} loading={storageLoading} error={storageError}
        duration={storageDuration} onDuration={setStorageDuration} selection={selectedDisk} onSelect={setSelectedDisk}
        detail={storageDetail} detailLoading={storageDetailLoading} detailError={storageDetailError}
        onRefresh={() => {
          void projection.loadStorage(storageDuration)
          if (selectedDisk) void projection.loadStorageDevice(selectedDisk.source, selectedDisk.id)
        }} />}
      {page === 'dns' && <DnsPage onSelect={setSelected} overview={data} inventory={inventory} inventoryError={inventoryError} details={dnsDetails} loading={dnsDetails === null} />}
      {(page === 'config' || hasDraft) && <div hidden={page !== 'config'}>
        <ConfigEditor config={config} demoMode={demoMode} onAiDraft={onAiDraft} onDraftChange={setHasDraft}
          target={page === 'config' ? target : undefined} onBack={() => onOpen(configOrigin, target.split('/')[1])}
          evidence={data?.nodes} onInspect={id => { setConfigOrigin('node'); setBackPage('config'); onOpen('node', id) }}
          onApplied={() => void projection.refresh()} onProtection={() => onOpen('protection')}
          onRun={run} activeRun={activeRun} />
      </div>}
      {page === 'time' && <TimeMachinePage views={views} history={history} historyMeta={historyMeta} loading={historyLoading} error={historyError} projection={atTimeProjection} projectionRunId={projectionRunId} projectionError={projectionError} projectionLoading={projectionLoading} onSelectRun={(runId) => void projection.loadProjection(runId)} onExitRun={() => projection.clearProjection()} inventory={inventory} />}
    </div>
    {shownRun && <RunStatus key={shownRun.id} run={shownRun} name={runName} readResults={projection.readRunResults} onReplay={replay} onDismiss={setDismissedRun} />}
    <Modal opened={Boolean(ackCandidate)} onClose={() => !ackBusy && setAckCandidate(null)} title="暂不处理该异常" centered withinPortal={false} aria-label="确认异常" styles={{ inner: { position: 'absolute', width: '100%', inset: 0 }, content: { maxHeight: '100%' } }} overlayProps={{ style: { position: 'absolute', inset: 0 } }}>
      {ackCandidate && <div className="nw-ack-form">
        <p className="nw-ack-target"><strong>{data?.nodes.find((node) => node.id === ackCandidate.target)?.name || ackCandidate.target} · {ackCandidate.checkId}</strong><small>此操作只标记待处理状态。到期时若异常仍未恢复，将再次提醒。</small></p>
        <SegmentedControl fullWidth value={ackDuration} onChange={setAckDuration} data={[{ label: '7 天', value: '7d' }, { label: '30 天', value: '30d' }, { label: '永久', value: 'forever' }]} aria-label="确认期限" />
        <Textarea label="备注（可选）" placeholder="例如：已知设备下电，等待备件" value={ackNote} onChange={(event) => setAckNote(event.currentTarget.value)} maxLength={200} autosize minRows={2} />
        <Group justify="flex-end"><Button variant="default" disabled={ackBusy} onClick={() => setAckCandidate(null)}>取消</Button><Button loading={ackBusy} onClick={confirmAck}>确认暂不处理</Button></Group>
      </div>}
    </Modal>
  </div>
}
