import * as React from 'react'
import { Alert, UnstyledButton } from '@mantine/core'
import {
  IconChevronRight, IconCloud, IconDatabaseExport, IconEyeCheck, IconFileSearch,
  IconFilter, IconGitBranch, IconHistory, IconList
} from '@tabler/icons-react'
import {
  ChoiceGroup, DetailSection, Empty, InlineError, RangeControls, SearchField,
  SectionTitle, StatusBadge, StatusFilters, WorkspaceHead
} from './shared.jsx'
import { statusLabel } from '../devices.js'
import { CATEGORY_LABELS, EVIDENCE_LABELS, PROTECTION_FILTERS, protectionAttention, protectionList, protectionPoint, timelineRows, timelineTime } from '../protection.js'
import { formatShortTime, formatTime } from '../utils.js'

const WINDOWS = [{ value: '24h', label: '24 小时' }, { value: '7d', label: '7 天' }, { value: '30d', label: '30 天' }]
const VIEWS = [{ value: 'tasks', label: '任务列表', icon: IconList }, { value: 'timeline', label: '时间轴', icon: IconHistory }]
const CATEGORY_ICONS = { backup: IconDatabaseExport, sync: IconGitBranch, telemetry: IconEyeCheck }
const RECORD_TITLES = { state: '最近观测', artifact: '最近副本', execution: '最近一次执行' }
const CONDITION_LABELS = { on_time: '按时', observed: '已观测', late: '延迟', partial: '部分对象', failed: '失败', missed: '漏跑 / 超 RPO', stale: '过期', unknown: '证据不足', never_verified: '从未验证' }
const EVIDENCE_HINTS = {
  state: '来源只给当前状态，没有逐次结果',
  artifact: '看得到副本文件或快照，未核对执行过程',
  execution: '来源报告了执行结果'
}
const REASONS = {
  current: '观测有效',
  awaiting_result: '本次尚无结果，沿用上次恢复点',
  latest_failed: '最近一次失败',
  latest_warn: '最近一次需要关注',
  no_evidence: '暂无执行记录',
  no_result: '来源没有给出可用结果',
  no_completion_time: '没有完成或副本时间',
  missing_evidence: '成功记录缺少证据',
  source_error: '读取来源失败',
  rpo_exceeded: '已超过保护时限',
  rpo_near: '即将到保护时限',
  observation_stale: '超过 2 小时没有新观测',
  coverage_gap: '登记范围存在覆盖缺口'
}

const AUDIT_LABELS = {
  'observed protection execution': '采集任务记录',
  'observed object result': '采集对象结果',
  'recorded recovery verification': '登记恢复验证'
}

function reasonOf(job) {
  if (job.reason === 'latest_warn' && job.stale) return '最近一次需要关注 · 请核对时效'
  if (job.reason === 'current' && job.evidenceLevel !== 'state' && job.rpoSeconds) return '在保护时限内'
  return REASONS[job.reason] || job.reason
}

function gapReason(reason) {
  if (reason === 'registered exclusion') return '登记排除项'
  if (reason === 'object result is missing') return '缺少对象结果'
  return reason
}

function formatRpo(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '未配置 RPO'
  if (seconds % 86400 === 0) return `${seconds / 86400} 天 RPO`
  if (seconds % 3600 === 0) return `${seconds / 3600} 小时 RPO`
  return `${Math.round(seconds / 60)} 分钟 RPO`
}

function formatRetention(retention) {
  if (!retention) return '保留策略未知'
  const values = [['最近', retention.keepLast], ['日', retention.daily], ['周', retention.weekly], ['月', retention.monthly], ['年', retention.yearly]].filter(([, value]) => Number.isFinite(value))
  return values.length ? values.map(([label, value]) => `${label} ${value}`).join(' · ') : '未返回保留数量'
}

function formatObjectResult({ items }, level) {
  if (!items.length) return '无对象结果'
  const count = items.filter(item => item.status === 'ok').length
  const result = level === 'artifact' ? '项有副本' : level === 'state' ? '项状态正常' : '对象成功'
  return `${count}/${items.length} ${result}`
}

function RecordTime({ record }) {
  const artifact = record.evidence?.[0]?.artifactAt
  if (artifact) return <time>副本 {formatTime(artifact)}</time>
  if (record.finishedAt) return <time>{formatTime(record.finishedAt)}</time>
  return <time>观测 {formatTime(record.observedAt)}</time>
}

function TaskRow({ job, open }) {
  const Icon = CATEGORY_ICONS[job.category]
  const point = protectionPoint(job)
  const { coveredCount, includedCount, excludedCount, missingCount } = job.coverage
  return <UnstyledButton type="button" className={`nw-protection-service-row status-${job.status}`}
    onClick={event => open(event, job.jobId)} aria-label={`${job.name} 详情，${statusLabel(job.status)}，${reasonOf(job)}`}>
    <span className="nw-task-name">
      <Icon size={18} stroke={1.8} aria-hidden="true" />
      <strong>{job.name}</strong><small>{job.source} → {job.target}</small>
    </span>
    <StatusBadge status={job.status} />
    <small className="nw-task-reason" title={job.detail || undefined}>{reasonOf(job)}</small>
    <span className="nw-task-point">
      <strong title={point?.at && formatTime(point.at)}>{point?.at ? `${point.label} ${formatShortTime(point.at)}` : job.evidenceLevel === 'state' ? '暂无观测' : '暂无恢复点'}</strong>
      <small title={EVIDENCE_HINTS[job.evidenceLevel]}>{EVIDENCE_LABELS[job.evidenceLevel]}</small>
    </span>
    <span className="nw-task-plan"><strong>{job.schedule || '计划未知'}</strong>
      <small title={job.nextAt && formatTime(job.nextAt)}>{job.nextAt && `下次 ${formatShortTime(job.nextAt)} · `}{formatRpo(job.rpoSeconds)}</small>
    </span>
    <span className="nw-task-coverage">
      <strong>{includedCount ? `${coveredCount}/${includedCount}` : '未登记对象'}</strong>
      {Boolean(excludedCount || missingCount) && <small>{[missingCount && `缺失 ${missingCount}`, excludedCount && `排除 ${excludedCount}`].filter(Boolean).join(' · ')}</small>}
    </span>
    <IconChevronRight size={16} className="nw-list-arrow" aria-hidden="true" />
  </UnstyledButton>
}

function TaskList({ protection, filter, onFilter, open }) {
  const { jobs } = protection
  const { visible, counts, categories } = protectionList(jobs, filter)
  const issues = filter.status === 'issues'
  const active = filter.query || filter.category !== 'all' || filter.status !== 'all'
  const reset = <button type="button" className="nw-clear" onClick={() => onFilter(PROTECTION_FILTERS)}>清除筛选</button>
  return <>
    <StatusFilters icon={IconCloud} counts={counts} value={filter.status} onChange={status => onFilter({ ...filter, status })} />
    <section className="nw-panel nw-protection-services" aria-label="保护任务">
      <div className="nw-task-filters">
        <ChoiceGroup aria-label="筛选保护任务" variant="tabs" value={filter.category}
          options={Object.entries({ all: '全部类型', ...CATEGORY_LABELS }).map(([value, label]) => ({ value, label, count: categories[value] }))}
          onChange={category => onFilter({ ...filter, category })} />
        <div className="nw-filters">
          <SearchField label="搜索保护任务" placeholder="搜索任务、来源或目标" value={filter.query} onChange={query => onFilter({ ...filter, query })} />
          <button type="button" className="nw-stale" aria-pressed={issues} onClick={() => onFilter({ ...filter, status: issues ? 'all' : 'issues' })}>
            <IconFilter size={15} aria-hidden="true" />失败或未知 {counts.fail + counts.unknown}
          </button>
          {active && visible.length > 0 && reset}
          <span role="status" className="nw-matches">{visible.length} / {jobs.length} 项</span>
        </div>
      </div>
      {visible.length ? <>
        <div className="nw-protection-table-head" aria-hidden="true">
          <span>任务 / 路径</span><span>状态</span><span>恢复点 / 观测</span><span>计划 / 时限</span><span>对象覆盖</span>
        </div>
        {visible.map(job => <TaskRow key={job.jobId} job={job} open={open} />)}
      </> : <Empty title={active ? '没有符合条件的任务' : '尚未登记保护任务'}>{active ? reset : '可在巡检配置中登记备份与同步任务。'}</Empty>}
    </section>
    {visible.length > 0 && <AttentionPanels protection={protection} jobs={visible} open={open} />}
  </>
}

function Timeline({ entries, open }) {
  return <section className="nw-panel" aria-label="备份与同步计划实际时间轴">
    <SectionTitle title="计划与实际时间轴">{entries.length} 条</SectionTitle>
    {!entries.length ? <Empty title="时间窗内没有执行记录">当前窗口没有执行证据，无法判断任务是否按时完成。</Empty>
      : timelineRows(entries).map(entry =>
        <UnstyledButton type="button" className={`nw-protection-timeline-row status-${entry.status}`} key={`${entry.jobId}-${entry.executionId}`}
          onClick={event => open(event, entry.jobId, entry.executionId)} aria-label={`查看 ${entry.jobName} 任务详情，${statusLabel(entry.status)}，${formatTime(timelineTime(entry))}`}>
          <strong>{entry.jobName}</strong>
          <StatusBadge status={entry.status} />
          <span>计划 <time>{formatTime(entry.scheduledAt, '未提供')}</time></span>
          <span>{entry.artifactAt ? '副本' : entry.startedAt ? '开始' : entry.finishedAt ? '结束' : '观测'} <time>{formatTime(timelineTime(entry))}</time>
            {entry.startedAt && !entry.artifactAt && <small>结束 {formatTime(entry.finishedAt, '未提供')}</small>}
          </span>
          <IconChevronRight size={16} className="nw-list-arrow" aria-hidden="true" />
        </UnstyledButton>)}
  </section>
}

function AttentionPanels({ protection, jobs, open }) {
  const { recentFailures, coverageGaps, included, covered, recoveryCount } = protectionAttention(protection, jobs)
  return <div className="nw-attention">
    <section className="nw-panel">
      <SectionTitle title="最近失败">{recentFailures.length} 条</SectionTitle>
      {!recentFailures.length && <Empty title="当前列表未返回失败记录" />}
      {recentFailures.map(failure => <UnstyledButton type="button" key={`${failure.jobId}-${failure.executionId}`} className="nw-attention-row"
        onClick={event => open(event, failure.jobId, failure.reason ? undefined : failure.executionId)} aria-label={`查看失败任务 ${failure.jobName}`}>
        <span><strong>{failure.jobName}</strong> <small>{formatTime(failure.finishedAt, '无完成时间')} · {CONDITION_LABELS[failure.condition]}</small>
          <span className="nw-error-text">{REASONS[failure.reason] || failure.error || failure.items.find(item => item.error)?.error || '未提供错误详情'}</span>
        </span>
        <IconChevronRight size={16} className="nw-list-arrow" aria-hidden="true" />
      </UnstyledButton>)}
    </section>
    <section className="nw-panel">
      <SectionTitle title="覆盖缺口">{coverageGaps.length} 项</SectionTitle>
      <div className="nw-coverage-summary">{included ? `登记对象已覆盖 ${covered}/${included}` : '未登记覆盖对象'} · 恢复验证 {recoveryCount} 次</div>
      {!coverageGaps.length && <Empty title="没有登记缺口">仅统计配置中登记的范围。</Empty>}
      {coverageGaps.map(gap => <UnstyledButton type="button" className="nw-attention-row" key={`${gap.jobId}-${gap.objectId}`}
        onClick={event => open(event, gap.jobId)} aria-label={`查看覆盖缺口 ${gap.name}`}>
        <span><strong>{gap.name}</strong> <StatusBadge status={gap.status} />
          <small>{gap.jobName} · {gap.objectType} · {gapReason(gap.reason)}</small>
        </span>
        <IconChevronRight size={16} className="nw-list-arrow" aria-hidden="true" />
      </UnstyledButton>)}
    </section>
  </div>
}

function ExecutionRecord({ job, record, historical }) {
  const artifact = record?.evidence[0]?.artifactAt
  const state = job.evidenceLevel === 'state'
  return <section className="nw-panel nw-record" data-historical={historical || undefined}>
    <SectionTitle title={historical ? '所选历史记录' : RECORD_TITLES[job.evidenceLevel]}>
      {record && <StatusBadge status={record.status}>{CONDITION_LABELS[record.condition]}</StatusBadge>}
    </SectionTitle>
    {!record && (historical
      ? <Empty title="时间窗内未找到所选记录">请核对时间范围或检查历史记录是否被截断。</Empty>
      : <Empty title="没有来源记录">尚无可核对的执行或观测证据。</Empty>)}
    {record && <>
      <dl className="nw-record-times">
        {job.evidenceLevel === 'execution' && <>
          <div><dt>计划时间</dt><dd>{formatTime(record.scheduledAt, '未提供')}</dd></div>
          <div><dt>开始</dt><dd>{formatTime(record.startedAt, '未提供')}</dd></div>
          <div><dt>结束</dt><dd>{formatTime(record.finishedAt, '未提供')}</dd></div>
        </>}
        {job.evidenceLevel === 'artifact' && <div><dt>副本时间</dt><dd>{formatTime(artifact, '未提供')}</dd></div>}
        {(state || historical) && <div><dt>观测时间</dt><dd>{formatTime(record.observedAt)}</dd></div>}
        <div><dt>对象结果</dt><dd>{formatObjectResult(record, job.evidenceLevel)}</dd></div>
      </dl>
      {record.error && (historical || record.error !== job.detail) && <p className="nw-error-text">{record.error}</p>}
      <details className="nw-raw">
        <summary><IconFileSearch size={15} aria-hidden="true" /> {record.evidence.length} 条证据{record.evidence[0]?.summary && ` · ${record.evidence[0].summary}`}</summary>
        <p>记录 {record.executionId}{record.runId && ` · run ${record.runId}`}</p>
        {record.evidence.map((proof, index) => <p key={index}>{proof.summary || proof.kind} · <code>{proof.ref}</code></p>)}
      </details>
      {record.items.map(item => <details className="nw-object" key={item.objectId}>
        <summary>
          <strong>{item.name}</strong><small>{item.error || item.evidence[0]?.summary || item.objectType}</small>
          <StatusBadge status={item.status} /><IconChevronRight size={15} aria-hidden="true" />
        </summary>
        <div>{item.objectType} · <RecordTime record={item} />
          {item.evidence.length ? item.evidence.map((proof, i) => <code key={i}>{proof.ref}</code>) : <span> · 无对象证据</span>}
        </div>
      </details>)}
      {record.rawEvidence && <details className="nw-raw"><summary>原始执行证据</summary><pre>{record.rawEvidence}</pre></details>}
    </>}
  </section>
}

function Policy({ job }) {
  const { coverage, recovery } = job
  return <>
    <section className="nw-panel">
      <SectionTitle title="计划与来源">{job.timezone}</SectionTitle>
      <dl className="nw-policy">
        <div><dt>计划</dt><dd>{job.schedule || '未知'}</dd></div>
        <div><dt>下一次</dt><dd>{formatTime(job.nextAt, '未计算')}</dd></div>
        <div><dt>保护时限</dt><dd>{formatRpo(job.rpoSeconds)}</dd></div>
        <div><dt>保留策略</dt><dd>{formatRetention(job.retention)}</dd></div>
        <div><dt>配置来源</dt><dd>{job.provider} · {formatTime(job.configObservedAt, '本机清单')}</dd></div>
      </dl>
      {job.configError && job.configError !== job.detail && <p className="nw-error-text">{job.configError}</p>}
    </section>
    <section className="nw-panel">
      <SectionTitle title="覆盖范围">{coverage.includedCount ? `${coverage.coveredCount}/${coverage.includedCount} 已覆盖` : '未登记对象'}</SectionTitle>
      {coverage.gaps.map(gap => <div className="nw-gap" key={gap.objectId}>
        <strong>{gap.name}</strong> <StatusBadge status={gap.status} />
        <small>{gapReason(gap.reason)}</small>
      </div>)}
      <details className="nw-raw">
        <summary>登记对象 {coverage.includedCount} · 排除 {coverage.excludedCount}</summary>
        {coverage.included.map(object => <p key={object.id}>{object.name}</p>)}
        {coverage.excluded.map(object => <p key={object.id}>排除 · {object.name} · {object.reason || '登记排除项'}</p>)}
        {!coverage.includedCount && <p>来源未提供对象清单，无法判断完整覆盖范围。</p>}
      </details>
    </section>
    <section className="nw-panel">
      <SectionTitle title="恢复验证">
        <StatusBadge status={recovery.status}>{recovery.condition === 'never_verified' ? '从未验证' : statusLabel(recovery.status)}</StatusBadge>
      </SectionTitle>
      <p>{recovery.condition === 'never_verified' ? '暂无恢复演练记录，无法确认备份可恢复。'
        : `已验证 ${recovery.verificationCount} 次，通过 ${recovery.verifiedCount} 次，最近一次 ${formatTime(recovery.lastVerifiedAt, '时间未知')}`}</p>
    </section>
  </>
}

function TaskDetail({ detail, error, loading, windowLabel, executionId }) {
  if (error) return <InlineError>{error}</InlineError>
  if (loading || !detail) return <Empty title="正在读取任务详情" state="loading" />
  const { job, audit, executions } = detail
  const historical = Boolean(executionId && executionId !== job.latest?.executionId)
  const record = historical ? executions.find(row => row.executionId === executionId) : job.latest
  const point = protectionPoint(job)
  return <>
    <header className="nw-task-head">
      <div><h2>{job.name}</h2><StatusBadge status={job.status} /></div>
      <span>{job.source} → {job.target} · {CATEGORY_LABELS[job.category]}</span>
      <p><strong>{historical && '当前任务 · '}{reasonOf(job)}</strong>{job.detail && ` · ${job.detail}`}</p>
      <span>{EVIDENCE_HINTS[job.evidenceLevel]}</span>
      <div className="nw-task-times">
        <time>最近观测 {formatTime(job.observedAt, '时间未知')}</time>
        {job.evidenceLevel !== 'state' && <time>{point?.at ? `最近恢复点 ${formatTime(point.at)}` : '暂无恢复点'}</time>}
      </div>
    </header>
    {detail.truncated && <Alert color="yellow" role="status">执行历史已截断，显示 {detail.returnedCount}/{detail.totalCount} 条。审计仅覆盖已返回的执行记录。</Alert>}
    <div className="nw-task-detail-grid">
      <div className="nw-task-reports">
        <ExecutionRecord job={job} record={record} historical={historical} />
        <section className="nw-panel">
          <SectionTitle title="历史记录">{windowLabel} · {executions.length} 条</SectionTitle>
          {!executions.length ? <Empty title="当前窗口没有记录" /> :
            <div className="nw-backup-history">{executions.map(row => <div key={row.executionId}>
              <RecordTime record={row} /><span>{row.error || row.evidence[0]?.summary || formatObjectResult(row, job.evidenceLevel)}</span>
              <StatusBadge status={row.status} />
            </div>)}</div>}
        </section>
        <details className="nw-panel nw-audit">
          <summary>审计时间轴 · {audit.length} 条事件</summary>
          {!audit.length && <Empty title="没有审计事件" />}
          {audit.map(event => <div key={event.eventId}>
            <span><strong>{AUDIT_LABELS[event.action] || event.action}</strong> {event.objectId && <code>{event.objectId}</code>}
              <small>{event.actor} · {formatTime(event.at)} · {event.evidence.length} 条证据</small>
            </span>
            <StatusBadge status={event.status} />
          </div>)}
        </details>
      </div>
      <aside><Policy job={job} /></aside>
    </div>
  </>
}

export function ProtectionPage({ filter, onFilter, protection, loading, error, window, onWindow, onRefresh, selected, onSelect, detail, detailLoading, detailError }) {
  const [view, setView] = React.useState(selected?.view ?? 'tasks')
  const origin = React.useRef(null)
  function open(event, jobId, executionId) {
    const button = event.currentTarget
    const content = button.closest('.nw-content')
    origin.current = { button, content, scrollTop: content.scrollTop }
    onSelect({ jobId, executionId, view })
  }
  React.useLayoutEffect(() => {
    if (selected && origin.current) origin.current.content.scrollTop = 0
    if (!selected && origin.current) {
      const { button, content, scrollTop } = origin.current
      content.scrollTop = scrollTop
      button.focus({ preventScroll: true })
      origin.current = null
    }
  }, [selected])
  return <>
    {selected && <DetailSection className="nw-page nw-protection-detail-body" aria-label="保护任务详情"
      backLabel={view === 'tasks' ? '返回任务列表' : '返回时间轴'} onBack={() => onSelect(null)}>
      <TaskDetail detail={detail?.job.jobId === selected.jobId ? detail : null} executionId={selected.executionId} loading={detailLoading} error={detailError}
        windowLabel={WINDOWS.find(option => option.value === window).label} />
    </DetailSection>}
    <div hidden={Boolean(selected)}>
      <div className="nw-page nw-protection-page">
        <WorkspaceHead title="备份与同步" views={<ChoiceGroup aria-label="切换视图" value={view} options={VIEWS} onChange={setView} />}>
          <RangeControls label="保护时间窗" options={WINDOWS} value={window} onChange={onWindow} loading={loading}
            onRefresh={onRefresh} refreshLabel="刷新来源" />
        </WorkspaceHead>
        {error && <InlineError color={protection ? 'yellow' : 'red'}>{protection ? '部分来源刷新失败' : '备份与同步数据不可用'} · {error}</InlineError>}
        {!protection ? loading && <Empty title="正在读取保护数据" state="loading" /> : <>
          {protection.truncated && <Alert color="yellow" role="status">执行历史已截断，显示 {protection.returnedCount}/{protection.totalCount} 条。请缩小时间窗查看完整记录。</Alert>}
          {view === 'timeline' ? <Timeline entries={protection.timeline} open={open} /> :
            <TaskList protection={protection} filter={filter} onFilter={onFilter} open={open} />}
        </>}
      </div>
    </div>
  </>
}
