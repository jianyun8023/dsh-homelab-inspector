import { componentById } from '../registry/components.js'

export const STATUS_LABELS = { ok: 'OK', warn: 'WARN', fail: 'FAIL', unknown: '未知', unmonitored: '未覆盖' }

export const STATUS_COLORS = { ok: 'green', warn: 'yellow', fail: 'red', stale: 'gray', unknown: 'gray', unmonitored: 'gray' }

export function statusColor(status, stale = false) {
  return STATUS_COLORS[stale ? 'stale' : status] || 'gray'
}

export function formatTime(value, fallback = '—') {
  if (!value) return fallback
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? fallback : date.toLocaleString('zh-CN', { hour12: false })
}

export function formatClock(value) {
  if (!value) return '—'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
}

export function formatDuration(value, now = Date.now()) {
  const started = Date.parse(value)
  if (!Number.isFinite(started)) return '时间未知'
  const seconds = Math.max(0, Math.floor((now - started) / 1000))
  if (seconds < 60) return `${seconds} 秒`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes} 分钟`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时 ${minutes % 60} 分钟`
  return `${Math.floor(hours / 24)} 天 ${hours % 24} 小时`
}

export function latestNodeTime(nodes = []) {
  const values = nodes.map((node) => Date.parse(node.updatedAt)).filter(Number.isFinite)
  return values.length ? new Date(Math.max(...values)).toISOString() : null
}

export function moduleIcon(module = '') {
  return componentById(module)?.badge || 'NW'
}

export function moduleLabel(module = '') {
  return componentById(module)?.label || (typeof module === 'string' && module) || '未绑定模块'
}
