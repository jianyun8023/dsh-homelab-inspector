import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import YAML from 'yaml'
import { inventoryToFlowModel } from '../src/client/topology-model.js'
import { prepareTopologyRouting, routeTopology } from '../src/client/topology-routing.js'
import { topologyScenarios } from '../scripts/fixtures/topology-scenarios.js'

const raw = YAML.parse(fs.readFileSync(new URL('../../../../inventory.example.yaml', import.meta.url), 'utf8'))
const cases = [{ id: 'inventory', inventory: { sites: raw.sites, nodes: raw.nodes, edges: raw.edges } }, ...topologyScenarios.filter((sample) => !sample.expectError)]
const overlap = (a, b, c, d) => Math.min(Math.max(a, b), Math.max(c, d)) - Math.max(Math.min(a, b), Math.min(c, d))

for (const sample of cases) test(`拓扑路由 ${sample.id}：连接完整、不穿卡、不共线、标签可放置`, (t) => {
  const before = structuredClone(sample.inventory)
  const model = inventoryToFlowModel(sample.inventory)
  const input = prepareTopologyRouting(model)
  const started = performance.now()
  const routes = routeTopology(model)
  t.diagnostic(`${sample.inventory.nodes.length} nodes / ${model.edges.length} visible edges: ${(performance.now() - started).toFixed(1)} ms`)
  assert.deepEqual(Object.keys(routes).sort(), model.edges.map((edge) => edge.id).sort())
  const ports = new Map(input.nodes.filter((node) => node.type === 'group').map((node) => [node.id, node]))
  const cards = input.nodes.filter((node) => node.type !== 'group')
  for (let i = 0; i < cards.length; i++) for (let j = i + 1; j < cards.length; j++) {
    const a = cards[i], b = cards[j]
    assert.ok(overlap(a.position.x, a.position.x + a.style.width, b.position.x, b.position.x + b.style.width) <= 0 ||
      overlap(a.position.y, a.position.y + a.style.height, b.position.y, b.position.y + b.style.height) <= 0, `${a.id} overlaps ${b.id}`)
  }
  const segments = []
  for (const edge of input.edges) {
    const route = routes[edge.id]
    assert.ok(route.path && !/NaN|Infinity/.test(route.path), `${edge.id}: SVG path invalid`)
    assert.deepEqual(route.points[0], ports.get(edge.source).position, `${edge.id}: wrong source anchor`)
    assert.deepEqual(route.points.at(-1), ports.get(edge.target).position, `${edge.id}: wrong target anchor`)
    if (edge.data.label) assert.ok(route.labelBounds, `${edge.id}: missing label position`)
    for (let i = 1; i < route.points.length; i++) {
      const a = route.points[i - 1], b = route.points[i]
      assert.ok(Math.abs(a.x - b.x) < 0.001 || Math.abs(a.y - b.y) < 0.001, `${edge.id}: non-orthogonal segment`)
      segments.push({ id: edge.id, a, b })
      for (const card of cards) {
        const { x, y } = card.position, { width: w, height: h } = card.style
        const hit = Math.abs(a.y - b.y) < 0.001
          ? a.y > y + 0.01 && a.y < y + h - 0.01 && overlap(a.x, b.x, x, x + w) > 0.01
          : a.x > x + 0.01 && a.x < x + w - 0.01 && overlap(a.y, b.y, y, y + h) > 0.01
        assert.equal(hit, false, `${edge.id}: crosses ${card.id}`)
      }
    }
  }
  for (let i = 0; i < segments.length; i++) for (let j = i + 1; j < segments.length; j++) {
    const { id, a, b } = segments[i], { id: otherId, a: c, b: d } = segments[j]
    if (id === otherId) continue
    const horizontal = Math.abs(a.y - b.y) < 0.001 && Math.abs(c.y - d.y) < 0.001 && Math.abs(a.y - c.y) < 3
    const vertical = Math.abs(a.x - b.x) < 0.001 && Math.abs(c.x - d.x) < 0.001 && Math.abs(a.x - c.x) < 3
    assert.equal(horizontal && overlap(a.x, b.x, c.x, d.x) > 0.01 || vertical && overlap(a.y, b.y, c.y, d.y) > 0.01, false, `${id} shares a segment with ${otherId}`)
  }
  const original = structuredClone(sample.inventory)
  assert.deepEqual(routeTopology(inventoryToFlowModel(original)), routes, '相同输入必须产生相同路径和标签')
  assert.deepEqual(original, sample.inventory, '路由不能改写 inventory')
  assert.deepEqual(sample.inventory, before, '模型不能改写 inventory')
})

test('OpenWrt 双向 DNS/LAN 端口独立，来宾使用绝对坐标，机箱连接落在标题区', () => {
  const input = prepareTopologyRouting(inventoryToFlowModel(cases[0].inventory))
  const ports = input.nodes.filter((node) => node.type === 'group')
  assert.equal(new Set(ports.map((node) => `${node.position.x}:${node.position.y}`)).size, ports.length)
  const chassis = input.nodes.find((node) => node.id === 'k3s-gw')
  const vm = input.nodes.find((node) => node.id === 'port:e-edge-pve-k3s-gw:target')
  assert.equal(vm.position.x, chassis.position.x)
  assert.ok(vm.position.y > chassis.position.y && vm.position.y < chassis.position.y + chassis.style.height)
  const guest = input.nodes.find((node) => node.id === 'lab-dns')
  const host = input.nodes.find((node) => node.id === 'lab-pve')
  assert.ok(guest.position.x > host.position.x && guest.position.y > host.position.y + host.style.height)
})

test('非平面密集图保留全部连接，交叉处有留白标记', () => {
  const routes = routeTopology(inventoryToFlowModel(topologyScenarios.find((sample) => sample.id === 'bidirectional-mesh').inventory))
  assert.equal(Object.keys(routes).length, 30)
  assert.ok(Object.values(routes).some((route) => route.crossingGaps))
})

test('无连线时不生成虚构路径，缺失端点时报告布局错误', () => {
  assert.deepEqual(routeTopology({ nodes: [], edges: [] }), {})
  assert.throws(() => routeTopology(inventoryToFlowModel({ sites: [], nodes: [{ id: 'node', x: 0, y: 0 }], edges: [{ from: 'node', to: 'missing', kind: 'lan' }] })))
})
