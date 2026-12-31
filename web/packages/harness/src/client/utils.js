import { componentById } from '../registry/components.js'

export const STATUS_COLORS = { ok: 'green', warn: 'yellow', fail: 'red', stale: 'gray', unknown: 'gray', unmonitored: 'gray' }

const STATUS_RANK = { ok: 0, warn: 1, fail: 2 }

// 巡检结果按严重程度排序；未登记的状态与 ok 同级，不提升优先级。
export function statusRank(status) {
  return STATUS_RANK[status] || 0
}

export function statusColor(status, stale = false) {
  return STATUS_COLORS[stale ? 'stale' : status] || 'gray'
}

export function formatTime(value, fallback = '—') {
  if (!value) return fallback
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? fallback : date.toLocaleString('zh-CN', { hour12: false })
}

const SHORT_TIME = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })

export function formatShortTime(value, fallback) {
  return Number.isFinite(Date.parse(value)) ? SHORT_TIME.format(new Date(value)) : fallback
}

// 配置版本去掉 inventory-v<schema>-sha256- 前缀，只显示摘要开头。
export function shortConfigVersion(version, length) {
  return version?.replace(/^inventory-v[0-9]+-sha256-/, '').slice(0, length)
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

export function moduleLabel(module = '') {
  return componentById(module)?.label || (typeof module === 'string' && module) || '未绑定模块'
}
