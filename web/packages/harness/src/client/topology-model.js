import { nodeStatus } from './devices.js'

export const CARD_W = 224
export const CARD_H = 96
export const TILE_H = 128
export const TILE_GAP = 16
export const CHASSIS_PAD = 20
export const CHASSIS_HEADER = 56
export const NODE_GAP = 56
export const ROUTING_COLUMN_GAP = 144
export const X_SCALE = 2.1
export const Y_SCALE = 1.35
const MAX_COLS = 3
const STATUS_RANK = { ok: 0, unknown: 1, unmonitored: 1, stale: 2, warn: 3, fail: 4 }

function statusWithFreshness(n) {
  const status = nodeStatus(n)
  return n?.stale && status !== 'warn' && status !== 'fail' ? 'stale' : status
}

function aggregateStatus(nodes) {
  return nodes.reduce((worst, node) => {
    const status = statusWithFreshness(node)
    return STATUS_RANK[status] > STATUS_RANK[worst] ? status : worst
  }, 'ok')
}

function edgeHandles(from, to) {
  if (!from || !to) return { sourceHandle: 'sb', targetHandle: 'tt' }
  const dx = Number(to.x) - Number(from.x)
  const dy = Number(to.y) - Number(from.y)
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return { sourceHandle: 'sb', targetHandle: 'tt' }
  if (Math.abs(dx) >= Math.abs(dy) && dx !== 0) {
    return dx > 0 ? { sourceHandle: 'sr', targetHandle: 'tl' } : { sourceHandle: 'sl', targetHandle: 'tr' }
  }
  return dy >= 0 ? { sourceHandle: 'sb', targetHandle: 'tt' } : { sourceHandle: 'st', targetHandle: 'tb' }
}

// 通用纵向碰撞消解：inventory 的 x/y 只是逻辑坐标，缩放后按节点真实包围盒
// （设备卡 224×96，宿主机箱按来宾数计算高度）逐对下推，保证 x 轴投影重叠的
// 节点之间至少保留 minGap 间距。按 y 升序处理，遇阻只向下推，保持大致上下顺序。
export function resolveCollisions(items, minGap = NODE_GAP) {
  const sorted = [...items].sort((a, b) => a.y - b.y)
  const placed = []
  for (const it of sorted) {
    let y = it.y
    for (let guard = 0; guard <= sorted.length; guard++) {
      let moved = false
      for (const b of placed) {
        const xOverlap = it.x < b.x + b.w && b.x < it.x + it.w
        const gap = Math.max(minGap, it.gapAbove || 0)
        if (xOverlap && y < b.y + b.h + gap) { y = b.y + b.h + gap; moved = true }
      }
      if (!moved) break
    }
    placed.push({ x: it.x, y, w: it.w, h: it.h })
    it.resolvedY = y
  }
  return new Map(sorted.map((it) => [it.id, { x: it.x, y: it.resolvedY }]))
}

// 两个投影共享节点语义。概览会定时刷新，不能让旧图一直盖住新结果。
function statusNodes(overview, graph) {
  const newerOverview = Date.parse(overview?.generatedAt) > Date.parse(graph?.generatedAt)
  const statusSource = graph?.nodes?.length && !newerOverview ? graph : overview
  return statusSource?.nodes || []
}

/** 拓扑模型读取的节点状态字段；key 不变时模型不变，轮询不必重建布局。 */
export function topologyStatusKey(overview, graph) {
  return JSON.stringify(statusNodes(overview, graph).map((n) => [n.id, n.status, n.stale, n.updatedAt, n.modules]))
}

export function inventoryToFlowModel(inventory, overview, graph, portrait = false) {
  if (!inventory) return { nodes: [], edges: [], hostGuests: new Map(), guestOf: new Map() }

  const rawNodes = inventory.nodes || []
  const rawEdges = inventory.edges || []
  const sites = inventory.sites || []
  const overviewMap = new Map(statusNodes(overview, graph).map((n) => [n.id, n]))

  const modules = new Map()
  for (const binding of inventory.checks || []) {
    for (const id of binding.targets) {
      if (!modules.has(id)) modules.set(id, [])
      modules.get(id).push(binding.module)
    }
  }
  const siteNames = new Map(sites.map((site) => [site.id, site.name]))
  const merged = rawNodes.map((n) => {
    const ov = overviewMap.get(n.id) || {}
    return {
      id: n.id, name: n.name || n.id, site: n.site, siteName: siteNames.get(n.site) || n.site,
      address: n.address, x: n.x, y: n.y, status: nodeStatus(ov), stale: Boolean(ov.stale),
      components: n.components ?? [], modules: ov.modules ?? modules.get(n.id) ?? [], updatedAt: ov.updatedAt || null
    }
  })
  const nodeMap = new Map(merged.map((n) => [n.id, n]))

  const virtualEdges = rawEdges.filter((e) => e.kind === 'virtual')
  const visibleEdges = rawEdges.filter((e) => e.kind !== 'virtual')

  const hostGuests = new Map()
  const guestOf = new Map()
  for (const e of virtualEdges) {
    if (!hostGuests.has(e.from)) hostGuests.set(e.from, [])
    hostGuests.get(e.from).push(e.to)
    guestOf.set(e.to, e.from)
  }

  const chassisData = new Map()
  for (const [hostId, guestIds] of hostGuests) {
    const host = nodeMap.get(hostId)
    if (!host) continue
    const guests = guestIds.map((id) => nodeMap.get(id)).filter(Boolean)
    const cols = Math.min(guests.length || 1, MAX_COLS)
    const rows = Math.ceil((guests.length || 1) / cols)
    const tileW = cols > 1 ? Math.floor((450 - (cols - 1) * TILE_GAP) / cols) : 180
    const w = cols * tileW + (cols - 1) * TILE_GAP + CHASSIS_PAD * 2
    const h = CHASSIS_HEADER + TILE_GAP + rows * TILE_H + (rows - 1) * TILE_GAP + CHASSIS_PAD
    chassisData.set(hostId, { host, guests, cols, tileW, w, h })
  }

  // 顶层节点（设备卡与宿主机箱）先求包围盒并做碰撞消解，站点框再按解析后的坐标外扩。
  const topItems = []
  for (const [hostId, cd] of chassisData) {
    topItems.push({ id: hostId, x: Number(cd.host.x || 0) * X_SCALE, y: Number(cd.host.y || 0) * Y_SCALE, w: cd.w, h: cd.h })
  }
  for (const n of merged) {
    if (guestOf.has(n.id) || hostGuests.has(n.id)) continue
    topItems.push({ id: n.id, x: Number(n.x || 0) * X_SCALE, y: Number(n.y || 0) * Y_SCALE, w: CARD_W, h: CARD_H })
  }
  const topById = new Map(topItems.map((item) => [item.id, item]))
  const localLinks = visibleEdges.map((edge) => ({ from: topById.get(guestOf.get(edge.from) || edge.from), to: topById.get(guestOf.get(edge.to) || edge.to) }))
    .filter(({ from, to }) => from && to && from !== to && nodeMap.get(from.id)?.site === nodeMap.get(to.id)?.site)
  for (const item of topItems) {
    const crossing = localLinks.filter(({ from, to }) => nodeMap.get(from.id)?.site === nodeMap.get(item.id)?.site &&
      Math.min(from.y, to.y) < item.y && Math.max(from.y, to.y) >= item.y).length
    item.gapAbove = Math.max(NODE_GAP, crossing * 20 + 24)
  }
  // 同一站点按清单从左到右排布。过宽的稀疏站点合并相邻短列，保留
  // 列内纵向顺序，给交叉链路留出独立通道。机箱不与其他列折叠。
  let nextSiteX = 0
  for (const site of sites) {
    const members = topItems.filter((item) => nodeMap.get(item.id)?.site === site.id)
    if (!members.length) continue
    // 手机竖屏的小站点沿中心线纵排，保留清单的上下顺序和机箱内部结构。
    if (portrait && members.length <= 4) {
      const width = Math.max(...members.map((item) => item.w))
      let y = Math.min(...members.map((item) => item.y))
      for (const item of members.sort((a, b) => a.y - b.y || a.x - b.x)) {
        item.x = nextSiteX + (width - item.w) / 2
        item.y = y
        y += item.h + 80
      }
      nextSiteX += width + 80 + ROUTING_COLUMN_GAP
      continue
    }
    const columns = []
    for (const item of members.sort((a, b) => a.x - b.x)) {
      let column = columns.at(-1)
      if (!column || item.x >= column.left + CARD_W) {
        column = { left: item.x, items: [] }
        columns.push(column)
      }
      column.items.push(item)
    }
    const maxColumns = portrait ? 2 : MAX_COLS
    const wide = columns.length > maxColumns
    while (columns.length > maxColumns) {
      // 折叠后每列不超过四张设备卡，防止过度纵向堆叠。
      let shortest = 5
      let merge = -1
      for (let i = 1; i < columns.length; i++) {
        const pair = [...columns[i - 1].items, ...columns[i].items]
        if (pair.length < shortest && pair.every((item) => item.h === CARD_H)) {
          shortest = pair.length
          merge = i
        }
      }
      if (merge < 0) break
      const [right] = columns.splice(merge, 1)
      const left = columns[merge - 1]
      left.folded = true
      for (const item of right.items) {
        item.x = left.left
        left.items.push(item)
      }
    }
    let x = nextSiteX
    const placed = new Set()
    for (const column of columns) {
      const crossing = localLinks.filter(({ from, to }) => nodeMap.get(from.id)?.site === site.id && placed.has(from) !== placed.has(to)).length
      // 清单坐标代表设备中心线。加宽的宿主机箱也应对齐上游设备。
      const overhang = Math.max(...column.items.map((item) => (item.w - CARD_W) / 2 - (item.x - column.left)))
      if (placed.size) x += Math.max(ROUTING_COLUMN_GAP, crossing * 20 + 48, overhang + NODE_GAP)
      else x += overhang
      if (!wide) x = Math.max(x, nextSiteX + column.left - columns[0].left)
      if (column.folded) {
        const top = Math.min(...members.map((item) => item.y))
        column.items.sort((a, b) => a.y - b.y).forEach((item, i) => {
          item.y = top + i * (CARD_H + ROUTING_COLUMN_GAP)
          item.gapAbove = NODE_GAP
        })
      }
      for (const item of column.items) {
        item.x = x + item.x - column.left - (item.w - CARD_W) / 2
        placed.add(item)
      }
      x = Math.max(...column.items.map((item) => item.x + item.w))
    }
    // 两个站点的外框各有 40px 内边距。
    nextSiteX = x + 80 + ROUTING_COLUMN_GAP
  }
  const placedPos = resolveCollisions(topItems, NODE_GAP)
  const posOf = (id) => placedPos.get(id) || { x: 0, y: 0 }

  const flowNodes = []

  for (const site of sites) {
    const members = merged.filter((n) => n.site === site.id)
    if (!members.length) continue
    const rects = []
    for (const n of members) {
      if (guestOf.has(n.id)) continue
      const cd = chassisData.get(n.id)
      const p = posOf(n.id)
      const w = cd ? cd.w : CARD_W
      const h = cd ? cd.h : CARD_H
      rects.push({ x: p.x, y: p.y, x2: p.x + w, y2: p.y + h })
    }
    if (!rects.length) continue
    const worst = aggregateStatus(members)
    const sx = Math.min(...rects.map((r) => r.x)) - 40
    const sy = Math.min(...rects.map((r) => r.y)) - 60
    flowNodes.push({
      id: `site-${site.id}`,
      type: 'siteGroup',
      position: { x: sx, y: sy },
      data: { site: site.id, label: site.name || site.id, memberCount: members.length, worst },
      style: { width: Math.max(...rects.map((r) => r.x2)) - sx + 40, height: Math.max(...rects.map((r) => r.y2)) - sy + 60 },
      selectable: false,
      draggable: false,
      zIndex: -1
    })
  }

  for (const [hostId, cd] of chassisData) {
    const host = cd.host
    flowNodes.push({
      id: hostId,
      type: 'chassis',
      position: posOf(hostId),
      data: { ...host, chassisW: cd.w, chassisH: cd.h, guestCount: cd.guests.length },
      style: { width: cd.w, height: cd.h },
      zIndex: 0
    })
    cd.guests.forEach((guest, i) => {
      flowNodes.push({
        id: guest.id,
        type: 'guest',
        position: { x: CHASSIS_PAD + (i % cd.cols) * (cd.tileW + TILE_GAP), y: CHASSIS_HEADER + TILE_GAP + Math.floor(i / cd.cols) * (TILE_H + TILE_GAP) },
        parentId: hostId,
        extent: 'parent',
        data: { ...guest, tileW: cd.tileW },
        style: { width: cd.tileW, height: TILE_H },
        zIndex: 1
      })
    })
  }

  for (const n of merged) {
    if (guestOf.has(n.id) || hostGuests.has(n.id)) continue
    flowNodes.push({
      id: n.id,
      type: 'device',
      position: posOf(n.id),
      data: n,
      style: { width: CARD_W, height: CARD_H },
      zIndex: 2
    })
  }

  const pairCounts = new Map()
  for (const edge of visibleEdges) {
    const key = JSON.stringify([edge.from, edge.to])
    pairCounts.set(key, (pairCounts.get(key) || 0) + 1)
  }
  const occurrences = new Map()
  const flowEdges = visibleEdges.map((e) => {
    const fromN = nodeMap.get(e.from)
    const toN = nodeMap.get(e.to)
    const worst = aggregateStatus([fromN || { status: 'unknown' }, toN || { status: 'unknown' }])
    const pair = JSON.stringify([e.from, e.to])
    const kindKey = JSON.stringify([e.from, e.to, e.kind])
    const occurrence = (occurrences.get(kindKey) || 0) + 1
    occurrences.set(kindKey, occurrence)
    const id = `e-${e.from}-${e.to}${pairCounts.get(pair) > 1 ? `-${e.kind}-${occurrence}` : ''}`
    const label = e.label || (e.kind === 'wireguard' ? LINK_KINDS.wireguard : '')
    const labelNearSource = portrait && fromN?.site !== toN?.site
    return { id, source: e.from, target: e.to, ...edgeHandles(fromN, toN), type: 'topology', data: { kind: e.kind, label, labelNearSource, worst }, zIndex: 5 }
  })

  return { nodes: flowNodes, edges: flowEdges, hostGuests, guestOf }
}

export const LINK_KINDS = {
  lan: '局域网', wireguard: 'WireGuard', host: '宿主机', virtual: '虚拟设备',
  dns: 'DNS', 'cluster-member': '集群成员', ingress: '入口', storage: '存储'
}

export function localNeighbors(id, inventory) {
  const devices = new Map(inventory.nodes.map((node) => [node.id, node]))
  const site = devices.get(id)?.site
  const peers = topologyConnections(id, inventory, devices).filter(({ peer }) => peer.site === site)
  return [...new Set([id, ...peers.map(({ peer }) => peer.id)])]
}

// 仅取登记的直接关系。同一对设备可以有多条不同用途的连接，方向由清单决定。
export function topologyConnections(id, inventory, devices) {
  const connections = []
  for (const edge of inventory.edges || []) {
    if (edge.from !== id && edge.to !== id) continue
    const outgoing = edge.from === id
    const peer = devices.get(outgoing ? edge.to : edge.from)
    if (!peer) continue
    const kind = edge.kind === 'virtual' && !outgoing ? '宿主机' : LINK_KINDS[edge.kind] || edge.kind
    connections.push({ peer, outgoing, kind, label: edge.label })
  }
  return connections
}
