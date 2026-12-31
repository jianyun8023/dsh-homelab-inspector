export const PROTECTION_FILTERS = { category: 'all', status: 'all', query: '' }
export const CATEGORY_LABELS = { backup: '备份', sync: '同步', telemetry: '观测' }
export const EVIDENCE_LABELS = { state: '仅状态', artifact: '副本', execution: '执行结果' }
const priority = { fail: 0, unknown: 1, warn: 2, ok: 3 }

// 和设备列表一样，状态计数跟随其它筛选项。分类数量保留搜索范围，便于切换。
export function protectionList(jobs, { query, category, status }) {
  const terms = query.toLowerCase().trim().split(/\s+/)
  const categories = { all: 0, backup: 0, sync: 0, telemetry: 0 }
  const counts = { all: 0, ok: 0, warn: 0, fail: 0, unknown: 0 }
  const visible = []
  for (const job of jobs) {
    const text = [job.name, job.jobId, job.provider, job.source, job.target].join(' ').toLowerCase()
    if (!terms.every(term => text.includes(term))) continue
    categories.all++
    categories[job.category]++
    if (category !== 'all' && category !== job.category) continue
    counts.all++
    counts[job.status]++
    if (status === 'all' || status === job.status || (status === 'issues' && ['fail', 'unknown'].includes(job.status))) visible.push(job)
  }
  visible.sort((a, b) => priority[a.status] - priority[b.status] || Number(b.category === 'backup') - Number(a.category === 'backup'))
  return { visible, counts, categories }
}

// 只在返回的失败记录和缺口中筛选。失败列表在引擎端有上限，空列表不能推断所有执行都正常。
export function protectionAttention(protection, jobs) {
  const names = new Map(jobs.map(job => [job.jobId, job.name]))
  return {
    recentFailures: protection.recentFailures.filter(failure => names.has(failure.jobId)),
    coverageGaps: protection.coverageGaps.filter(gap => names.has(gap.jobId)).map(gap => ({ ...gap, jobName: names.get(gap.jobId) })),
    included: jobs.reduce((sum, job) => sum + job.coverage.includedCount, 0),
    covered: jobs.reduce((sum, job) => sum + job.coverage.coveredCount, 0),
    recoveryCount: jobs.reduce((sum, job) => sum + job.recovery.verificationCount, 0)
  }
}

// 只显示投影提供的恢复点。最近一次失败、未完成或缺少证据时，不能取尝试时间充当成功时间。
export function protectionPoint(job) {
  if (job.evidenceLevel === 'state') return { label: '观测', at: job.observedAt || job.latest?.observedAt }
  const point = job.lastSuccess
  if (!point) return null
  const artifactAt = point.evidence?.[0]?.artifactAt
  if (job.evidenceLevel === 'artifact' && artifactAt) return { label: '副本', at: artifactAt }
  return point.finishedAt ? { label: '完成', at: point.finishedAt } : { label: '副本', at: artifactAt }
}

export function timelineTime(entry) {
  return entry.artifactAt || entry.startedAt || entry.finishedAt || entry.observedAt
}

export function timelineRows(entries) {
  return [...entries].sort((left, right) => Date.parse(timelineTime(right)) - Date.parse(timelineTime(left)))
}
