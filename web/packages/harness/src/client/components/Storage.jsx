import * as React from 'react'
import { Badge, Button, Paper, ScrollArea, SegmentedControl, UnstyledButton } from '@mantine/core'
import { IconArrowLeft, IconChevronRight, IconDatabase, IconRefresh, IconTemperature, IconTimeline, IconX } from '@tabler/icons-react'
import { Empty, InlineError, WorkspaceHead } from './shared.jsx'
import { formatCapacity, workloadTiles, workloadSectionTitle } from '../storage-tiles.js'
import { diskKey, storageTemperatureHistory, temperaturePlot } from '../storage-history.js'
import { formatTime, statusColor } from '../utils.js'

const DURATIONS = [
  { label: '7 天', value: 'week' },
  { label: '30 天', value: 'month' },
  { label: '1 年', value: 'year' },
  { label: '全部', value: 'forever' }
]
const shortDate = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })

function diskState(disk, generatedAt) {
  if (disk.deviceStatus !== 0) return 'fail'
  const age = Date.parse(generatedAt) - Date.parse(disk.collectedAt)
  return !Number.isFinite(age) || age >= 24 * 60 * 60 * 1000 ? 'warn' : 'ok'
}

function stateLabel(disk, generatedAt) {
  const state = diskState(disk, generatedAt)
  if (state === 'fail') return 'SMART FAIL'
  if (state === 'warn') return disk.collectedAt ? '采集过期' : '无采集'
  return 'SMART OK'
}

function TemperatureChart({ points, smartCount = 0 }) {
  const plot = React.useMemo(() => temperaturePlot(points, smartCount), [points, smartCount])
  const [index, setIndex] = React.useState(null)
  if (!plot) return <Empty title="温度历史不足">至少需要两个不同时刻的温度采样。</Empty>
  const { min, max, path, historyPath, samples } = plot
  const current = samples[index] ?? samples.at(-1)
  const axisDate = historyPath ? date => new Date(date).toLocaleDateString('zh-CN') : date => shortDate.format(new Date(date))
  const inspect = (event) => {
    const rect = event.currentTarget.getBoundingClientRect()
    const x = (event.clientX - rect.left) / rect.width * 100
    setIndex(samples.reduce((nearest, sample, i) =>
      Math.abs(sample.x - x) < Math.abs(samples[nearest].x - x) ? i : nearest, 0))
  }
  const step = (event) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    event.preventDefault()
    const next = (index ?? samples.length - 1) + (event.key === 'ArrowLeft' ? -1 : 1)
    setIndex(Math.max(0, Math.min(next, samples.length - 1)))
  }
  return <div className="nw-temperature-chart">
    <div className="nw-chart-readout">
      <span>{formatTime(current.date)} <b>{current.temp}°C</b></span>
      <span>最低 {min}° · 最高 {max}°</span>
    </div>
    <div className="nw-chart-plot">
      <svg viewBox="0 0 100 100" role="img" aria-label={`温度历史，最低 ${min}°C，最高 ${max}°C`} preserveAspectRatio="none"
        tabIndex={0} onPointerMove={inspect} onPointerDown={inspect} onPointerLeave={(event) => { if (event.pointerType === 'mouse') setIndex(null) }}
        onKeyDown={step} onBlur={() => setIndex(null)}>
        <title>移动指针或按左右方向键查看采样</title>
        <defs><linearGradient id="nw-temp-fill" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="currentColor" stopOpacity=".24" /><stop offset="1" stopColor="currentColor" stopOpacity=".02" /></linearGradient></defs>
        <path className="nw-temperature-area" d={`${path} L100,100 L${samples[smartCount].x},100 Z`} />
        {historyPath && <path className="nw-temperature-line nw-smart-line" d={historyPath} />}
        <path className="nw-temperature-line" d={path} />
        {index != null && <line x1={current.x} x2={current.x} y1={0} y2={100} />}
      </svg>
      {samples.slice(0, smartCount).map(sample =>
        <i key={sample.date} className="nw-smart-point" style={{ left: `${sample.x}%`, top: `${sample.y}%` }} />)}
      <i style={{ left: `${current.x}%`, top: `${current.y}%` }} />
    </div>
    <div className="nw-chart-axis">
      <span>{axisDate(points[0].date)}</span>
      <span>{axisDate(points.at(-1).date)}</span>
    </div>
  </div>
}

function DiskDetail({ disk, detail, loading, error, duration, generatedAt, changingRange, onClose }) {
  const body = React.useRef(null)
  React.useLayoutEffect(() => { if (body.current) body.current.scrollTop = 0 }, [duration])
  if (!disk) return <div className="nw-disk-detail-empty"><IconDatabase size={34} /><strong>选择一块磁盘</strong><span>查看温度曲线、累计读写和健康指标</span></div>
  const snapshots = [...(detail?.snapshots ?? [])].sort((a, b) => Date.parse(a.date) - Date.parse(b.date))
  const latest = snapshots.at(-1)
  const first = snapshots.length > 1 ? snapshots[0] : null
  const temperature = storageTemperatureHistory(disk, detail, duration, generatedAt)
  const hours = disk.powerOnHours ?? latest?.powerOnHours
  return <>
    <header>
      <div>
        <h2>{disk.label || disk.deviceName || disk.modelName}</h2>
        <span>{[disk.hostId, disk.label && disk.deviceName, disk.protocol, formatCapacity(disk.capacity)].filter(Boolean).join(' · ')}</span>
      </div>
      <Badge color={statusColor(diskState(disk, generatedAt))} variant="light">{stateLabel(disk, generatedAt)}</Badge>
      <UnstyledButton type="button" className="nw-disk-close" aria-label="关闭硬盘详情" onClick={onClose}><IconX size={17} /></UnstyledButton>
    </header>
    <div className="nw-disk-detail-body" ref={body}>
      <section className="nw-storage-section nw-storage-temperature">
        <div className="nw-storage-section-title"><IconTemperature size={17} /><strong>历史温度</strong>
          {!changingRange && temperature.points.length > 0 && <span>{temperature.smartCount
            ? <><em>SMART {temperature.smartCount} 点</em> · 汇总 {temperature.points.length - temperature.smartCount} 点</>
            : `Scrutiny ${temperature.source} · ${temperature.points.length} 点`}</span>}
        </div>
        {changingRange || (temperature.points.length < 2 && loading)
          ? <Empty title="读取温度历史" state="loading">正在加载温度采样。</Empty>
          : temperature.points.length < 2 && error ? <InlineError title="温度历史不可用">{error}</InlineError>
            : <TemperatureChart key={`${duration}-${temperature.smartCount || 0}`} points={temperature.points} smartCount={temperature.smartCount} />}
      </section>
      <dl className="nw-disk-facts">
        <div><dt>当前温度</dt><dd>{Number.isFinite(disk.temp) ? `${disk.temp}°C` : '—'}</dd></div>
        <div><dt>通电时间</dt><dd>{Number.isFinite(hours) ? `${hours.toLocaleString('zh-CN')} 小时` : '—'}</dd></div>
        <div><dt>通电次数</dt><dd>{latest?.powerCycleCount?.toLocaleString('zh-CN') ?? '—'}</dd></div>
        <div className="nw-disk-spec"><dt>型号</dt><dd>{disk.modelName || '—'}</dd></div>
        <div className="nw-disk-spec"><dt>采集时间</dt><dd>{formatTime(disk.collectedAt)}</dd></div>
      </dl>
      <section className="nw-storage-section">
        <div className="nw-storage-section-title"><IconTimeline size={17} /><strong>{workloadSectionTitle(disk.protocol)}</strong>
          {latest && <span>{snapshots.length} 次 SMART 快照</span>}
        </div>
        {loading && <Empty title="读取 SMART 历史" state="loading">正在加载设备累计指标。</Empty>}
        {error && (temperature.points.length >= 2 || changingRange) && <InlineError title="SMART 历史不可用">{error}</InlineError>}
        {!loading && !error && !latest && <Empty title="无设备历史">Scrutiny 没有返回可用 SMART 快照。</Empty>}
        {latest && <>
          <div className="nw-workload-grid">
            {workloadTiles(disk, first, latest, detail.logicalBlockSize).map(({ label, value, deltaText }) =>
              <div key={label} className="nw-workload-metric"><small>{label}</small><strong>{value}</strong><span>{deltaText}</span></div>)}
          </div>
          {first && <p>历史增量取自 {formatTime(first.date)} 至 {formatTime(latest.date)}</p>}
        </>}
      </section>
    </div>
  </>
}

export function StoragePage({ storage, loading, error, duration, onDuration, onRefresh, selection, onSelect, detail, detailLoading, detailError }) {
  const disks = storage?.disks || []
  const selectedKey = selection && diskKey(selection)
  const selected = disks.find((disk) => diskKey(disk) === selectedKey)
  const selectedDetail = selected && detail && diskKey(detail) === selectedKey ? detail : null
  const lastRow = React.useRef(null)
  const back = React.useRef(null)
  React.useLayoutEffect(() => {
    // 窄屏下列表和详情互换，返回时定位到原来那一行。
    if (selectedKey) back.current?.focus()
    else lastRow.current?.focus()
  }, [selectedKey])
  const totalCapacity = disks.reduce((sum, disk) => sum + (Number.isFinite(disk.capacity) ? disk.capacity : 0), 0)
  const activeTemps = disks.map((disk) => disk.temp).filter(Number.isFinite)
  const attention = disks.filter((disk) => diskState(disk, storage.generatedAt) !== 'ok').length
  return <div className={`nw-page nw-storage-page${selected ? ' has-selection' : ''}`}>
    <WorkspaceHead title="硬盘">
      {selected && <button type="button" className="nw-disk-back" ref={back} onClick={() => onSelect(null)}><IconArrowLeft size={17} />返回硬盘列表</button>}
      <div className="nw-storage-controls">
        <SegmentedControl value={duration} onChange={onDuration} aria-label="温度历史范围" data={DURATIONS} />
        <Button variant="subtle" leftSection={<IconRefresh size={16} />} onClick={onRefresh} disabled={loading}>刷新</Button>
      </div>
    </WorkspaceHead>
    {error && <InlineError className="nw-inline-error" title="Scrutiny 数据不可用">{error}</InlineError>}
    <div className="nw-storage-summary">
      <div><small>活跃硬盘</small><strong>{storage ? disks.length : '—'}</strong></div>
      <div><small>标称总容量</small><strong>{storage ? formatCapacity(totalCapacity) : '—'}</strong></div>
      <div><small>当前温度</small><strong>{activeTemps.length ? `${Math.min(...activeTemps)}–${Math.max(...activeTemps)}°C` : '—'}</strong></div>
      <div className={attention ? "tone-warn" : undefined}><small>需关注</small><strong>{storage ? attention : '—'}</strong></div>
    </div>
    <div className="nw-storage-grid">
      <Paper component="main" className="nw-disk-panel">
        <div className="nw-disk-table-head" aria-hidden="true">
          <span>设备 / 宿主</span><span>型号</span><span className="nw-disk-capacity">容量</span><span>温度</span><span className="nw-disk-life">寿命已用</span><span className="nw-disk-collected">采集时间</span>
        </div>
        {loading && !storage && <Empty title="读取硬盘" state="loading">正在获取物理硬盘和温度历史。</Empty>}
        {!loading && !error && !disks.length && <Empty title="没有可展示的磁盘">Scrutiny 未返回活跃设备。</Empty>}
        <ScrollArea className="nw-disk-scroll" type="auto"><div className="nw-disk-list">
          {disks.map((disk) => {
            const key = diskKey(disk)
            const state = diskState(disk, storage.generatedAt)
            const label = stateLabel(disk, storage.generatedAt)
            return <UnstyledButton type="button" key={key} className={`nw-disk-row status-${state} ${selectedKey === key ? 'is-selected' : ''}`}
              onClick={(event) => { lastRow.current = event.currentTarget; onSelect({ source: disk.source, id: disk.id }) }}
              aria-pressed={selectedKey === key} aria-label={`${disk.label || disk.deviceName}，${disk.hostId}，${label}`}>
              <span className="nw-disk-identity"><i title={label} /><strong>{disk.label || disk.deviceName}</strong>
                <small>{state !== 'ok' && <b>{label} · </b>}{[disk.hostId, disk.label && disk.deviceName].filter(Boolean).join(' · ')}</small>
              </span>
              <span className="nw-disk-model"><strong title={disk.modelName}>{disk.modelName || '型号未知'}</strong>
                <small>{disk.protocol || disk.deviceType || '协议未知'}<span> · {formatCapacity(disk.capacity)}</span></small>
              </span>
              <strong className="nw-disk-capacity">{formatCapacity(disk.capacity)}</strong>
              <strong className={Number.isFinite(disk.temp) && disk.temp >= 60 ? 'is-hot' : ''}>{Number.isFinite(disk.temp) ? `${disk.temp}°C` : '—'}</strong>
              <strong className="nw-disk-life">{Number.isFinite(disk.percentageUsed) ? `${disk.percentageUsed}%` : '—'}</strong>
              <span className="nw-disk-collected" title={formatTime(disk.collectedAt)}>{Number.isFinite(Date.parse(disk.collectedAt)) ? shortDate.format(new Date(disk.collectedAt)) : '无采集'}</span>
              <IconChevronRight size={15} aria-hidden="true" />
            </UnstyledButton>
          })}
        </div></ScrollArea>
      </Paper>
      <Paper component="aside" className="nw-disk-detail" aria-label="硬盘详情">
        <DiskDetail key={selectedKey} disk={selected} detail={selectedDetail} loading={detailLoading} error={detailError}
          duration={duration} changingRange={storage?.duration !== duration && loading} generatedAt={storage?.generatedAt} onClose={() => onSelect(null)} />
      </Paper>
    </div>
    <p className="nw-storage-note">Scrutiny · 仅统计活跃物理硬盘。标称容量不代表存储池可用空间。</p>
  </div>
}
