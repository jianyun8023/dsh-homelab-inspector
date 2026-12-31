import test from 'node:test'
import assert from 'node:assert/strict'
import {
  inventoryToFlowModel,
  topologyStatusKey,
  resolveCollisions,
  topologyConnections,
  localNeighbors,
  CARD_W,
  CARD_H,
  NODE_GAP,
  X_SCALE,
  Y_SCALE
} from '../src/client/topology-model.js'

function rect(node) {
  return { x: node.position.x, y: node.position.y, w: node.style.width, h: node.style.height }
}

function xOverlap(a, b) {
  return a.x < b.x + b.w && b.x < a.x + a.w
}

function verticalGap(a, b) {
  const above = a.y <= b.y ? a : b
  const below = above === a ? b : a
  return below.y - (above.y + above.h)
}

test('resolveCollisions 将 x 轴重叠的节点下推至最小间距，不相推上移', () => {
  const resolved = resolveCollisions([
    { id: 'a', x: 0, y: 100, w: 200, h: 100 },
    { id: 'b', x: 0, y: 150, w: 200, h: 100 } // 与 a 纵向重叠
  ], NODE_GAP)
  assert.equal(resolved.get('a').y, 100) // 先处理的保持原位
  assert.equal(resolved.get('b').y, 100 + 100 + NODE_GAP) // b 被下推到 a 之下并留 gap
})

test('resolveCollisions 不改动 x 轴无重叠的列', () => {
  const resolved = resolveCollisions([
    { id: 'a', x: 0, y: 100, w: 100, h: 100 },
    { id: 'b', x: 500, y: 100, w: 100, h: 100 }
  ], NODE_GAP)
  assert.equal(resolved.get('a').y, 100)
  assert.equal(resolved.get('b').y, 100) // 列间无重叠，不因消解位移
})

test('宿主机箱真实高度下推，不再压住主站列下方节点', () => {
  const inventory = {
    sites: [{ id: 'main', name: '主站' }],
    nodes: [
      { id: 'lab-router', name: 'OpenWrt', site: 'main', address: '192.0.2.1', x: 120, y: 120 },
      { id: 'lab-ap', name: 'TPLINK', site: 'main', address: '192.0.2.99', x: 120, y: 190 },
      { id: 'lab-pve', name: 'PVE', site: 'main', address: '192.0.2.2', x: 120, y: 260 },
      { id: 'g1', name: 'G1', site: 'main', address: '192.0.2.101' },
      { id: 'g2', name: 'G2', site: 'main', address: '192.0.2.102' },
      { id: 'g3', name: 'G3', site: 'main', address: '192.0.2.103' },
      { id: 'g4', name: 'G4', site: 'main', address: '192.0.2.104' },
      { id: 'g5', name: 'G5', site: 'main', address: '192.0.2.105' }
    ],
    edges: [
      { from: 'lab-router', to: 'lab-ap', kind: 'lan' },
      { from: 'lab-ap', to: 'lab-pve', kind: 'lan' },
      { from: 'lab-pve', to: 'g1', kind: 'virtual' },
      { from: 'lab-pve', to: 'g2', kind: 'virtual' },
      { from: 'lab-pve', to: 'g3', kind: 'virtual' },
      { from: 'lab-pve', to: 'g4', kind: 'virtual' },
      { from: 'lab-pve', to: 'g5', kind: 'virtual' }
    ]
  }
  const { nodes } = inventoryToFlowModel(inventory, null)
  const byId = new Map(nodes.filter((n) => n.type !== 'siteGroup').map((n) => [n.id, n]))

  // PVE 是含 5 来宾的宿主机箱，来宾仍按数量渲染，不因布局层丢失
  assert.equal(byId.get('lab-pve').type, 'chassis')
  assert.equal(nodes.filter((n) => n.type === 'guest').length, 5)

  const openwrt = rect(byId.get('lab-router'))
  const tplink = rect(byId.get('lab-ap'))
  const pve = rect(byId.get('lab-pve'))

  // 三者 x 轴同列重叠，消解后两两纵向间距必须 ≥ NODE_GAP（旧版此处为负重叠 1.5px）
  assert.ok(xOverlap(openwrt, tplink) && xOverlap(tplink, pve), '同列节点应横向重叠以触发消解')
  assert.ok(verticalGap(openwrt, tplink) >= NODE_GAP, `OpenWrt↔TP-LINK 间距不足: ${verticalGap(openwrt, tplink)}`)
  assert.ok(verticalGap(tplink, pve) >= NODE_GAP, `TP-LINK↔PVE 机箱顶部间距不足: ${verticalGap(tplink, pve)}`)

  // 机箱高度按来宾真实行数计算，远大于单张卡片
  assert.ok(pve.h > CARD_H, '宿主机箱高度应大于设备卡')
})

test('缩放坐标与常量一致，避免尺寸/间距口径漂移', () => {
  assert.equal(CARD_W, 224)
  assert.equal(CARD_H, 96)
  assert.equal(NODE_GAP, 56)
  // 旧挤压根因：相邻原始 y 差 70，缩放后 94.5 < 96，未消解必然重叠
  assert.ok((190 - 120) * Y_SCALE < CARD_H, '缩放后原始间距小于卡高，正说明必须消解')
  assert.ok(X_SCALE > 1 && Y_SCALE > 0)
})

test('服务端点不进入设备拓扑，K3S 成员关系不会伪装成网关虚拟来宾', () => {
  const inventory = {
    sites: [{ id: 'edge', name: '异地站' }],
    nodes: [
      { id: 'gateway', name: 'K3S 网关', site: 'edge', address: '203.0.113.1', x: 0, y: 0 },
      { id: 'cluster', name: 'K3S 集群', site: 'edge', address: '203.0.113.0/24', x: 120, y: 120 },
      { id: 'k3s-node-1', name: 'K3S 节点 1', site: 'edge', address: '203.0.113.2' },
      { id: 'k3s-node-2', name: 'K3S 节点 2', site: 'edge', address: '203.0.113.3' },
      { id: 'k3s-node-3', name: 'K3S 节点 3', site: 'edge', address: '203.0.113.5' },
      { id: 'k3s-node-4', name: 'K3S 节点 4', site: 'edge', address: '203.0.113.6' },
    ],
    services: [{ id: 'smart', name: 'Scrutiny', runsOn: 'gateway', components: ['scrutiny'] }],
    edges: [
      { from: 'gateway', to: 'cluster', kind: 'lan' },
      { from: 'cluster', to: 'k3s-node-1', kind: 'cluster-member' },
      { from: 'cluster', to: 'k3s-node-2', kind: 'cluster-member' },
      { from: 'cluster', to: 'k3s-node-3', kind: 'cluster-member' },
      { from: 'cluster', to: 'k3s-node-4', kind: 'cluster-member' }
    ]
  }
  const model = inventoryToFlowModel(inventory, null)
  assert.equal(model.nodes.some((n) => n.id === 'smart'), false)
  assert.equal(model.hostGuests.size, 0)
  assert.equal(model.nodes.filter((n) => n.type === 'guest').length, 0)
  assert.equal(model.edges.filter((edge) => edge.data.kind === 'cluster-member').length, 4)
})

test('全网宽度压缩稀疏短列，站点框不相交，保留宽机箱的中心线', () => {
  const inventory = {
    sites: [{ id: 'a' }, { id: 'b' }],
    nodes: [
      { id: 'r', site: 'a', x: 10, y: 0 },
      { id: 'host', site: 'a', x: 10, y: 300 },
      { id: 'g1', site: 'a' }, { id: 'g2', site: 'a' },
      ...Array.from({ length: 5 }, (_, i) => ({ id: 'b' + i, site: 'b', x: i * 200, y: 50 + i * 20 }))
    ],
    edges: [{ from: 'host', to: 'g1', kind: 'virtual' }, { from: 'host', to: 'g2', kind: 'virtual' }]
  }
  const { nodes } = inventoryToFlowModel(inventory)
  const box = (id) => rect(nodes.find((n) => n.id === id))
  const center = (id) => box(id).x + box(id).w / 2
  assert.equal(center('r'), center('host'))
  assert.ok(box('site-a').x + box('site-a').w < box('site-b').x)
  assert.ok(new Set(nodes.filter((node) => node.data.site === 'b' && node.type === 'device').map((node) => node.position.x)).size <= 3)
})

test('手机小站点按清单纵排，机箱与设备居中，跨站隧道保留自定义标签', () => {
  const inventory = {
    sites: [{ id: 'a' }, { id: 'b' }],
    nodes: [
      { id: 'router', site: 'a', x: 400, y: 10 },
      { id: 'dns', site: 'a', x: 0, y: 0 },
      { id: 'host', site: 'a', x: 400, y: 50 },
      { id: 'g1', site: 'a' }, { id: 'g2', site: 'a' },
      { id: 'peer', site: 'b', x: 700, y: 10 }
    ],
    edges: [
      { from: 'host', to: 'g1', kind: 'virtual' }, { from: 'host', to: 'g2', kind: 'virtual' },
      { from: 'router', to: 'peer', kind: 'wireguard' },
      { from: 'peer', to: 'router', kind: 'wireguard', label: '备用隧道' }
    ]
  }
  const { nodes, edges } = inventoryToFlowModel(inventory, null, null, true)
  const [dns, router, host] = ['dns', 'router', 'host'].map((id) => rect(nodes.find((n) => n.id === id)))
  assert.equal(dns.x, router.x)
  assert.equal(router.x + router.w / 2, host.x + host.w / 2)
  assert.ok(dns.y + dns.h < router.y && router.y + router.h < host.y)
  assert.equal(nodes.find((n) => n.id === 'host').data.guestCount, 2)
  assert.deepEqual(edges.map((edge) => edge.data.label), ['WireGuard', '备用隧道'])
})

test('清单只提供模块图标，缺失观测仍是未知，旧图不能盖住新概览', () => {
  const inventory = {
    sites: [{ id: 'a', name: '主站' }],
    nodes: [{ id: 'ap', site: 'a' }],
    checks: [{ module: 'tplink', targets: ['ap'] }]
  }
  const data = (overview, graph) => inventoryToFlowModel(inventory, overview, graph).nodes.find((node) => node.id === 'ap').data
  assert.equal(data().status, 'unknown')
  assert.equal(data().siteName, '主站')
  assert.deepEqual(data().modules, ['tplink'])
  const previous = { generatedAt: '2026-08-24T12:00:00Z', nodes: [{ id: 'ap', status: 'ok' }] }
  const current = { generatedAt: '2026-08-24T13:00:00Z', nodes: [{ id: 'ap', status: 'fail', stale: true, updatedAt: '2026-08-24T09:30:00Z' }] }
  for (const result of [data(current, previous), data(previous, current)]) {
    assert.equal(result.status, 'fail')
    assert.equal(result.stale, true)
    assert.equal(result.updatedAt, current.nodes[0].updatedAt)
  }
})

test('拓扑状态 key 只随模型读取的节点字段变化，轮询换新对象不重建模型', () => {
  const overview = (nodes, generatedAt = '2026-08-24T13:00:00Z') => ({ generatedAt, nodes, anomalies: [{ id: Math.random() }] })
  const base = [{ id: 'ap', status: 'ok', updatedAt: '2026-08-24T12:00:00Z', modules: ['tplink'] }]
  assert.equal(topologyStatusKey(overview(base)), topologyStatusKey(overview(structuredClone(base))))
  assert.notEqual(topologyStatusKey(overview(base)), topologyStatusKey(overview([{ ...base[0], status: 'warn' }])))
  assert.notEqual(topologyStatusKey(overview(base)), topologyStatusKey(overview([{ ...base[0], stale: true }])))
  assert.notEqual(topologyStatusKey(overview(base)), topologyStatusKey(overview([{ ...base[0], updatedAt: '2026-08-24T12:05:00Z' }])))
  // modules 缺失时模型回退到 inventory 推导的模块，必须与空数组区分。
  assert.notEqual(topologyStatusKey(overview([{ ...base[0], modules: undefined }])), topologyStatusKey(overview([{ ...base[0], modules: [] }])))
  // 与模型使用同一个状态来源：较新的概览优先于旧图。
  const graph = { generatedAt: '2026-08-24T12:00:00Z', nodes: [{ id: 'ap', status: 'fail' }] }
  assert.equal(topologyStatusKey(overview(base), graph), topologyStatusKey(overview(base)))
  assert.equal(topologyStatusKey(overview(base, '2026-08-24T11:00:00Z'), graph), topologyStatusKey(graph))
})

test('设备连接保留方向、并行链路及虚拟设备归属，不把间接依赖算作直连', () => {
  const inventory = { edges: [
    { from: 'host', to: 'guest', kind: 'virtual' },
    { from: 'guest', to: 'nas', kind: 'lan', label: '10GbE' },
    { from: 'guest', to: 'nas', kind: 'storage', label: 'NFS' },
    { from: 'nas', to: 'router', kind: 'lan' }
  ] }
  const devices = new Map(['host', 'guest', 'nas', 'router'].map((id) => [id, { id }]))
  const links = topologyConnections('guest', inventory, devices)
  assert.deepEqual(links.map(({ peer, outgoing, kind, label }) => [peer.id, outgoing, kind, label]), [
    ['host', false, '宿主机', undefined], ['nas', true, '局域网', '10GbE'], ['nas', true, '存储', 'NFS']
  ])
  assert.equal(topologyConnections('host', inventory, devices)[0].kind, '虚拟设备')
  const nodes = [...devices.values()].map(({ id }) => ({ id, site: id === 'router' ? 'b' : 'a' }))
  assert.deepEqual(localNeighbors('nas', { nodes, ...inventory }), ['nas', 'guest'])
})

test('拓扑节点保留 inventory 声明的组件，巡检模块仍来自推导绑定', () => {
  const inventory = {
    sites: [{ id: 'edge', name: '异地站' }],
    nodes: [{ id: 'k3s', name: 'K3s', site: 'edge', address: '203.0.113.0/24', components: ['kubernetes', 'argocd'], x: 0, y: 0 }],
    edges: [],
    checks: [{ module: 'kubernetes', conf: 'checks/kubernetes/clusters.conf', targets: ['k3s'] }]
  }
  const node = inventoryToFlowModel(inventory, null).nodes.find((item) => item.id === 'k3s').data
  assert.deepEqual(node.components, ['kubernetes', 'argocd'])
  assert.deepEqual(node.modules, ['kubernetes'])
  const plain = inventoryToFlowModel({ ...inventory, nodes: [{ ...inventory.nodes[0], components: undefined }] }, null).nodes.find((item) => item.id === 'k3s').data
  assert.deepEqual(plain.components, [])
})
