import test from 'node:test'
import assert from 'node:assert/strict'
import { DEVICE_FILTERS, deviceList, matchesDevice, freshnessLabel } from '../src/client/devices.js'
import { demoFixture } from '../src/client/demo-fixture.js'

const { overview, inventory } = demoFixture
const filter = (options) => deviceList(overview, inventory.sites, { ...DEVICE_FILTERS, ...options })

test('设备与拓扑按名称、地址、站点、模块和 ID 搜索，支持多个关键字', () => {
  const pve = overview.nodes.find((node) => node.id === 'demo-pve-main')
  assert.equal(matchesDevice(pve, '  Proxmox  192.0.2.2   ', '主站'), true)
  assert.equal(matchesDevice(pve, 'PVE-MAIN', '主站'), true)
  assert.equal(matchesDevice(pve, '异地站', '主站'), false)
  const result = filter({ query: '主站 SYNOLOGY' })
  assert.deepEqual(result.filtered.map((node) => node.name), ['主站 DSM'])
  assert.equal(result.counts.ok, 1)
  assert.equal(result.counts.all, 1)
  assert.equal(filter({ site: 'edge', query: '192.0.2.' }).filtered.length, 0)
  assert.equal(filter({ site: 'main', query: '  ' }).filtered.length, 5)
})

test('站点、过期和健康状态联合筛选，数量与可见设备使用同一份数据', () => {
  const result = filter({ site: 'edge', staleOnly: true, status: 'warn' })
  assert.equal(result.filtered.length, 1)
  assert.equal(result.filtered[0].checkId, 'home-assistant.demo-hass.ha core update')
  assert.ok(result.filtered[0].stale)
  assert.equal(freshnessLabel(result.filtered[0]), '已过期')
  assert.equal(freshnessLabel({ stale: true, updatedAt: null }), '缺少数据')
  assert.equal(freshnessLabel({ stale: true, updatedAt: '2026-08-24T12:30:00Z', modules: ['proxmox-ve', 'nut'] }), '过期或缺项')
  assert.equal(result.counts.stale, 1)
  assert.equal(result.counts.warn, 1)
  assert.equal(filter({ staleOnly: true, status: 'ok' }).filtered.length, 0)
  assert.equal(filter({ status: 'ok' }).counts.warn, 2)
  assert.deepEqual(filter().filtered.slice(0, 2).map((node) => node.id), ['demo-pve-main', 'demo-hass'])
  assert.equal(overview.nodes[0].id, 'demo-router-main')
})

test('过期、已确认、未覆盖和缺失不能掩盖失败或合并成正常', () => {
  const input = {
    nodes: [
      { id: 'a', status: 'ok' }, { id: 'b', status: 'unmonitored' },
      { id: 'c' }, { id: 'd', status: 'fail', stale: true }
    ],
    anomalies: [
      { target: 'd', checkId: 'capacity', lastStatus: 'warn' },
      { target: 'd', checkId: 'link', lastStatus: 'fail', acknowledged: true }
    ]
  }
  const { filtered, counts } = deviceList(input, [], DEVICE_FILTERS)
  assert.deepEqual(counts, { all: 4, ok: 1, warn: 0, fail: 1, unknown: 1, unmonitored: 1, stale: 1 })
  assert.equal(filtered[0].status, 'fail')
  assert.equal(filtered[0].checkId, 'link')
  assert.equal(filtered[0].anomalyCount, 2)
  assert.equal(deviceList(input, [], { ...DEVICE_FILTERS, status: 'unknown' }).filtered[0].id, 'c')
  assert.equal(deviceList(null, undefined, DEVICE_FILTERS).filtered.length, 0)
})

test('设备按声明的组件搜索与展示，巡检模块只来自推导绑定', () => {
  const k3s = overview.nodes.find((node) => node.id === 'demo-k3s')
  // Argo CD 与 Reflector 是集群上的组件，但没有巡检脚本，不产生巡检模块。
  assert.deepEqual(k3s.components, ['kubernetes', 'argocd', 'reflector'])
  assert.deepEqual(k3s.modules, ['kubernetes'])
  assert.equal(matchesDevice(k3s, 'Argo CD', '异地站'), true)
  assert.equal(matchesDevice(k3s, 'reflector', '异地站'), true)
  // 没有声明组件的资源不会因为巡检模块名被搜到。
  assert.equal(matchesDevice({ ...k3s, components: [] }, 'kubernetes', '异地站'), false)
})
