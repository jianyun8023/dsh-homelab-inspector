import { CHASSIS_HEADER } from './topology-model.js'
import { routeOrthogonal } from './topology-pathfinder.js'

const PORT_GAP = 20

export function routeTopology(model) {
  const routing = prepareTopologyRouting(model)
  let routes = placeTopologyLabels(routeOrthogonal(routing.nodes, routing.edges), routing.edges, routing.nodes)
  const priority = new Set()
  // Only labels that have no free position need reserved space during routing.
  // Reserve those first, then route around them. Each pass adds a new label,
  // bounding the work by the number of labelled edges.
  while (true) {
    const missing = routing.edges.filter((edge) => edge.data?.label && !routes[edge.id]?.labelBounds)
    if (!missing.length) return markCrossings(routes, routing.edges)
    if (missing.every((edge) => priority.has(edge.id))) throw new Error('No clear topology label placement')
    for (const edge of missing) priority.add(edge.id)
    routes = routeOrthogonal(routing.nodes, routing.edges, {
      priority,
      annotate: (partial, edge, exits) => priority.has(edge.id)
        ? placeTopologyLabels(partial, [edge], routing.nodes, exits.map((b) => ({ x: b.left, y: b.top, w: b.right - b.left, h: b.bottom - b.top })))[edge.id]
        : partial[edge.id],
    })
    routes = placeTopologyLabels(routes, routing.edges, routing.nodes)
  }
}

function markCrossings(routes, edges) {
  const earlier = []
  const result = { ...routes }
  for (const edge of edges) {
    const route = routes[edge.id]
    const segments = route.points.slice(1).map((b, i) => ({ a: route.points[i], b }))
    const gaps = []
    for (const { a, b } of segments) for (const { a: c, b: d } of earlier) {
      const horizontal = a.y === b.y
      if (horizontal === (c.y === d.y)) continue
      const x = horizontal ? c.x : a.x
      const y = horizontal ? a.y : c.y
      const inside = (v, start, end) => v > Math.min(start, end) + 8 && v < Math.max(start, end) - 8
      if (!(horizontal ? inside(x, a.x, b.x) && inside(y, c.y, d.y) : inside(y, a.y, b.y) && inside(x, c.x, d.x))) continue
      gaps.push(horizontal ? `M ${x - 5} ${y} L ${x + 5} ${y}` : `M ${x} ${y - 5} L ${x} ${y + 5}`)
    }
    // React Flow renders later edges above earlier ones. A small backdrop gap
    // makes their perpendicular crossings distinct from a joined connection.
    result[edge.id] = { ...route, crossingGaps: gaps.join(' ') }
    earlier.push(...segments)
  }
  return result
}

// Route against the rendered geometry, including absolute guest positions.
// A chassis exposes its header; guest connections may enter the container.
export function prepareTopologyRouting(model) {
  const byId = new Map(model.nodes.map((node) => [node.id, node]))
  const nodes = model.nodes.filter((node) => node.type !== 'siteGroup').map((node) => {
    const parent = byId.get(node.parentId)
    return {
      id: node.id,
      position: { x: node.position.x + (parent?.position.x || 0), y: node.position.y + (parent?.position.y || 0) },
      style: { width: node.style.width, height: node.type === 'chassis' ? CHASSIS_HEADER : node.style.height },
    }
  })
  const bounds = new Map(nodes.map((node) => [node.id, { ...node.position, w: node.style.width, h: byId.get(node.id).style.height }]))
  const groups = new Map()
  const edges = model.edges.map((edge) => {
    const a = bounds.get(edge.source)
    const b = bounds.get(edge.target)
    if (!a || !b) return edge
    const dx = b.x + b.w / 2 - a.x - a.w / 2
    const dy = b.y + b.h / 2 - a.y - a.h / 2
    const overlapX = Math.min(a.x + a.w, b.x + b.w) > Math.max(a.x, b.x)
    const overlapY = Math.min(a.y + a.h, b.y + b.h) > Math.max(a.y, b.y)
    const vertical = overlapX || (!overlapY && Math.abs(dy) > Math.abs(dx))
    const sides = vertical ? (dy >= 0 ? ['bottom', 'top'] : ['top', 'bottom']) : (dx >= 0 ? ['right', 'left'] : ['left', 'right'])
    const routed = { ...edge }
    for (const [index, end] of ['source', 'target'].entries()) {
      const side = sides[index]
      const nodeId = edge[end]
      const key = `${nodeId}:${side}`
      if (!groups.has(key)) groups.set(key, [])
      const other = index === 0 ? b : a
      const portId = `port:${edge.id}:${end}`
      groups.get(key).push({ portId, nodeId, side, order: vertical ? other.x + other.w / 2 : other.y + other.h / 2 })
      routed[end] = portId
    }
    return routed
  })
  // Incoming and outgoing edges share one allocation, so opposing directions
  // never reuse a stub (notably DNS → OpenWrt and OpenWrt → TP-LINK).
  for (const ports of groups.values()) {
    ports.sort((a, b) => a.order - b.order || a.portId.localeCompare(b.portId))
    const b = { ...bounds.get(ports[0].nodeId) }
    const horizontalSide = ['top', 'bottom'].includes(ports[0].side)
    if (!horizontalSide && byId.get(ports[0].nodeId).type === 'chassis') b.h = CHASSIS_HEADER
    const span = horizontalSide ? b.w : b.h
    const gap = Math.min(PORT_GAP, (span - 16) / Math.max(1, ports.length - 1))
    ports.forEach((port, i) => {
      const offset = (i - (ports.length - 1) / 2) * gap
      const x = horizontalSide ? b.x + b.w / 2 + offset : b.x + (port.side === 'right' ? b.w : 0)
      const y = horizontalSide ? b.y + (port.side === 'bottom' ? b.h : 0) : b.y + b.h / 2 + offset
      // Routing-only ports share the exact device border while keeping each
      // edge's anchor and exit direction independent of React Flow's handles.
      nodes.push({ id: port.portId, type: 'group', position: { x, y }, style: { width: 0, height: 0 }, sourcePosition: port.side, targetPosition: port.side })
    })
  }
  return { nodes, edges }
}

function intersectsSegment(rect, a, b) {
  return Math.max(a.x, b.x) >= rect.x && Math.min(a.x, b.x) <= rect.x + rect.w &&
    Math.max(a.y, b.y) >= rect.y && Math.min(a.y, b.y) <= rect.y + rect.h
}

// Labels live on their own route, with clearance from cards, other routes and
// previously placed labels. Prefer long horizontal runs so VM labels stay apart.
export function placeTopologyLabels(routes, edges, nodes, protectedAreas = []) {
  const obstacles = [...protectedAreas, ...nodes.filter((node) => node.type !== 'group').map((node) => ({ ...node.position, w: node.style.width, h: node.style.height }))]
  const segments = Object.entries(routes).flatMap(([id, route]) => [
    ...(route.points || []).slice(1).map((b, i) => ({ id, a: route.points[i], b })),
    ...(route.labelLeaderPoints ? [{ id, a: route.labelLeaderPoints[0], b: route.labelLeaderPoints[1] }] : []),
  ])
  const placed = Object.values(routes).flatMap((route) => route.labelBounds ? [route.labelBounds] : [])
  const result = { ...routes }
  for (const edge of edges) {
    if (!edge.data?.label || !routes[edge.id] || routes[edge.id].labelBounds) continue
    const w = [...edge.data.label].reduce((sum, ch) => sum + (ch.codePointAt(0) > 0x2e80 ? 17 : 9.5), 22)
    const h = 30
    const candidates = segments.filter((segment) => segment.id === edge.id).sort((a, b) =>
      (b.a.y === b.b.y ? 10000 : 0) + Math.hypot(b.b.x - b.a.x, b.b.y - b.a.y) -
      (a.a.y === a.b.y ? 10000 : 0) - Math.hypot(a.b.x - a.a.x, a.b.y - a.a.y))
    let found = false
    // Dense racks may only have short horizontal runs close to a card. Try a
    // nearby callout with a short leader after exhausting on-path positions.
    for (const offset of [0, 20, -20, 36, -36]) {
      for (const { a, b } of candidates) {
        const length = Math.hypot(b.x - a.x, b.y - a.y)
        const steps = Math.max(2, Math.ceil(length / 8))
        // 手机通常只显示一个站点，跨站标签优先贴近起点，仍需通过下面的避障检查。
        const nearSource = edge.data.labelNearSource && a === routes[edge.id].points[0]
        const preferred = nearSource ? Math.min(.5, ((a.y === b.y ? w : h) / 2 + 24) / length) : .5
        const fractions = Array.from({ length: steps - 1 }, (_, i) => (i + 1) / steps).sort((a, b) => Math.abs(a - preferred) - Math.abs(b - preferred))
        for (const t of fractions) {
          const anchor = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t }
          const horizontal = a.y === b.y
          const x = anchor.x + (horizontal ? 0 : offset)
          const y = anchor.y + (horizontal ? offset : 0)
          const rect = { x: x - w / 2, y: y - h / 2, w, h }
          const leaderEnd = { x: horizontal ? x : x - Math.sign(offset) * w / 2, y: horizontal ? y - Math.sign(offset) * h / 2 : y }
          if (offset && Math.abs(offset) <= (horizontal ? h : w) / 2) continue
          const leaderRect = { x: Math.min(anchor.x, leaderEnd.x) - 2, y: Math.min(anchor.y, leaderEnd.y) - 2, w: Math.abs(anchor.x - leaderEnd.x) + 4, h: Math.abs(anchor.y - leaderEnd.y) + 4 }
          const collision = [...obstacles, ...placed].some((other) => rect.x < other.x + other.w + 4 && rect.x + w > other.x - 4 && rect.y < other.y + other.h + 4 && rect.y + h > other.y - 4) ||
            segments.some((segment) => segment.id !== edge.id && (intersectsSegment(rect, segment.a, segment.b) || (offset && intersectsSegment(leaderRect, segment.a, segment.b)))) ||
            (offset && [...obstacles, ...placed].some((other) => intersectsSegment(other, anchor, leaderEnd)))
          if (collision) continue
          result[edge.id] = { ...routes[edge.id], labelX: x, labelY: y, labelBounds: rect, labelLeaderPoints: offset ? [anchor, leaderEnd] : null, labelLeader: offset ? `M ${anchor.x} ${anchor.y} L ${leaderEnd.x} ${leaderEnd.y}` : null }
          placed.push(rect)
          if (offset) segments.push({ id: edge.id, a: anchor, b: leaderEnd })
          found = true
          break
        }
        if (found) break
      }
      if (found) break
    }
  }
  return result
}
