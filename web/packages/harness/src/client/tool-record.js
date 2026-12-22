export const TOOL_TITLES = {
  homelab_overview: '健康投影', homelab_inventory: '设备清单', homelab_target: '节点巡检',
  homelab_observability_context: '观测上下文', homelab_metrics_read: '指标', homelab_logs_read: '日志',
  homelab_history: '巡检历史', homelab_storage_overview: '硬盘状态', homelab_storage_read: 'SMART 历史',
  homelab_run_check: '只读巡检', homelab_run_status: '巡检进度'
}

// Recorded tool JSON is an untrusted boundary; never substitute today's live projection.
export function readToolRecord(phase, block) {
  if (phase !== 'result') return { status: phase === 'preparing' ? '准备参数' : '读取中', raw: '' }
  const raw = block.content.filter((part) => part.type === 'text').map((part) => part.text).join('\n')
  if (block.isError) return { status: '调用失败', error: true, raw }
  let value
  let args
  try {
    value = JSON.parse(raw)
    args = JSON.parse(block.call?.argsRaw || '{}')
  } catch { return { status: '结果无法解析', error: true, raw } }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { status: '结果格式未知', error: true, raw }
  if (!args || typeof args !== 'object' || Array.isArray(args)) args = {}
  const text = (v) => typeof v === 'string' || typeof v === 'number' ? String(v) : undefined
  const warnings = Array.isArray(value.warnings) ? value.warnings.map(text).filter(Boolean) : []
  const incomplete = value.complete === false || value.truncated === true || (value.status === 'finished' && value.valid === false)
  const status = block.name === 'homelab_run_check' ? '已入队' : ({ queued: '排队中', running: '执行中', finished: '执行完成', failed: '执行失败' }[value.status] || '已读取')
  return {
    raw, status, error: value.status === 'failed', incomplete, warnings,
    target: text(args.target), runId: text(value.runId ?? (block.name.startsWith('homelab_run_') ? value.id : undefined)),
    at: text(value.generatedAt ?? value.observedAt ?? value.fetchedAt ?? value.queriedAt ?? value.finishedAt ?? value.startedAt ?? value.queuedAt),
    configVersion: text(value.configVersion ?? value.config?.version),
    nodes: Array.isArray(value.nodes) ? value.nodes.length : undefined,
    stale: Array.isArray(value.nodes) ? value.nodes.filter((node) => node?.stale === true).length : undefined,
    anomalies: Array.isArray(value.anomalies) ? value.anomalies.length : undefined,
    checks: Array.isArray(value.latest) ? value.latest.flatMap((result) => Array.isArray(result?.checks) ? result.checks : []).map((check) => ({ id: text(check?.checkId), status: text(check?.status) })).filter((check) => check.id) : [],
    evidence: Array.isArray(value.latest) ? value.latest.map((result) => [text(result?.module), text(result?.runId), text(result?.observedAt), text(result?.configVersion)].filter(Boolean).join(' · ')) : []
  }
}
