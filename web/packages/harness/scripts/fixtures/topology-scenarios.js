const device = (id, x, y, site = 'stress') => ({ id, name: id, x, y, site })
const link = (from, to, label, kind = 'lan') => ({ from, to, kind, ...(label ? { label } : {}) })
const scenario = (id, nodes, edges, sites = [{ id: 'stress', name: '压力案例' }]) => ({ id, inventory: { sites, nodes, edges } })

const fanLeaves = Array.from({ length: 24 }, (_, i) => device(`leaf-${i + 1}`, (i % 8) * 180, 240 + Math.floor(i / 8) * 160))
const meshNodes = Array.from({ length: 6 }, (_, i) => device(`mesh-${i + 1}`, (i % 2) * 240, Math.floor(i / 2) * 180))
const guests = Array.from({ length: 18 }, (_, i) => device(`guest-${i + 1}`, 0, 0))

export const topologyScenarios = [
  scenario('fanout-24', [device('core-switch', 630, 0), ...fanLeaves],
    fanLeaves.map((node, i) => link('core-switch', node.id, `LAN ${i + 1}`))),
  scenario('bidirectional-mesh', meshNodes,
    meshNodes.flatMap((from) => meshNodes.filter((to) => to !== from).map((to) => link(from.id, to.id)))),
  scenario('nested-18-guests', [device('router', 180, 0), device('hypervisor', 180, 160), device('backup', 540, 400), device('dns-upstream', 0, 0), ...guests], [
    link('router', 'hypervisor', '25GbE'),
    ...guests.map((node) => link('hypervisor', node.id, null, 'virtual')),
    link('guest-3', 'dns-upstream', 'DNS upstream', 'dns'),
    link('guest-6', 'backup', 'replication'),
    link('guest-18', 'backup', 'backup'),
  ]),
  scenario('long-labels', [device('主路由器', 0, 0), device('异地备份网关', 400, 0), device('DNS', 0, 280), device('存储节点', 400, 280)], [
    link('主路由器', '异地备份网关', '跨站点 WireGuard 加密隧道 · 主线路 / 备用出口', 'wireguard'),
    link('DNS', '主路由器', 'AdGuard Home 上游 mosdns:5335（内网专用）', 'dns'),
    link('异地备份网关', '存储节点', '备份同步链路 · 配置容量 10GbE'),
    link('DNS', '存储节点', 'DNS / storage'),
  ]),
  scenario('parallel-and-loop', [device('router-a', 0, 0), device('router-b', 400, 0)], [
    link('router-a', 'router-b', 'LAN 1 · 10GbE'),
    link('router-a', 'router-b', 'LAN 2 · 2.5GbE'),
    link('router-a', 'router-b', 'WireGuard', 'wireguard'),
    link('router-a', 'router-b', 'DNS', 'dns'),
    link('router-a', 'router-a', 'DNS loop', 'dns'),
  ]),
  scenario('uneven-sites', [
    device('site-a-router', 0, 0, 'a'), device('site-b-router', 600, 0, 'b'),
    ...Array.from({ length: 8 }, (_, i) => device(`a-${i}`, (i % 2) * 160, 160 + Math.floor(i / 2) * 90, 'a')),
    device('b-leaf', 600, 160, 'b'),
  ], [
    link('site-a-router', 'site-b-router', null, 'wireguard'),
    ...Array.from({ length: 8 }, (_, i) => link('site-a-router', `a-${i}`, `port ${i + 1}`)),
    link('site-b-router', 'b-leaf', '2.5GbE'),
    link('a-7', 'b-leaf', '跨站点依赖', 'dns'),
  ], [{ id: 'a', name: '多层站点' }, { id: 'b', name: '紧凑站点' }]),
  { ...scenario('missing-endpoint', [device('known-device', 0, 0)], [link('known-device', 'missing-device')]), expectError: true },
]
