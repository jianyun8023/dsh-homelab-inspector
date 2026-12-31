import * as React from 'react'
import { Alert, Badge, Button, UnstyledButton } from '@mantine/core'
import { IconAlertTriangle, IconArrowLeft, IconChevronRight, IconCircleCheck, IconCircleX, IconHelpCircle, IconRefresh, IconSearch, IconShieldOff } from '@tabler/icons-react'
import { formatTime, moduleLabel, statusColor, formatShortTime } from '../utils.js'
import { DEVICE_STATUS, freshnessLabel, statusLabel } from '../devices.js'
import { DeviceIcon } from './DeviceIcon.jsx'

// 视图、时间范围和列表筛选共用选择与键盘行为，页面负责保存选择。
export function ChoiceGroup({ 'aria-label': label, value, options, onChange, variant = 'switch' }) {
  const move = event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    const buttons = [...event.currentTarget.querySelectorAll('button:enabled')]
    const current = buttons.indexOf(event.target)
    if (current < 0) return
    event.preventDefault()
    const step = event.key === 'ArrowLeft' ? -1 : 1
    const index = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
      : (current + step + buttons.length) % buttons.length
    buttons[index].focus()
    buttons[index].click()
  }
  return <div role="group" aria-label={label} className={`nw-choices nw-${variant}`} onKeyDown={move}>
    {options.map(({ value: key, label, icon: Icon, count, disabled }) =>
      <button key={key} type="button" aria-pressed={value === key} disabled={disabled} onClick={() => onChange(key)}>
        {Icon && <Icon size={16} stroke={1.8} aria-hidden="true" />}{label}{count != null && <span>{count}</span>}
      </button>)}
  </div>
}

export function RangeControls({ label, value, options, onChange, loading, onRefresh, refreshLabel = '刷新' }) {
  return <div className="nw-range-controls">
    <ChoiceGroup aria-label={label} value={value} options={options} onChange={onChange} />
    <Button variant="default" aria-label={refreshLabel} title={refreshLabel} leftSection={<IconRefresh aria-hidden="true" size={16} />} loading={loading} onClick={onRefresh}>{refreshLabel}</Button>
  </div>
}

export function BackButton({ children, onClick, ref, className = '', autoFocus }) {
  return <button type="button" className={`nw-back ${className}`} ref={ref} autoFocus={autoFocus} onClick={onClick}>
    <IconArrowLeft size={16} aria-hidden="true" />{children}
  </button>
}

export function DetailSection({ 'aria-label': label, className, backLabel, onBack, children }) {
  return <section aria-label={label} className={className} onKeyDown={event => {
    if (event.key !== 'Escape' || event.defaultPrevented || event.target.tagName === 'SELECT') return
    event.stopPropagation()
    onBack()
  }}>
    <BackButton autoFocus onClick={onBack}>{backLabel}</BackButton>
    {children}
  </section>
}

export function SearchField({ label, placeholder, value, onChange }) {
  return <label className="nw-search"><IconSearch size={16} aria-hidden="true" />
    <input type="search" aria-label={label} placeholder={placeholder} value={value} onChange={event => onChange(event.target.value)} />
  </label>
}

export function SectionTitle({ title, children }) {
  return <div className="nw-section-title"><h3>{title}</h3>{children && <span>{children}</span>}</div>
}

export function StatusBadge({ status, children }) {
  return <Badge className={`nw-health status-${status}`} color={statusColor(status)} variant="light">{children ?? statusLabel(status)}</Badge>
}

const statusIcons = { ok: IconCircleCheck, warn: IconAlertTriangle, fail: IconCircleX, unknown: IconHelpCircle, unmonitored: IconShieldOff }

export function StatusFilters({ counts, value, onChange, icon: AllIcon, loading }) {
  return <div className="nw-metrics nw-status-filters" role="group" aria-label="按状态筛选">
    {Object.entries({ all: AllIcon, ...statusIcons }).map(([key, Icon]) => {
      if (counts[key] == null) return null
      return <button type="button" key={key} className={`status-${key}${!counts[key] ? ' is-zero' : ''}`}
        aria-pressed={value === key} disabled={loading} onClick={() => onChange(key)}>
        <span><Icon size={16} stroke={1.8} aria-hidden="true" />{key === 'all' ? '全部' : DEVICE_STATUS[key]}</span>
        <strong>{loading ? '—' : counts[key]}</strong>
      </button>
    })}
  </div>
}

export function Empty({ title, children, state = 'empty', className = '' }) {
  const loading = state === 'loading'
  return <div className={`nw-empty nw-state-${state} ${className}`.trim()} data-state={state} role="status" aria-live="polite" aria-busy={loading || undefined} aria-label={title}>
    <strong>{title}</strong><span>{children}</span>
  </div>
}

export function InlineError({ title, children, className = '', color = 'red' }) {
  return <Alert className={className} color={color} icon={<IconAlertTriangle size={17} />} role="alert" aria-live="assertive">
    {title && <strong>{title}</strong>}{children}
  </Alert>
}

export function NoProjection({ children = '等待 Collector 返回首个当前投影；不会显示伪造的正常状态。' }) {
  return <Empty title="当前投影不可用" state="loading" className="nw-no-projection">{children}</Empty>
}

export function NodeList({ nodes, selected, onSelect, empty = '没有符合条件的设备', loading = false, table = false, onReset }) {
  if (loading) return <Empty title="正在读取设备状态" state="loading" />
  if (!nodes.length) return <Empty title={empty}>{onReset ? <button className="nw-clear" type="button" onClick={onReset}>清除筛选</button> : '请核对巡检配置中的设备清单。'}</Empty>
  return <div className="nw-node-list">
    {table && <div className="nw-device-columns" aria-hidden="true"><span>设备 / 地址</span><span className="nw-list-site">站点</span><span className="nw-list-modules">组件</span><span className="nw-list-time">最近采集</span><span>状态</span></div>}
    {nodes.map((node) => {
      const modules = node.components?.map(moduleLabel).join(' / ') || '未声明组件'
      return <UnstyledButton type="button" key={node.id} data-node-link={node.id} className={`nw-node-row status-${node.status}${selected === node.id ? ' is-selected' : ''}`} onClick={() => onSelect(node.id)} aria-pressed={selected == null ? undefined : selected === node.id}>
        <DeviceIcon components={node.components} />
        <span className="nw-list-copy">
          <strong title={node.name || node.id}>{node.name || node.id}</strong>
          <small>{node.address || '地址未配置'}{table && <span> · {node.siteName}</span>}</small>
        </span>
        {table && <>
          <span className="nw-list-site">{node.siteName}</span>
          <span className="nw-list-modules" title={modules}><span>{modules}</span>{node.checkId && <small title={node.checkId}>{node.checkId}{node.anomalyCount > 1 && ` +${node.anomalyCount - 1}`}</small>}</span>
          <span className="nw-list-time" title={formatTime(node.updatedAt)}>{formatShortTime(node.updatedAt, '无记录')}</span>
        </>}
        <span className="nw-list-health">
          <StatusBadge status={node.status} />
          {node.stale && <small>{freshnessLabel(node)}</small>}
        </span>
        {table && <IconChevronRight className="nw-list-arrow" size={16} aria-hidden="true" />}
      </UnstyledButton>
    })}
  </div>
}

export function WorkspaceHead({ title, views, children }) {
  return <div className="nw-workspace-head"><div>{views ? <><h1 className="nw-visually-hidden">{title}</h1>{views}</> : <h1>{title}</h1>}</div>{children}</div>
}
