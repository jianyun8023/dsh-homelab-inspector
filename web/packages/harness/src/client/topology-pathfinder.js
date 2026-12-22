const CLEARANCE = 6
const STUB = 8
const LANE = 20
const EDGE_GAP = 6
const EPS = 0.01

class MinHeap {
  items = []
  push(item) {
    const items = this.items
    let i = items.length
    items.push(item)
    while (i > 0) {
      const parent = (i - 1) >> 1
      if (items[parent].score <= item.score) break
      items[i] = items[parent]
      i = parent
    }
    items[i] = item
  }
  pop() {
    const items = this.items
    const first = items[0]
    const last = items.pop()
    if (items.length) {
      let i = 0
      while (i * 2 + 1 < items.length) {
        let child = i * 2 + 1
        if (child + 1 < items.length && items[child + 1].score < items[child].score) child++
        if (items[child].score >= last.score) break
        items[i] = items[child]
        i = child
      }
      items[i] = last
    }
    return first
  }
}

const overlaps = (a, b, c, d) => Math.min(b, d) - Math.max(a, c) > EPS
const key = (value) => Math.round(value * 1000) / 1000

function stubFor(node, end) {
  const side = node[`${end}Position`]
  const { x, y } = node.position
  return { x: key(x + (side === 'left' ? -STUB : side === 'right' ? STUB : 0)), y: key(y + (side === 'top' ? -STUB : side === 'bottom' ? STUB : 0)) }
}

function axis(values, margin) {
  const min = Math.min(...values) - margin
  const max = Math.max(...values) + margin
  const result = new Set(values.map(key))
  for (let v = min; v <= max; v += LANE) result.add(key(v))
  return [...result].sort((a, b) => a - b)
}

function simplify(points) {
  const result = []
  for (const point of points) {
    const last = result.at(-1)
    if (last && Math.abs(last.x - point.x) < EPS && Math.abs(last.y - point.y) < EPS) continue
    const previous = result.at(-2)
    if (previous && ((previous.x === last.x && last.x === point.x) || (previous.y === last.y && last.y === point.y))) result.pop()
    result.push(point)
  }
  return result
}

export function roundedPath(points) {
  let path = `M ${points[0].x} ${points[0].y}`
  for (let i = 1; i < points.length - 1; i++) {
    const a = points[i - 1], b = points[i], c = points[i + 1]
    const before = Math.hypot(b.x - a.x, b.y - a.y)
    const after = Math.hypot(c.x - b.x, c.y - b.y)
    const radius = Math.min(8, before / 2, after / 2)
    path += ` L ${b.x + (a.x - b.x) * radius / before} ${b.y + (a.y - b.y) * radius / before}`
    path += ` Q ${b.x} ${b.y} ${b.x + (c.x - b.x) * radius / after} ${b.y + (c.y - b.y) * radius / after}`
  }
  const last = points.at(-1)
  return `${path} L ${last.x} ${last.y}`
}

// Coordinate-compressed orthogonal A*. Cards are obstacles; already assigned
// parallel segments are hard exclusions. Perpendicular crossings have a cost,
// but remain possible for non-planar topologies such as a bidirectional mesh.
export function routeOrthogonal(nodes, edges, { annotate, priority = new Set() } = {}) {
  if (!edges.length) return {}
  const nodeById = new Map(nodes.map((node) => [node.id, node]))
  const obstacles = nodes.filter((node) => node.type !== 'group').map((node) => ({
    left: node.position.x - CLEARANCE, right: node.position.x + node.style.width + CLEARANCE,
    top: node.position.y - CLEARANCE, bottom: node.position.y + node.style.height + CLEARANCE,
  }))
  const connections = edges.map((edge) => {
    const source = nodeById.get(edge.source), target = nodeById.get(edge.target)
    if (!source || !target) throw new Error(`Missing topology endpoint: ${edge.id}`)
    return { edge, source, target, start: stubFor(source, 'source'), finish: stubFor(target, 'target') }
  })
  const exits = connections.flatMap((c) => [c.start, c.finish].map((p) => ({
    left: p.x - EDGE_GAP, right: p.x + EDGE_GAP, top: p.y - EDGE_GAP, bottom: p.y + EDGE_GAP, id: c.edge.id,
  })))
  const margin = Math.max(80, edges.length * LANE)
  const xs = axis([...obstacles.flatMap((b) => [b.left, b.right]), ...exits.flatMap((b) => [b.left, b.right]), ...connections.flatMap((c) => [c.start.x, c.finish.x])], margin)
  const ys = axis([...obstacles.flatMap((b) => [b.top, b.bottom]), ...exits.flatMap((b) => [b.top, b.bottom]), ...connections.flatMap((c) => [c.start.y, c.finish.y])], margin)
  const xIndex = new Map(xs.map((x, i) => [x, i]))
  const yIndex = new Map(ys.map((y, i) => [y, i]))
  const width = xs.length
  const size = width * ys.length
  const horizontalBlocks = ys.map((y) => obstacles.filter((b) => y > b.top + EPS && y < b.bottom - EPS).map((b) => [b.left, b.right]))
  const verticalBlocks = xs.map((x) => obstacles.filter((b) => x > b.left + EPS && x < b.right - EPS).map((b) => [b.top, b.bottom]))
  const horizontalExits = ys.map((y) => exits.filter((b) => y > b.top + EPS && y < b.bottom - EPS).map((b) => ({ lo: b.left, hi: b.right, id: b.id })))
  const verticalExits = xs.map((x) => exits.filter((b) => x > b.left + EPS && x < b.right - EPS).map((b) => ({ lo: b.top, hi: b.bottom, id: b.id })))
  const horizontal = ys.map(() => [])
  const vertical = xs.map(() => [])
  function reserve(a, b, id) {
    const isHorizontal = a.y === b.y
    const coordinates = isHorizontal ? ys : xs
    const lanes = isHorizontal ? horizontal : vertical
    const coordinate = isHorizontal ? a.y : a.x
    const lo = isHorizontal ? Math.min(a.x, b.x) : Math.min(a.y, b.y)
    const hi = isHorizontal ? Math.max(a.x, b.x) : Math.max(a.y, b.y)
    coordinates.forEach((value, i) => {
      if (Math.abs(value - coordinate) < EDGE_GAP - EPS) lanes[i].push({ lo, hi, id })
    })
  }
  // Reserve every device exit before searching, including not-yet-routed edges.
  for (const c of connections) {
    reserve(c.source.position, c.start, c.edge.id)
    reserve(c.finish, c.target.position, c.edge.id)
  }

  const results = {}
  connections.sort((a, b) => Number(priority.has(b.edge.id)) - Number(priority.has(a.edge.id)) || Math.abs(a.start.x - a.finish.x) + Math.abs(a.start.y - a.finish.y) - Math.abs(b.start.x - b.finish.x) - Math.abs(b.start.y - b.finish.y) || a.edge.id.localeCompare(b.edge.id))
  for (const c of connections) {
    const start = yIndex.get(c.start.y) * width + xIndex.get(c.start.x)
    const finish = yIndex.get(c.finish.y) * width + xIndex.get(c.finish.x)
    const distance = new Float64Array(size * 2).fill(Infinity)
    const previous = new Int32Array(size * 2).fill(-1)
    const heap = new MinHeap()
    const heuristic = (index) => Math.abs(xs[index % width] - c.finish.x) + Math.abs(ys[Math.floor(index / width)] - c.finish.y)
    const startAxis = c.source.sourcePosition === 'left' || c.source.sourcePosition === 'right' ? 0 : 1
    distance[start * 2 + startAxis] = 0
    heap.push({ state: start * 2 + startAxis, distance: 0, score: heuristic(start) })
    let finalState = -1
    while (heap.items.length) {
      const current = heap.pop()
      if (current.distance !== distance[current.state]) continue
      const index = Math.floor(current.state / 2), lastAxis = current.state % 2
      if (index === finish) { finalState = current.state; break }
      const xi = index % width, yi = Math.floor(index / width)
      const candidates = []
      if (xi > 0) candidates.push([index - 1, 0])
      if (xi + 1 < width) candidates.push([index + 1, 0])
      if (yi > 0) candidates.push([index - width, 1])
      if (yi + 1 < ys.length) candidates.push([index + width, 1])
      for (const [next, direction] of candidates) {
        const nx = next % width, ny = Math.floor(next / width)
        const lo = direction === 0 ? Math.min(xs[xi], xs[nx]) : Math.min(ys[yi], ys[ny])
        const hi = direction === 0 ? Math.max(xs[xi], xs[nx]) : Math.max(ys[yi], ys[ny])
        const blocked = direction === 0 ? horizontalBlocks[yi] : verticalBlocks[xi]
        if (blocked.some(([a, b]) => overlaps(lo, hi, a, b))) continue
        const protectedExits = direction === 0 ? horizontalExits[yi] : verticalExits[xi]
        if (protectedExits.some((s) => s.id !== c.edge.id && overlaps(lo, hi, s.lo, s.hi))) continue
        const occupied = direction === 0 ? horizontal[yi] : vertical[xi]
        if (occupied.some((s) => s.id !== c.edge.id && overlaps(lo, hi, s.lo, s.hi))) continue
        // Each grid hop crosses at most the perpendicular lanes at its ends.
        const crossings = direction === 0
          ? [...vertical[xi], ...vertical[nx]].filter((s) => s.id !== c.edge.id && ys[yi] > s.lo && ys[yi] < s.hi).length
          : [...horizontal[yi], ...horizontal[ny]].filter((s) => s.id !== c.edge.id && xs[xi] > s.lo && xs[xi] < s.hi).length
        const cost = current.distance + hi - lo + (direction === lastAxis ? 0 : 24) + crossings * 40
        const state = next * 2 + direction
        if (cost >= distance[state]) continue
        distance[state] = cost
        previous[state] = current.state
        heap.push({ state, distance: cost, score: cost + heuristic(next) })
      }
    }
    if (finalState < 0) throw new Error(`No clear topology route: ${c.edge.id}`)
    const points = []
    for (let state = finalState; state >= 0; state = previous[state]) {
      const index = Math.floor(state / 2)
      points.push({ x: xs[index % width], y: ys[Math.floor(index / width)] })
    }
    points.reverse()
    const simplified = simplify([{ ...c.source.position }, ...points, { ...c.target.position }])
    for (let i = 1; i < simplified.length; i++) reserve(simplified[i - 1], simplified[i], c.edge.id)
    results[c.edge.id] = { points: simplified, path: roundedPath(simplified), labelX: simplified[0].x, labelY: simplified[0].y }
    if (annotate) {
      results[c.edge.id] = annotate(results, c.edge, exits)
      const label = results[c.edge.id].labelBounds
      if (label) {
        // Once placed, a label becomes an obstacle for all subsequent routes.
        // This reserves actual annotation space instead of painting over a bus.
        ys.forEach((y, i) => { if (y > label.y - 2 && y < label.y + label.h + 2) horizontalBlocks[i].push([label.x - 2, label.x + label.w + 2]) })
        xs.forEach((x, i) => { if (x > label.x - 2 && x < label.x + label.w + 2) verticalBlocks[i].push([label.y - 2, label.y + label.h + 2]) })
      }
      const leader = results[c.edge.id].labelLeaderPoints
      if (leader) reserve(leader[0], leader[1], c.edge.id)
    }
  }
  return results
}
