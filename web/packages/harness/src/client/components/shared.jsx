import * as React from 'react'
import { Alert, Badge, ThemeIcon, UnstyledButton } from '@mantine/core'
import { IconAlertTriangle, IconChevronRight, IconInfoCircle } from '@tabler/icons-react'
import { formatTime, moduleLabel, statusColor } from '../utils.js'
import { DEVICE_STATUS, freshnessLabel } from '../devices.js'
import { DeviceIcon } from './DeviceIcon.jsx'

export function Empty({ title, children, state = 'empty', className = '' }) {
  const loading = state === 'loading'
  return <div className={`nw-empty nw-state-${state} ${className}`.trim()} data-state={state} role="status" aria-live="polite" aria-busy={loading || undefined} aria-label={title}>
    <ThemeIcon size={48} radius="xl" variant="light" color="gray"><IconInfoCircle size={24} /></ThemeIcon>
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

const sampleTime = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })

export function NodeList({ nodes, selected, onSelect, empty = '没有符合条件的设备', loading = false, table = false, onReset }) {
  if (loading) return <Empty title="正在读取设备状态" state="loading" />
  if (!nodes.length) return <Empty title={empty}>{onReset ? <button className="nw-clear" type="button" onClick={onReset}>清除筛选</button> : '请核对巡检配置中的设备清单。'}</Empty>
  return <div className="nw-node-list">
    {table && <div className="nw-device-columns" aria-hidden="true"><span>设备 / 地址</span><span className="nw-list-site">站点</span><span className="nw-list-modules">组件</span><span className="nw-list-time">最近采集</span><span>状态</span></div>}
    {nodes.map((node) => {
      const health = DEVICE_STATUS[node.status] || '未知'
      const modules = node.components?.map(moduleLabel).join(' / ') || '未声明组件'
      return <UnstyledButton type="button" key={node.id} className={`nw-node-row status-${node.status}${selected === node.id ? ' is-selected' : ''}`} onClick={() => onSelect(node.id)} aria-pressed={selected === node.id}>
        <DeviceIcon components={node.components} />
        <span className="nw-list-copy">
          <strong title={node.name || node.id}>{node.name || node.id}</strong>
          <small>{node.address || '地址未配置'}{table && <span> · {node.siteName}</span>}</small>
        </span>
        {table && <>
          <span className="nw-list-site">{node.siteName}</span>
          <span className="nw-list-modules" title={modules}><span>{modules}</span>{node.checkId && <small title={node.checkId}>{node.checkId}{node.anomalyCount > 1 && ` +${node.anomalyCount - 1}`}</small>}</span>
          <span className="nw-list-time" title={formatTime(node.updatedAt)}>{Number.isFinite(Date.parse(node.updatedAt)) ? sampleTime.format(new Date(node.updatedAt)) : '无记录'}</span>
        </>}
        <span className="nw-list-health">
          <Badge color={statusColor(node.status)} variant="light"><i />{health}</Badge>
          {node.stale && <small>{freshnessLabel(node)}</small>}
        </span>
        {table && <IconChevronRight className="nw-list-arrow" size={16} aria-hidden="true" />}
      </UnstyledButton>
    })}
  </div>
}

export function WorkspaceHead({ eyebrow, title, sub, children }) {
  return <div className="nw-workspace-head"><div><small>{eyebrow}</small><h1>{title}</h1>{sub && <p className="page-sub">{sub}</p>}</div>{children}</div>
}
