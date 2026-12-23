import * as React from 'react'
import { DEVICE_STATUS } from '../devices.js'
import {
  Alert,
  Badge,
  Button,
  Card,
  Group,
  Paper,
  SegmentedControl,
  ScrollArea,
  ThemeIcon,
  UnstyledButton
} from '@mantine/core'
import {
  IconAlertTriangle,
  IconCalendarEvent,
  IconChevronRight,
  IconCircleCheck,
  IconCircleDashed,
  IconClock,
  IconDatabaseExport,
  IconEyeCheck,
  IconFileSearch,
  IconGitBranch,
  IconRefresh,
  IconShieldCheck,
  IconX
} from '@tabler/icons-react'
import { Empty, InlineError, WorkspaceHead } from './shared.jsx'
import { formatTime, statusColor } from '../utils.js'

const CONDITION_LABELS = { on_time: '按时', observed: '已观测', late: '延迟', partial: '部分对象', failed: '失败', missed: '漏跑 / 超 RPO', stale: '过期', unknown: '证据不足', never_verified: '从未验证' }
const CATEGORY_LABELS = { backup: '备份', sync: '同步', telemetry: '观测' }
const REASONS = {
  'execution evidence is current': '最近执行已完成',
  'latest successful execution is beyond the RPO': '上次备份已超期',
  'latest execution is close to the RPO': '即将到保护时限',
  'registered protection scope has uncovered objects': '登记范围存在覆盖缺口',
  'one or more required objects failed': '存在失败对象',
  'source reported a state without an execution completion time': '仅有状态，暂无完成记录',
  'latest execution has no finish time': '没有完成记录',
  'documented-manual provider has no live collector': '手动登记，暂无在线采集',
  'no execution evidence': '暂无执行记录'
}

function reasonOf(job) {
  const reason = job.condition === 'missed' ? job.reason : job.configError || job.latest?.error || job.reason
  return REASONS[reason] || reason
}

function backupTime(execution) {
  const artifact = execution?.evidence?.[0]?.artifactAt
  return artifact ? '副本 ' + formatTime(artifact) : formatTime(execution?.finishedAt, '无完成时间')
}

const CATEGORY_ICONS = { backup: IconDatabaseExport, sync: IconGitBranch, telemetry: IconEyeCheck }

function statusLabel(status) {
  return DEVICE_STATUS[status] || '未知'
}

function conditionLabel(condition) {
  return CONDITION_LABELS[condition] || condition || '未知条件'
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

function formatObjectResult(execution) {
  if (!execution) return '无执行证据'
  const items = execution.items || []
  const success = items.filter((item) => item.status === 'ok').length
  if (execution.evidence?.[0]?.artifactAt) return `${success}/${items.length} 项有副本`
  return items.length ? `${success}/${items.length} 对象成功` : '无对象结果'
}

function formatEvidence(execution) {
  if (!execution) return '无证据'
  const evidence = execution.evidence || []
  const observed = execution.observedAt ? formatTime(execution.observedAt) : '时间未知'
  return `${evidence.length} 条证据 · 观测 ${observed}`
}

function ProtectionMetric({ label, value, hint, tone = 'neutral' }) {
  return <div className={`nw-protection-metric tone-${tone}`} data-metric={label}><span className="nw-metric-label">{label}</span><strong>{value}</strong>{hint && <small>{hint}</small>}</div>
}

function StatusBadge({ status, condition, stale = false }) {
  const expired = stale && status !== 'fail'
  const label = expired ? '过期' : statusLabel(status)
  const reason = condition && status !== 'ok' && conditionLabel(condition)
  return <Badge color={statusColor(status, expired)} variant="light" leftSection={status === 'unknown' ? <IconCircleDashed size={11} /> : undefined}>
    {label}{reason && reason !== label ? ` · ${reason}` : ''}
  </Badge>
}

function EvidenceSummary({ execution }) {
  if (!execution) return <span className="nw-protection-unknown-line"><IconCircleDashed size={13} />没有执行证据，状态保持 unknown</span>
  const primary = execution.evidence?.[0]
  return <span className="nw-protection-evidence-line"><IconFileSearch size={13} />{formatEvidence(execution)}{primary?.summary ? ` · ${primary.summary}` : ''}</span>
}

function ServiceRow({ job, selected, onSelect }) {
  const CategoryIcon = CATEGORY_ICONS[job.category] || IconShieldCheck
  const latest = job.latest
  const gapCount = job.coverage?.gaps?.length || 0
  const artifact = latest?.evidence?.[0]?.artifactAt
  const summary = latest?.evidence?.[0]?.summary
  return <UnstyledButton type="button" className={`nw-protection-service-row status-${job.status}${selected ? ' is-selected' : ''}`} onClick={() => onSelect(job.jobId)} aria-pressed={selected} aria-label={`${job.name} 详情，${statusLabel(job.status)}${selected ? '，已选中' : ''}`}>
    <div className="nw-protection-service-name"><ThemeIcon size={38} radius="md" variant="light" color={job.category === 'backup' ? 'cyan' : job.category === 'sync' ? 'violet' : 'orange'}><CategoryIcon size={19} /></ThemeIcon><span><strong>{job.name}</strong><small>{job.source} → {job.target}</small></span></div>
    <div className="nw-protection-service-status">{artifact && job.condition === 'observed' ? <Badge color="cyan" variant="light">有副本</Badge> : <StatusBadge status={job.status} condition={job.condition} stale={job.stale} />}<small title={reasonOf(job)}>{reasonOf(job)}</small></div>
    <div className="nw-protection-service-last"><strong>{backupTime(latest)}</strong><span title={summary}>{summary || formatObjectResult(latest)}</span></div>
    <div className="nw-protection-service-plan"><strong>{job.schedule || '计划未知'}</strong><span>下一次 {job.nextAt ? formatTime(job.nextAt) : '未计算'}</span><small>{formatRpo(job.rpoSeconds)}</small></div>
    <div className="nw-protection-service-coverage"><strong>{job.coverage?.includedCount ? `${job.coverage.coveredCount}/${job.coverage.includedCount}` : job.coverage?.status === 'complete' ? '已观测' : '—'}</strong><span>{gapCount ? `${gapCount} 个覆盖缺口` : '无登记缺口'}</span><IconChevronRight size={16} /></div>
  </UnstyledButton>
}

function Timeline({ entries = [], window }) {
  const time = entry => Date.parse(entry.artifactAt || entry.startedAt || entry.finishedAt || entry.observedAt)
  const sorted = [...entries].sort((left, right) => time(right) - time(left))
  return <section className="nw-protection-section nw-protection-timeline-section"><header className="nw-protection-section-head"><div><h2>计划与实际时间轴</h2></div><Badge color="gray" variant="light">{window || '24h'} · {sorted.length} 条</Badge></header>
    {!sorted.length ? <Empty title="时间窗内没有执行记录">没有计划或实际执行证据，不能把空窗口解释为按时完成。</Empty> : <div className="nw-protection-timeline" role="list" aria-label="备份与同步计划实际时间轴"><div className="nw-protection-timeline-labels"><span><IconCalendarEvent size={13} />计划</span><span><IconClock size={13} />实际</span></div>{sorted.map((entry) => <div className="nw-protection-timeline-row" role="listitem" key={`${entry.jobId}-${entry.executionId}`}><div className="nw-protection-timeline-job"><i className={`nw-protection-timeline-dot status-${entry.status}`} /><strong>{entry.jobName}</strong><small>{CATEGORY_LABELS[entry.category] || entry.category}</small></div><div className="nw-protection-timeline-plan"><time>{entry.scheduledAt ? formatTime(entry.scheduledAt) : '事件驱动 / 未计划'}</time></div><div className={`nw-protection-timeline-actual status-${entry.status}`}><time>{formatTime(entry.artifactAt || entry.startedAt || entry.finishedAt || entry.observedAt)}</time><span>{entry.artifactAt ? '副本时间' : entry.finishedAt ? `结束 ${formatTime(entry.finishedAt)}` : '无结束证据'} · {statusLabel(entry.status)}</span></div></div>)}</div>}
  </section>
}

function FailureCard({ failure, onSelect }) {
  return <UnstyledButton type="button" className="nw-protection-failure" onClick={() => onSelect(failure.jobId)} aria-label={`查看失败任务 ${failure.jobName}`}><div><ThemeIcon size={32} radius="md" variant="light" color="red"><IconAlertTriangle size={17} /></ThemeIcon><span><strong>{failure.jobName}</strong><small>{failure.finishedAt ? formatTime(failure.finishedAt) : '完成时间未知'} · {conditionLabel(failure.condition)}</small></span></div><p>{failure.error || failure.items?.find((item) => item.error)?.error || '执行失败，未提供错误详情'}</p><IconChevronRight size={16} /></UnstyledButton>
}

function CoverageGap({ gap, onSelect }) {
  return <UnstyledButton type="button" className="nw-protection-gap" onClick={() => onSelect(gap.jobId)} aria-label={`查看覆盖缺口 ${gap.name}`}><Badge size="xs" color={statusColor(gap.status)} variant="light">{statusLabel(gap.status)}</Badge><span><strong>{gap.name}</strong><small>{gap.objectType} · {gap.reason}</small></span><IconChevronRight size={15} /></UnstyledButton>
}

function AuditItem({ event }) {
  return <div className="nw-protection-audit-item"><i className={`nw-protection-audit-dot status-${event.status}`} /><div><strong>{event.action}</strong><small>{event.actor} · {formatTime(event.at)}</small>{event.objectId && <code>{event.objectId}</code>}{event.evidence?.length ? <span>{event.evidence.length} 条证据</span> : <span>无证据</span>}</div></div>
}

function ProtectionDetailPanel({ selected, detail, loading, error, onClose }) {
  const job = detail?.job
  const latest = job?.latest
  return <section className="nw-protection-detail-panel nw-protection-detail-body" aria-label="保护任务详情">
    <header className="nw-protection-detail-head"><div><h2>{job?.name || selected}</h2><span>{job ? `${job.source} → ${job.target}` : '读取保护任务详情'}</span></div><ActionClose onClose={onClose} /></header>
    {loading && <Empty title="读取保护详情" state="loading">正在从 Collector 获取执行、对象和证据记录。</Empty>}
    {error && <InlineError className="nw-inline-error">{error}</InlineError>}
    {job && <div className="nw-protection-detail-content">
      {detail.truncated && <Alert color="yellow" role="status">执行历史已截断：显示 {detail.returnedCount}/{detail.totalCount} 条，审计时间轴仅覆盖已返回执行。</Alert>}
      <div className="nw-protection-detail-status"><StatusBadge status={job.status} condition={job.condition} stale={job.stale} /><strong>{reasonOf(job)}</strong><small>{job.observedAt ? `最近观测 ${formatTime(job.observedAt)}` : '没有观测时间'}</small></div>
      <div className="nw-protection-facts"><Paper><small>计划</small><strong>{job.schedule || '未知'}</strong><span>下一次 {job.nextAt ? formatTime(job.nextAt) : '未计算'}</span></Paper><Paper><small>目标 / RPO</small><strong>{job.target}</strong><span>{formatRpo(job.rpoSeconds)}</span></Paper><Paper><small>保留</small><strong>{formatRetention(job.retention)}</strong><span>{job.timezone}</span></Paper><Paper><small>配置证据</small><strong>{formatTime(job.configObservedAt, '未读取来源配置')}</strong><span>{job.configError || (job.configObservedAt ? '已读取来源' : '按本机清单显示')}</span></Paper></div>
      <section className="nw-protection-detail-section"><div className="nw-protection-detail-title"><h3>{latest?.evidence?.[0]?.artifactAt ? '最近副本' : '最近一次执行'}</h3><Badge color={statusColor(latest?.status || 'unknown')} variant="light">{latest ? conditionLabel(latest.condition) : '无记录'}</Badge></div>{!latest ? <Empty title="无执行证据">不能因为控制器或配置存在就显示备份成功。</Empty> : <><div className="nw-protection-execution-times"><Paper><small>计划时间</small><strong>{latest.scheduledAt ? formatTime(latest.scheduledAt) : '未提供'}</strong></Paper><Paper><small>开始</small><strong>{latest.startedAt ? formatTime(latest.startedAt) : '未提供'}</strong></Paper><Paper><small>{latest.evidence?.[0]?.artifactAt ? '副本时间' : '结束'}</small><strong>{backupTime(latest)}</strong></Paper><Paper><small>对象结果</small><strong>{formatObjectResult(latest)}</strong></Paper></div><EvidenceSummary execution={latest} /><div className="nw-protection-items">{(latest.items || []).map((item) => <div className={`nw-protection-item status-${item.status}`} key={item.objectId}><span className="nw-protection-item-dot" /><span><strong>{item.name}</strong><small>{item.objectType} · {backupTime(item)}</small>{!item.error && item.evidence?.[0]?.summary && <small>{item.evidence[0].summary}</small>}{item.error && <em>{item.error}</em>}<code>{item.evidence?.[0]?.ref || '无对象证据'}</code></span><StatusBadge status={item.status} /></div>)}</div>{latest.rawEvidence && <details className="nw-raw"><summary>原始执行证据</summary><pre>{latest.rawEvidence}</pre></details>}</>}</section>
      {detail.executions?.length > 0 && <section className="nw-protection-detail-section">
        <div className="nw-protection-detail-title"><h3>窗口内的执行与副本</h3><span>{detail.executions.length} 条</span></div>
        <div className="nw-backup-history">{detail.executions.map(row => <div key={row.executionId}>
          <time>{backupTime(row)}</time><span>{row.error || row.evidence?.[0]?.summary || formatObjectResult(row)}</span>
          {row.evidence?.[0]?.artifactAt && row.status === 'warn' ? <Badge color="cyan" variant="light">副本</Badge> : <StatusBadge status={row.status} />}
        </div>)}</div>
      </section>}
      <section className="nw-protection-detail-section"><div className="nw-protection-detail-title"><h3>覆盖范围</h3><span>{job.coverage.coveredCount}/{job.coverage.includedCount} 已覆盖 · {job.coverage.excludedCount} 项排除</span></div><div className="nw-protection-coverage-block"><strong>登记对象</strong>{job.coverage.included.length ? job.coverage.included.map((object) => <span key={object.id}><IconCircleCheck size={13} />{object.name}</span>) : <small>来源未声明对象清单；不推断为全部覆盖。</small>}</div><div className="nw-protection-coverage-block is-excluded"><strong>排除与缺口</strong>{job.coverage.excluded.length ? job.coverage.excluded.map((object) => <span key={object.id}><IconAlertTriangle size={13} />{object.name} · {object.reason || '登记排除项'}</span>) : <small>没有登记排除项</small>}</div></section>
      <section className="nw-protection-detail-section"><div className="nw-protection-detail-title"><h3>恢复验证</h3><StatusBadge status={job.recovery.status} condition={job.recovery.condition} /></div><Alert color="gray" icon={<IconShieldCheck size={16} />}>{job.recovery.condition === 'never_verified' ? 'Never verified：存在备份证据不等于已经验证可恢复。当前没有真实恢复演练记录。' : `${job.recovery.verificationCount} 次恢复验证，最近 ${job.recovery.lastVerifiedAt ? formatTime(job.recovery.lastVerifiedAt) : '时间未知'}`}</Alert></section>
      <section className="nw-protection-detail-section"><div className="nw-protection-detail-title"><h3>审计时间轴</h3><span>{detail.audit.length} 条事件</span></div>{detail.audit.length ? <div className="nw-protection-audit">{detail.audit.map((event) => <AuditItem event={event} key={event.eventId} />)}</div> : <Empty title="没有审计事件">当前任务尚未留下可钻取的执行事件。</Empty>}</section>
    </div>}
  </section>
}

function ActionClose({ onClose }) {
  return <Button className="nw-protection-close" variant="subtle" color="gray" onClick={onClose} aria-label="关闭保护任务详情"><IconX size={18} /></Button>
}

export function ProtectionPage({ filter, onFilter, protection, loading, error, window, onWindow, onRefresh, selected, onSelect, detail, detailLoading, detailError, onCloseDetail }) {
  if (selected) return <ProtectionDetailPanel selected={selected} detail={detail} loading={detailLoading} error={detailError} onClose={onCloseDetail} />
  const jobs = protection?.jobs || []
  const severity = { fail: 0, unknown: 1, warn: 2, ok: 3 }
  const visible = jobs.filter(job => filter === 'all' || (filter === 'issues' ? ['fail', 'unknown'].includes(job.status) : job.category === filter))
    .sort((a, b) => severity[a.status] - severity[b.status] || Number(b.category === 'backup') - Number(a.category === 'backup'))
  const counts = protection?.counts || { ok: 0, warn: 0, fail: 0, unknown: 0 }
  const backups = jobs.filter(job => job.category === 'backup')
  const gaps = protection?.coverageGaps || []
  const failures = protection?.recentFailures || []
  const included = jobs.reduce((sum, job) => sum + (job.coverage?.includedCount || 0), 0)
  const covered = jobs.reduce((sum, job) => sum + (job.coverage?.coveredCount || 0), 0)
  return <div className="nw-page nw-protection-page">
    <WorkspaceHead title="备份与同步"><Group gap="sm" wrap="nowrap"><SegmentedControl value={window} onChange={onWindow} aria-label="保护时间窗" data={[{ value: '24h', label: '24H' }, { value: '7d', label: '7D' }, { value: '30d', label: '30D' }]} /><Button variant="default" leftSection={<IconRefresh size={16} />} onClick={onRefresh} loading={loading}>刷新来源</Button></Group></WorkspaceHead>
    {error && <InlineError className="nw-inline-error" color="yellow">部分保护来源刷新失败：{error}。对应任务已保持 unknown 或原有失败状态。</InlineError>}
    <div className="nw-protection-metrics">
      <ProtectionMetric label="备份任务" value={protection ? backups.length : '—'} hint={protection ? `共 ${jobs.length} 项任务` : '等待读取'} />
      <ProtectionMetric label="执行成功" value={protection ? counts.ok : '—'} hint="证据未超期" tone="ok" />
      <ProtectionMetric label="提醒 / 失败" value={protection ? `${counts.warn} / ${counts.fail}` : '—'} hint="需要人工关注" tone={counts.fail ? 'fail' : 'warn'} />
      <ProtectionMetric label="未知" value={protection ? counts.unknown : '—'} hint="证据不足" tone="stale" />
      <ProtectionMetric label="对象覆盖" value={protection ? `${covered}/${included}` : '—'} hint={gaps.length ? `${gaps.length} 个缺口` : '登记范围'} tone={!protection || !included ? 'neutral' : gaps.length ? 'warn' : 'ok'} />
      <ProtectionMetric label="恢复验证" value={protection?.recovery?.verificationCount || (protection ? '0' : '—')} hint="仅计实际验证" tone="stale" />
    </div>
    {!protection && loading ? <Paper className="nw-protection-empty-panel" radius="lg"><Empty title="读取保护投影" state="loading">正在从 Collector 获取保护任务执行证据。</Empty></Paper> : !protection ? <Paper className="nw-protection-empty-panel" radius="lg"><Empty title="保护数据不可用">Collector 没有返回保护投影；不会用控制器 Healthy 或配置存在替代备份成功。</Empty></Paper> : <>
      <Paper className="nw-protection-services" radius="lg"><header className="nw-protection-panel-head"><div><h2>任务与最近记录</h2></div><SegmentedControl aria-label="筛选保护任务" value={filter} onChange={onFilter} size="xs" data={[
        { value: 'all', label: `全部 ${jobs.length}` },
        { value: 'backup', label: `备份 ${backups.length}` },
        { value: 'sync', label: '同步' }, { value: 'telemetry', label: '观测' },
        { value: 'issues', label: `失败或未知 ${counts.fail + counts.unknown}` }
      ]} /></header><div className="nw-protection-table-head"><span>服务</span><span>状态</span><span>最近执行 / 副本</span><span>计划 / 下一次</span><span>覆盖</span></div><ScrollArea type="auto" offsetScrollbars><div className="nw-protection-service-list">{!visible.length && <Empty title="此分类暂无任务" />}{visible.map((job) => <ServiceRow key={job.jobId} job={job} selected={selected === job.jobId} onSelect={onSelect} />)}</div></ScrollArea></Paper>
      {protection?.truncated && <Alert color="yellow" role="status">执行历史已截断：显示 {protection.returnedCount}/{protection.totalCount} 条。请缩小时间窗查看；时间轴与最近失败列表不代表完整历史。</Alert>}
      <Timeline entries={protection?.timeline || []} window={protection?.window || window} />
      <div className="nw-protection-lower-grid"><Paper className="nw-protection-section nw-protection-failures"><header className="nw-protection-section-head"><div><h2>最近失败</h2></div><Badge color={failures.length ? 'red' : 'gray'} variant="light">{failures.length}</Badge></header>{failures.length ? <div className="nw-protection-failure-list">{failures.map((failure) => <FailureCard key={failure.executionId} failure={failure} onSelect={onSelect} />)}</div> : <Empty title="时间窗内没有失败记录">仍请检查每个任务的最近完成时间和证据。</Empty>}</Paper><Paper className="nw-protection-section nw-protection-gaps"><header className="nw-protection-section-head"><div><h2>覆盖缺口</h2></div><Badge color={gaps.length ? 'yellow' : 'gray'} variant="light">{gaps.length}</Badge></header>{gaps.length ? <div className="nw-protection-gap-list">{gaps.slice(0, 12).map((gap) => <CoverageGap key={`${gap.jobId}-${gap.objectId}`} gap={gap} onSelect={onSelect} />)}</div> : <Empty title="没有登记缺口">仅表示 inventory 没有登记排除项，不等于未发现所有业务数据。</Empty>}</Paper></div>
    </>}
  </div>
}
