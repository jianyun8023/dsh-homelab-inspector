import * as React from 'react'
import { ActionIcon, Badge, Button, Paper, ThemeIcon, UnstyledButton } from '@mantine/core'
import {
  IconActivity, IconAlertTriangle, IconArrowBackUp, IconChevronRight, IconEyeOff,
  IconExternalLink, IconHistory, IconRefresh, IconX
} from '@tabler/icons-react'
import { DEVICE_STATUS, freshnessLabel } from '../devices.js'
import { checkEvidence, eventList, haCoreUpdateUrl } from '../inspection.js'
import { formatDuration, formatTime, moduleLabel, statusColor } from '../utils.js'
import { Empty } from './shared.jsx'

const filters = { all: '全部', pending: '待处理', deferred: '暂不处理' }
const runLabels = { queued: '排队中', running: '执行中', finished: '执行完成', failed: '采集执行失败' }

// 异常展开时看上次记录，复查结束后看这一次。两个入口都只取指定 run 的证据。
function RunEvidence({ readResults, run, event }) {
  const { id, module, target, startedAt, finishedAt, review } = run
  const [report, setReport] = React.useState(null)
  const [error, setError] = React.useState('')
  const [retry, setRetry] = React.useState(0)
  React.useEffect(() => {
    let live = true
    readResults({ id, module, target, startedAt, finishedAt }).then(
      (value) => { if (live) setReport(value) },
      (cause) => { if (live) setError(cause.message) }
    )
    return () => { live = false }
  }, [readResults, id, module, target, startedAt, finishedAt, retry])

  if (error) return <div className="nw-evidence-error" role="alert">结果读取失败 · {error}
    <button type="button" className="nw-clear" onClick={() => { setError(''); setRetry(retry + 1) }}>重新读取</button>
  </div>
  if (!report) return <small role="status">正在核对 #{id} 的记录…</small>

  const { results, counts, truncated } = report
  const result = results[0]
  const checkId = event?.checkId || review?.checkId
  const evidence = checkId && checkEvidence(result, checkId)
  const status = evidence?.status
  let verdict = DEVICE_STATUS[status]
  if (review && status === 'ok') verdict = '已恢复'
  if (review && status === review.lastStatus) verdict = status === 'warn' ? '仍有警告' : '仍然失败'
  return <div className="nw-run-evidence">
    {checkId && <div className="nw-check-verdict">
      {review && <span>#{review.lastRunId} {DEVICE_STATUS[review.lastStatus]} → 本次</span>}
      <strong className={`status-${status}`}>{status === 'error' || status === 'unknown' || checkId === 'target.error'
        ? evidence.label : `${evidence.label} · ${verdict}`}</strong>
      {evidence.message && <span>{evidence.message}</span>}
      {(status === 'error' || status === 'unknown') && <span>无法确认恢复</span>}
      {result && !result.error && result.status !== 'ok' && result.status !== status &&
        <span>该模块还有{DEVICE_STATUS[result.status]}项</span>}
    </div>}
    {!checkId && results.length > 0 && <div className="nw-run-counts">
      <span>返回 {results.length} 条结果</span>
      {Object.entries(counts).map(([key, count]) => count > 0 && <strong key={key} className={`status-${key}`}>{key === 'error' ? '采集出错' : DEVICE_STATUS[key]} {count}</strong>)}
    </div>}
    {!checkId && !result && <span>未找到本次巡检记录，无法判断检查结果。</span>}
    {truncated && <span className="nw-warn-text">历史窗口已截断，仅展示返回的记录。</span>}
    {result && target && <small>{formatTime(result.observedAt)}{review && ` · ${checkId}`}{result.configVersion && <span title={result.configVersion}> · 配置 {result.configVersion.replace(/^inventory-v[0-9]+-sha256-(.{10}).*$/, '$1')}</span>}</small>}
  </div>
}

export function RunStatus({ run, name, readResults, onReplay, onDismiss }) {
  const terminal = run.status === 'finished' || run.status === 'failed'
  const scope = run.target ? `${name || run.target} · ${moduleLabel(run.module)}` : run.module ? moduleLabel(run.module) : '全部模块'
  return <Paper className={`nw-run-status status-${run.status}`} role="status" aria-live="polite" aria-atomic="true">
    <div>
      <span className="nw-run-pulse" /><strong>{run.source === 'scheduled' ? '定时巡检' : '手动巡检'} #{run.id}</strong>
      <Badge size="sm" color={run.status === 'failed' ? 'red' : 'blue'} variant="light">{runLabels[run.status]}</Badge>
      <small>{scope}{run.status === 'queued' && run.position ? ` · 队列位置 ${run.position}` : ''}</small>
      {terminal && <ActionIcon variant="subtle" color="gray" aria-label="关闭巡检提示" onClick={() => onDismiss(run.id)}><IconX size={16} /></ActionIcon>}
    </div>
    {run.error && <p className="nw-error-text">Collector 错误：{run.error}</p>}
    {run.pollError && <p className="nw-warn-text">状态同步异常，正在重试：{run.pollError}</p>}
    {terminal && (run.valid
      ? <RunEvidence run={run} readResults={readResults} />
      : <p>本次没有有效的采集结果，无法判断设备状态。</p>)}
    <div className="nw-run-footer">
      <details><summary>执行时间</summary>
        <div className="nw-run-times"><span>排队 {formatTime(run.queuedAt)}</span><span>开始 {formatTime(run.startedAt)}</span><span>结束 {formatTime(run.finishedAt)}</span>
          {run.configVersion && <span>配置 {run.configVersion}</span>}
        </div>
      </details>
      {terminal && <Button variant="subtle" size="compact-sm" leftSection={<IconHistory size={15} />} onClick={() => { onDismiss(run.id); onReplay(run.id) }}>回放本次</Button>}
    </div>
  </Paper>
}

export function HaCoreUpdateLink({ href, name }) {
  if (!href) return null
  return <Button component="a" href={href} target="_blank" rel="noopener noreferrer"
    className="nw-ha-update" variant="light" size="compact-sm" rightSection={<IconExternalLink size={14} />}
    aria-label={`前往 ${name} 升级 HA Core`} title="在 Home Assistant 更新页确认安装">前往升级</Button>
}

export function EventsPanel({ overview, inventory, loading, filter, onFilter, onSelect, onAck, onUnack, onRun, runActive, readResults }) {
  const [expanded, setExpanded] = React.useState(null)
  const { counts, items } = eventList(overview, inventory, filter)
  return <Paper component="section" className="nw-context-panel nw-events-panel" radius="lg">
    <div role="group" aria-label="按处理状态筛选" className="nw-event-filter">
      {Object.entries(filters).map(([key, label]) => <button key={key} type="button" aria-pressed={filter === key} onClick={() => onFilter(key)}>
        {label}<span>{loading ? '—' : counts[key]}</span>
      </button>)}
    </div>
    {loading ? <Empty title="正在读取异常" state="loading" /> : !counts.all
      ? <Empty title="当前没有未恢复异常">请在设备页核对采集时间和缺失数据。</Empty>
      : !items.length ? <Empty title={`没有${filters[filter]}的异常`}><button type="button" className="nw-clear" onClick={() => onFilter('all')}>查看全部异常</button></Empty>
      : <div className="nw-event-list">
        {items.map(({ event, name, node, service, bound }) => {
          const open = expanded === event.id
          const updateUrl = haCoreUpdateUrl(node, event.module, event.checkId, event.lastStatus)
          return <article key={event.id} className={`nw-event status-${event.lastStatus}`}>
            <div className="nw-event-row">
              <UnstyledButton type="button" className="nw-event-main" aria-expanded={open} onClick={() => setExpanded(open ? null : event.id)} aria-label={`查看 ${name} ${event.checkId} 的异常证据`}>
                <ThemeIcon color={statusColor(event.lastStatus)} variant="light" size={36} radius="md">{event.lastStatus === 'fail' ? <IconAlertTriangle size={19} /> : <IconActivity size={19} />}</ThemeIcon>
                <span className="nw-event-copy">
                  <strong>{name} <span>{DEVICE_STATUS[event.lastStatus] || '未知'}</span>{node?.stale && <span className="nw-event-stale">{freshnessLabel(node)}</span>}</strong>
                  <small title={event.checkId}>{updateUrl ? 'HA Core 有可用更新' : service ? '服务' : moduleLabel(event.module)} · {event.checkId}</small>
                  <em title={formatTime(event.openedAt)}>持续 {formatDuration(event.openedAt)} · #{event.lastRunId}</em>
                </span>
                <IconChevronRight size={16} />
              </UnstyledButton>
              <div className="nw-event-actions">
                <HaCoreUpdateLink href={updateUrl} name={name} />
                {node && <Button size="compact-sm" variant="subtle" onClick={() => onSelect(node.id, event)}>设备详情</Button>}
                <Button variant="default" size="compact-sm" disabled={runActive || !bound} aria-label={`复查 ${name} 的 ${moduleLabel(event.module)}`}
                  onClick={() => { if (open) setExpanded(null); onRun(event.module, event.target, event) }}
                  leftSection={<IconRefresh size={15} />}>{bound ? '复查模块' : '未绑定'}</Button>
                {event.acknowledged
                  ? <Button variant="subtle" color="gray" size="compact-sm" onClick={() => onUnack(event)} aria-label={`取消确认 ${event.checkId}`} leftSection={<IconArrowBackUp size={15} />}>取消确认</Button>
                  : <Button variant="subtle" color="gray" size="compact-sm" onClick={() => onAck(event)} aria-label={`暂不处理 ${event.checkId}`} leftSection={<IconEyeOff size={15} />}>暂不处理</Button>}
              </div>
            </div>
            {event.acknowledged && <p className="nw-event-note">{event.ackExpiresAt ? `暂不处理至 ${formatTime(event.ackExpiresAt)}` : '永久暂不处理'}{event.ackNote && ` · ${event.ackNote}`}</p>}
            {open && <div className="nw-event-evidence">
              <RunEvidence key={event.lastRunId} event={event} run={{ id: event.lastRunId, module: event.module, target: event.target }} readResults={readResults} />
            </div>}
          </article>
        })}
      </div>}
    <footer>复查只运行选定目标的模块。暂不处理的异常如到期仍未恢复，会回到待处理列表。</footer>
  </Paper>
}
