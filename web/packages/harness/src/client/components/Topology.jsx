import * as React from 'react'
import { IconChevronRight, IconTag, IconFocus2, IconInfoCircle, IconMapPin, IconMinus, IconPlus, IconSearch, IconServer, IconX } from '@tabler/icons-react'
import { DeviceIcon } from './DeviceIcon.jsx'
import { DEVICE_STATUS, matchesDevice, freshnessLabel, nodeStatus, statusLabel } from '../devices.js'
import { ReactFlow, ReactFlowProvider, EdgeLabelRenderer, Handle, Position, useReactFlow, useViewport } from '@xyflow/react'
import { inventoryToFlowModel, topologyStatusKey, CARD_W, CARD_H, TILE_H, LINK_KINDS, localNeighbors, topologyConnections } from '../topology-model.js'
import { routeTopology } from '../topology-routing.js'
import { formatTime, moduleLabel } from '../utils.js'

const FIT_VIEW_OPTIONS = { padding: 0.08, minZoom: 0.25, maxZoom: 1.15 }
function activateOnKey(e) {
  if (e.key !== 'Enter' && e.key !== ' ') return
  e.preventDefault()
  e.stopPropagation()
  e.currentTarget.click()
}

function nodeAriaLabel(data) {
  const health = nodeStatus(data)
  const label = statusLabel(health)
  return `${data.name || '节点'}，${label}${data.stale ? `，${freshnessLabel(data)}` : ''}`
}

function StatusChip({ status, stale = '' }) {
  const label = statusLabel(status)
  return <span className="nw-rf-status"><span className={`nw-rf-chip ${status}`}><i className="nw-rf-dot" /><span>{label}</span></span>{stale && <span className="nw-rf-chip stale">{stale}</span>}</span>
}

function NodeHealth({ data }) {
  const stale = data.stale && (!data.updatedAt ? '缺失' : data.modules.length > 1 ? '待核对' : '过期')
  return <StatusChip status={nodeStatus(data)} stale={stale} />
}

function NodeHandles() {
  return <>
    <Handle type="source" position={Position.Top} id="st" />
    <Handle type="source" position={Position.Right} id="sr" />
    <Handle type="source" position={Position.Bottom} id="sb" />
    <Handle type="source" position={Position.Left} id="sl" />
    <Handle type="target" position={Position.Top} id="tt" />
    <Handle type="target" position={Position.Right} id="tr" />
    <Handle type="target" position={Position.Bottom} id="tb" />
    <Handle type="target" position={Position.Left} id="tl" />
  </>
}

function DeviceNode({ data }) {
  const st = nodeStatus(data)
  return <div className={`nw-node tnode-rf device status-${st}${data.stale ? ' is-stale' : ''}`} role="button" tabIndex={0} aria-pressed={false} aria-roledescription="拓扑节点" aria-label={nodeAriaLabel(data)} onKeyDown={activateOnKey} style={{ width: CARD_W, height: CARD_H }}>
    <div className="tnode-card" title={data.name}>
      <DeviceIcon components={data.components} size={25} />
      <strong className="tnode-name">{data.name}</strong>
      <span className="tnode-addr">{data.address || '未配置地址'}</span>
      <NodeHealth data={data} />
    </div>
    <NodeHandles />
  </div>
}

function ChassisNode({ data }) {
  const st = nodeStatus(data)
  return <div className={`nw-node tchassis-rf status-${st}${data.stale ? ' is-stale' : ''}`} role="button" tabIndex={0} aria-pressed={false} aria-roledescription="拓扑节点" aria-label={nodeAriaLabel(data)} onKeyDown={activateOnKey} style={{ width: data.chassisW, height: data.chassisH }}>
    <div className={`tchassis-host status-${st}`}>
      <DeviceIcon components={data.components} size={24} />
      <div className="tnode-copy"><strong className="tnode-name">{data.name}</strong><span className="tnode-addr">{data.address || ''}</span></div>
      {data.guestCount > 1 && <span className="tchassis-count">{data.guestCount} 台虚拟设备</span>}
      <NodeHealth data={data} />
    </div>
    <div className="tchassis-divider" />
    <NodeHandles />
  </div>
}

function GuestNode({ data }) {
  const st = nodeStatus(data)
  return <div className={`nw-node tnode-rf guest status-${st}${data.stale ? ' is-stale' : ''}`} role="button" tabIndex={0} aria-pressed={false} aria-roledescription="拓扑节点" aria-label={nodeAriaLabel(data)} onKeyDown={activateOnKey} style={{ width: data.tileW, height: TILE_H }}>
    <div className="tnode-card" title={data.name}>
      <div className="guest-top"><DeviceIcon components={data.components} size={22} /><NodeHealth data={data} /></div>
      <strong className="tnode-name">{data.name}</strong>
      <span className="tnode-addr">{data.address || '未配置地址'}</span>
    </div>
    <NodeHandles />
  </div>
}

function SiteGroupNode({ data }) {
  return <div className="tsite-rf"><div className="tsite-chip">
    <IconMapPin size={26} /><strong>{data.label}</strong><span>{data.memberCount} 台</span>
    <span className={`nw-rf-chip ${data.worst}`}><i className="nw-rf-dot" />{data.worst === 'stale' ? '数据待核对' : DEVICE_STATUS[data.worst]}</span>
  </div></div>
}

function TopologyEdge({ id, data }) {
  const route = data?.route
  const path = route?.path || ''
  const labelX = route?.labelX || 0
  const labelY = route?.labelY || 0
  const isRouted = Boolean(route?.path)
  const cls = `tedge edge-${data.kind}`
  if (!isRouted) return <g className={`${cls} is-route-pending`} data-route-state="pending" />
  return <>
    <g className={cls}>
      {route.crossingGaps && <path className="crossing-gap" d={route.crossingGaps} />}
      <path className="hit" d={path} />
      <path className="line" d={path} />
      <path className="flow" d={path} />
      {route.labelLeader && <path className="label-leader" d={route.labelLeader} />}
      {[route.points[0], route.points.at(-1)].map(({ x, y }, i) =>
        <circle key={i} className="tedge-port" cx={x} cy={y} r="5" />)}
    </g>
    {data.label && <EdgeLabelRenderer>
      <div className={`tlabel edge-${data.kind}`} data-edge-id={id} style={{ transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)` }}>
        <span>{data.label}</span>
      </div>
    </EdgeLabelRenderer>}
  </>
}

const NODE_TYPES = { device: React.memo(DeviceNode), chassis: React.memo(ChassisNode), guest: React.memo(GuestNode), siteGroup: React.memo(SiteGroupNode) }
const EDGE_TYPES = { topology: React.memo(TopologyEdge) }

function computeAdjacency(focusedId, model) {
  if (!focusedId || !model) return null
  const adjacentNodes = new Set()
  const adjacentEdges = new Set()
  const related = new Set([focusedId])
  if (model.hostGuests.has(focusedId)) for (const g of model.hostGuests.get(focusedId)) related.add(g)
  if (model.guestOf.has(focusedId)) related.add(model.guestOf.get(focusedId))
  for (const edge of model.edges) {
    if (related.has(edge.source) || related.has(edge.target)) {
      adjacentEdges.add(edge.id)
      if (related.has(edge.source)) adjacentNodes.add(edge.target)
      if (related.has(edge.target)) adjacentNodes.add(edge.source)
    }
  }
  for (const r of related) if (r !== focusedId) adjacentNodes.add(r)
  return { focusedId, adjacentNodes, adjacentEdges }
}

function ZoomBar({ onReset }) {
  const rf = useReactFlow()
  const { zoom } = useViewport()
  return <div className="nw-topo-tools" data-compact={zoom < .74}>
    <button type="button" onClick={() => rf.zoomOut()} aria-label="缩小拓扑"><IconMinus size={17} /></button>
    <span>{Math.round(zoom * 100)}%</span>
    <button type="button" onClick={() => rf.zoomIn()} aria-label="放大拓扑"><IconPlus size={17} /></button>
    <button type="button" onClick={onReset} aria-label="复位视图" title="复位视图"><IconFocus2 size={18} /></button>
  </div>
}

function DeviceSearch({ devices, onJump }) {
  const [query, setQuery] = React.useState('')
  const results = query.trim() ? [...devices.values()].filter((data) => matchesDevice(data, query, data.siteName)) : []
  const go = (id) => {
    setQuery('')
    onJump(id)
  }
  return <div className="nw-search nw-topo-search" onBlur={(event) => {
    if (!event.currentTarget.contains(event.relatedTarget)) setQuery('')
  }} onKeyDown={(event) => {
    if (event.key === 'Escape' && query) {
      event.stopPropagation()
      setQuery('')
    }
  }}>
    <IconSearch size={16} />
    <input type="search" placeholder="定位设备或地址" aria-label="定位设备或地址" value={query}
      onChange={(event) => setQuery(event.target.value)}
      onKeyDown={(event) => {
        if (event.key === 'Enter' && !event.nativeEvent.isComposing && results.length) go(results[0].id)
      }} />
    {query.trim() && <div className="nw-search-options">
      {!results.length && <span role="status">没有匹配的设备</span>}
      {results.map((data) => <button type="button" key={data.id} onMouseDown={(event) => event.preventDefault()} onClick={() => go(data.id)}>
        <strong>{data.name}</strong><small>{data.siteName} · {data.address || data.id}</small>
      </button>)}
    </div>}
  </div>
}

function ConnectionPanel({ device, devices, inventory, onJump, onClose, onSelect, onEdit }) {
  const links = topologyConnections(device.id, inventory, devices)
  return <section className="nw-connections" aria-label="设备连接">
    <header>
      <DeviceIcon components={device.components} />
      <div>
        <strong>{device.name}</strong> <StatusChip status={device.status} stale={freshnessLabel(device)} />
        <small>{[device.siteName, device.address, device.components.map(moduleLabel).join(' / '), device.updatedAt && formatTime(device.updatedAt)].filter(Boolean).join(' · ')}</small>
      </div>
      {onSelect && <button type="button" className="nw-primary" onClick={() => onSelect(device.id)}>设备详情<IconChevronRight size={15} /></button>}
      <button type="button" aria-label="取消选中设备" onClick={onClose}><IconX size={18} /></button>
    </header>
    {onEdit && <button type="button" className="nw-topology-edit" onClick={() => onEdit(device.id)}>编辑此设备</button>}
    <div className="nw-peer-list">
      {links.length === 0 && <span>没有登记直接连接</span>}
      {links.map(({ peer, outgoing, kind, label }, i) => <button type="button" key={i} onClick={() => onJump(peer.id)}>
        <span><b aria-label={outgoing ? '连向' : '来自'}>{outgoing ? '→' : '←'}</b> {kind}{label && ` · ${label}`}</span>
        <strong>{peer.name}</strong><IconChevronRight size={15} />
      </button>)}
    </div>
  </section>
}

function ResourceGraphSummary({ graph }) {
  const services = graph?.services || []
  const relations = graph?.relations || []
  if (!services.length && !relations.length) return null
  return <section className="nw-resource-graph" aria-label="服务关系图摘要">
    <header><strong>服务关系</strong><span>{services.length} 服务 · {relations.length} 关系</span></header>
    {services.length > 0 && <div className="nw-resource-graph-services">{services.map((service) => <div className="nw-resource-graph-item" key={service.id}><strong>{service.name}</strong><span>{(service.components || []).map(moduleLabel).join(' · ') || '未声明组件'} · {service.runsOn}</span><StatusChip status={service.status} stale={service.condition === 'stale' && '过期'} />{service.observation && <small>run #{service.observation.runId} · {service.observation.observedAt}</small>}</div>)}</div>}
    {relations.length > 0 && <div className="nw-resource-graph-relations">{relations.map((relation) => <div className="nw-resource-graph-item" key={`${relation.from}-${relation.to}-${relation.kind}`}><strong>{relation.from} → {relation.to}</strong><span>{relation.kind}{relation.protocol ? ` · ${relation.protocol}` : ''}</span><StatusChip status={relation.status} stale={relation.condition === 'stale' && '过期'} />{relation.observation && <small>run #{relation.observation.runId} · {relation.observation.observedAt}</small>}</div>)}</div>}
  </section>
}

function TopologyContent({ inventory, overview, graph, initialSelection, onSelect, onEdit, className = '' }) {
  const [focusedId, setFocusedId] = React.useState(null)
  const [pinned, setPinned] = React.useState(initialSelection)
  const [site, setSite] = React.useState()
  const [panel, setPanel] = React.useState(null)
  const [showLabels, setShowLabels] = React.useState(true)
  const [layout, setLayout] = React.useState('wide')
  const rootRef = React.useRef(null)
  const canvasRef = React.useRef(null)
  const rf = useReactFlow()
  // 布线只依赖清单与布局。纵排放不下长标签或并行链路时，保留多列布局。
  const preferPortrait = layout === 'portrait'
  const { routes, portrait, routingError } = React.useMemo(() => {
    for (const portrait of preferPortrait ? [true, false] : [false]) {
      try {
        return { routes: routeTopology(inventoryToFlowModel(inventory, null, null, portrait)), portrait }
      } catch {
        if (!portrait) return { routes: {}, portrait: false, routingError: true }
      }
    }
  }, [inventory, preferPortrait])
  // 概览每次轮询都是新对象；只在模型读取的节点状态变化时重建，避免 React Flow 重新测量。
  const statusKey = topologyStatusKey(overview, graph)
  const model = React.useMemo(() => inventoryToFlowModel(inventory, overview, graph, portrait), [inventory, statusKey, portrait])
  const devices = React.useMemo(() => new Map(model.nodes.filter((n) => n.type !== 'siteGroup').map((n) => [n.id, n.data])), [model])
  const groups = model.nodes.filter((node) => node.type === 'siteGroup')
  const selected = devices.has(pinned) ? pinned : null
  const siteId = site === '' || groups.some((node) => node.id === site) ? site : layout !== 'wide' ? groups[0]?.id : ''
  const showServices = Boolean(graph?.services?.length || graph?.relations?.length)
  const renderEdges = React.useMemo(() => model.edges.map((edge) => ({
    ...edge,
    data: { ...edge.data, route: routes[edge.id] },
  })), [model.edges, routes])

  const fit = React.useCallback(() => {
    const id = selected || siteId
    const minZoom = selected ? .65 : siteId ? .46 : FIT_VIEW_OPTIONS.minZoom
    let nodes = id ? [{ id }] : undefined
    if (selected && rf.viewportInitialized) {
      // 优先让同站直连设备一起入镜。放不下时保证选中设备仍能读清。
      const ids = localNeighbors(selected, inventory)
      const bounds = rf.getNodesBounds(ids)
      const canvas = canvasRef.current
      const scale = minZoom * (1 + FIT_VIEW_OPTIONS.padding)
      if (bounds.width * scale <= canvas.clientWidth && bounds.height * scale <= canvas.clientHeight) {
        nodes = ids.map((id) => ({ id }))
      }
    }
    void rf.fitView({
      ...FIT_VIEW_OPTIONS,
      nodes,
      minZoom,
      maxZoom: selected ? 1.05 : FIT_VIEW_OPTIONS.maxZoom
    })
  }, [rf, siteId, selected, inventory])
  React.useLayoutEffect(() => {
    // 首次定位和 DSH 侧栏伸缩都以画布为准，避免窄屏先缩到全网再跳回站点。
    const canvas = canvasRef.current
    const update = () => {
      const mode = canvas.clientWidth < 560 ? 'portrait' : canvas.clientWidth < 900 ? 'narrow' : 'wide'
      if (mode !== layout) setLayout(mode)
      else if (rf.viewportInitialized) fit()
    }
    update()
    const resize = new ResizeObserver(update)
    resize.observe(canvas)
    return () => resize.disconnect()
  }, [fit, layout, rf.viewportInitialized])
  const select = React.useCallback((id) => {
    setPanel(null)
    setFocusedId(null)
    setPinned(id)
  }, [])
  const goToSite = (id) => {
    select(null)
    setSite(id)
    if (!selected && id === siteId) fit()
  }
  const resetView = React.useCallback(() => {
    select(null)
    if (!selected) fit()
  }, [select, selected, fit])
  const handleDoubleClick = React.useCallback((event) => {
    if (!event.target.closest('.react-flow__pane') || event.target.closest('.react-flow__node')) return
    resetView()
  }, [resetView])

  // 焦点/选中只作为附加 class 直接打在 React Flow 渲染出的稳定 DOM 包裹上。
  // 绝不重建传给 <ReactFlow> 的 nodes/edges 数组：数组身份变化会让 React Flow
  // 重新测量节点、瞬时卸载边层并移动光标下元素，从而触发 mouseenter/mouseleave
  // 抖动循环（这正是旧版悬停闪烁的根因）。
  const focusInfo = React.useMemo(() => computeAdjacency(selected || focusedId, model), [selected, focusedId, model])
  React.useEffect(() => {
    const root = rootRef.current
    if (!root) return
    const escape = (id) => (window.CSS?.escape ? window.CSS.escape(id) : id.replace(/"/g, '\\"'))
    for (const node of model.nodes) {
      const el = root.querySelector(`.react-flow__node[data-id="${escape(node.id)}"]`)
      if (!el) continue
      const dimSite = Boolean(focusInfo) && node.type === 'siteGroup'
      const dimmed = Boolean(focusInfo) && node.type !== 'siteGroup' && node.id !== focusInfo.focusedId && !focusInfo.adjacentNodes.has(node.id)
      const focused = focusInfo?.focusedId === node.id
      const neighbor = Boolean(focusInfo) && focusInfo.adjacentNodes.has(node.id)
      el.classList.toggle('nw-site-dimmed', dimSite)
      el.classList.toggle('nw-dimmed', dimmed)
      el.classList.toggle('nw-focused', focused)
      el.classList.toggle('nw-neighbor', neighbor)
      el.classList.toggle('nw-selected', selected === node.id)
      const control = el.querySelector('.nw-node')
      control?.setAttribute('aria-pressed', String(selected === node.id))
    }
    for (const edge of model.edges) {
      const el = root.querySelector(`.react-flow__edge[data-id="${escape(edge.id)}"]`)
      if (!el) continue
      const adjacent = Boolean(focusInfo) && focusInfo.adjacentEdges.has(edge.id)
      el.classList.toggle('is-adjacent', adjacent)
      el.classList.toggle('nw-edge-dimmed', Boolean(focusInfo) && !focusInfo.adjacentEdges.has(edge.id))
      const active = Boolean(selected) && (edge.source === selected || edge.target === selected)
      el.classList.toggle('is-active', active)
      const label = root.querySelector(`.react-flow__edgelabel-renderer [data-edge-id="${escape(edge.id)}"]`)
      label?.classList.toggle('is-adjacent', adjacent)
    }
  }, [model, focusInfo, selected, rf.viewportInitialized])

  const handleNodeClick = React.useCallback((_event, node) => { if (node.type !== 'siteGroup') select(node.id) }, [select])
  const handlePaneClick = React.useCallback(() => select(null), [select])
  const handleMouseEnter = React.useCallback((_event, node) => { if (node.type !== 'siteGroup') setFocusedId(node.id) }, [])
  const handleMouseLeave = React.useCallback(() => setFocusedId(null), [])

  return <div ref={rootRef} className={`nw-topology ${focusInfo ? 'is-focusing' : ''} ${className}`} data-labels={showLabels} data-node-count={devices.size} data-edge-count={model.edges.length}
    onKeyDown={(event) => { if (event.key === 'Escape') select(null) }}>
    <div className="nw-topo-bar">
      <div className="nw-topo-sites" role="group" aria-label="定位站点">
        <button type="button" aria-pressed={!siteId && !selected} onClick={() => goToSite('')}>全网<span>{devices.size}</span></button>
        {groups.map(({ id, data }) => <button type="button" key={id} aria-pressed={id === siteId && !selected} onClick={() => goToSite(id)}>
          {data.label}<span>{data.memberCount}</span>
        </button>)}
      </div>
      <DeviceSearch devices={devices} onJump={select} />
      {showServices && <button type="button" aria-expanded={panel === 'services'} onClick={() => setPanel(panel === 'services' ? null : 'services')}><IconServer size={16} />服务关系</button>}
    </div>
    {routingError && <div className="nw-topology-error" role="alert">连线布局失败，请调整节点布局。设备信息仍可查看。</div>}
    <div className="nw-flow-canvas" ref={canvasRef}>
      <ReactFlow
        nodes={model.nodes}
        edges={renderEdges}
        nodeTypes={NODE_TYPES}
        edgeTypes={EDGE_TYPES}
        onNodeClick={handleNodeClick}
        onPaneClick={handlePaneClick}
        onNodeMouseEnter={handleMouseEnter}
        onNodeMouseLeave={handleMouseLeave}
        nodesDraggable={false}
        nodesConnectable={false}
        nodesFocusable={false}
        elementsSelectable={false}
        panOnDrag
        zoomOnScroll
        zoomOnPinch
        zoomOnDoubleClick={false}
        minZoom={0.25}
        maxZoom={2.5}
        onDoubleClick={handleDoubleClick}
        proOptions={{ hideAttribution: true }}
      />
      {panel && <aside className="nw-topo-popover" aria-label={panel === 'legend' ? '拓扑图例' : '服务关系'}>
        <button type="button" aria-label="关闭面板" onClick={() => setPanel(null)}><IconX size={17} /></button>
        {panel === 'services' ? <ResourceGraphSummary graph={graph} /> : <>
          <strong>连接类型</strong>
          <div className="nw-legend-list">{[...new Set(inventory.edges?.map((edge) => edge.kind))].map((kind) =>
            <span key={kind}><i className={`ln edge-${kind}`} />{LINK_KINDS[kind] || kind}</span>)}</div>
          <p>连线表示已登记的关系，速率为配置容量。线条交叉处的留白表示两条线并不相连。</p>
          <p>点选设备可查看直接连接。拖拽平移，滚轮或双指缩放，双击空白处复位。</p>
        </>}
      </aside>}
    </div>
    {selected && <ConnectionPanel key={selected} device={devices.get(selected)} devices={devices} inventory={inventory} onClose={handlePaneClick} onJump={select} onSelect={onSelect} onEdit={onEdit} />}
    <div className="nw-topology-legend">
      <button type="button" aria-expanded={panel === 'legend'} onClick={() => setPanel(panel === 'legend' ? null : 'legend')}><IconInfoCircle size={16} />图例</button>
      <span><i className="ln" />登记链路</span>
      {model.edges.some((edge) => edge.data.kind === 'wireguard') && <span><i className="ln edge-wireguard" />WireGuard</span>}
      {model.hostGuests.size > 0 && <span><i className="ln edge-virtual" />虚拟设备</span>}
      {model.edges.some((edge) => edge.data.label) && <button type="button" className="nw-toggle-labels" aria-pressed={showLabels}
        onClick={() => setShowLabels(!showLabels)} aria-label="链路标签" title={showLabels ? '隐藏链路标签' : '显示链路标签'}>
        <IconTag size={16} /><span>链路标签</span>
      </button>}
      <ZoomBar onReset={resetView} />
    </div>
  </div>
}

export function Topology(props) {
  if (!props.inventory) {
    return <div className={`nw-empty nw-topology-empty nw-state-loading ${props.className || ''}`} data-state="loading" role="status" aria-live="polite" aria-busy="true" aria-label="读取拓扑投影"><strong>拓扑不可用</strong><span>inventory 尚未加载，无法推断节点和连线。</span></div>
  }
  if (!props.inventory.nodes?.length) return <div className="nw-empty" role="status">清单中还没有设备</div>
  return <ReactFlowProvider><TopologyContent {...props} /></ReactFlowProvider>
}
