/**
 * inventory.ts 的回归测试：canonical-json-v1、schema v3 校验语义与组件推导的巡检绑定。
 *
 * fixture 沿用 Go 基线的编码规则（canonical-json-v1），地址换成 RFC 5737 文档网段；
 * golden version 为该 canonical 字节的 sha256。仓库只提交虚构的 inventory.example.yaml，
 * 示例摘要由 canonical 输出独立核对，更新示例后同时检查保护任务数量、类别和目标清单。
 * 巡检绑定（`inventory.checks`）由组件推导，只存在于加载结果中，不进入 canonical/digest。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  InventoryError,
  canonicalInventory,
  inspectionBindings,
  loadInventory,
  modulesForTarget,
  parseInventoryText,
  validateRunRequest,
  validateSnapshot
} from '../../lib/collector/inventory.js'
import { buildPlan, writePlan } from '../../lib/collector/inventorygen.js'

const testDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(testDir, '../../../../..')
const EXAMPLE_PATH = path.join(repoRoot, 'inventory.example.yaml')

const GOLDEN_FIXTURE_CANONICAL =
  '{"edges":[],"nodes":[{"address":"192.0.2.1","components":["openwrt"],"id":"target","name":"Target",' +
  '"observability":{"loki":{"selectors":[]},"prometheus":{"selectors":[{"instance":"target","job":"node"}]}},' +
  '"site":"home","x":1,"y":2}],"schemaVersion":3,"sites":[{"cidrs":["192.0.2.0/24",' +
  '"198.51.100.0/24"],"id":"home","name":"Home"}]}'
const GOLDEN_FIXTURE_VERSION = 'inventory-v3-sha256-792c202a397442416d71870755b663f9107ac7852268d126dd28c71c15c10f28'
const GOLDEN_EXAMPLE_VERSION = 'inventory-v3-sha256-d45b4fc2f51d80179a9119d39787234268ed40217b7f1daf058c3fa2cfe28db7'
const FIXTURE_BINDINGS = [{ module: 'openwrt', conf: 'checks/openwrt/hosts.conf', targets: ['target'] }]

const FIXTURE_INVENTORY = `
schemaVersion: 3
sites:
  - id: home
    name: Home
    cidrs: [192.0.2.0/24, 198.51.100.0/24]
nodes:
  - id: target
    name: Target
    site: home
    address: 192.0.2.1
    components: [openwrt]
    x: 1
    y: 2
    observability:
      prometheus:
        selectors:
          - job: node
            instance: target
      loki:
        selectors: []
edges: []
services: []
relations: []
protectionJobs: []
`

// 与 fixture 等价但 YAML 布局、键顺序、map 顺序都不同。
const EQUIVALENT_FIXTURE_INVENTORY = `
# YAML layout and map order are intentionally different.
relations: []
services: []
edges: []
nodes:
  - y: 2
    x: 1
    components:
      - openwrt
    address: 192.0.2.1
    site: home
    name: Target
    id: target
    observability:
      loki: {selectors: []}
      prometheus:
        selectors:
          - instance: target
            job: node
sites:
  - cidrs: [192.0.2.0/24, 198.51.100.0/24]
    name: Home
    id: home
schemaVersion: 3
protectionJobs: []
`

/** v2 写法：顶层 checks 与 services[].kind；v3 只接受组件声明。 */
const V2_INVENTORY = `
schemaVersion: 2
sites: [{ id: home, name: Home }]
nodes:
  - { id: target, name: Target, site: home, address: 192.0.2.1, x: 1, y: 2 }
edges: []
services:
  - { id: smart, name: Smart, kind: telemetry, runsOn: target }
checks:
  - { module: openwrt, conf: checks/openwrt/hosts.conf, targets: [target] }
`

const BASE_INVENTORY = {
  schemaVersion: 3,
  sites: [{ id: 'home', name: 'Home', cidrs: ['192.0.2.0/24'] }],
  nodes: [
    { id: 'router', name: 'Router', site: 'home', address: '192.0.2.1', x: 0, y: 0 },
    { id: 'ap', name: 'AP', site: 'home', address: '192.0.2.2', components: ['tplink'], x: 1, y: 1 }
  ],
  edges: [{ from: 'router', to: 'ap', kind: 'lan' }]
}

function writeFiles(root, files) {
  for (const [relative, content] of Object.entries(files)) {
    const filename = path.join(root, relative)
    fs.mkdirSync(path.dirname(filename), { recursive: true })
    if (typeof content === 'string') {
      fs.writeFileSync(filename, content)
      continue
    }
    fs.writeFileSync(filename, content.body)
    fs.chmodSync(filename, content.mode)
  }
}

function tempRepo(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nestwatch-inventory-'))
  writeFiles(root, files)
  return root
}

function repoWithInventory(inventory, files = {}, remove = []) {
  const entries = {
    'inventory.yaml': typeof inventory === 'string' ? inventory : JSON.stringify(inventory),
    'checks/tplink/hosts.conf': 'ap\tAP\n',
    'checks/tplink/check.sh': { body: '#!/bin/sh\nexit 0\n', mode: 0o755 },
    ...files
  }
  for (const name of remove) delete entries[name]
  return tempRepo(entries)
}

function openwrtRepo(inventoryText) {
  return tempRepo({
    'inventory.yaml': inventoryText,
    'checks/openwrt/hosts.conf': 'target\tTarget\n',
    'checks/openwrt/check.sh': { body: '#!/bin/sh\nexit 0\n', mode: 0o755 }
  })
}

/** 解析示例清单；只校验模块脚本存在，不要求目标清单已生成。 */
function exampleInventory() {
  return parseInventoryText(fs.readFileSync(EXAMPLE_PATH, 'utf8'), repoRoot)
}

/** 临时工作区：复制模块脚本与示例清单，由生成器写出目标清单，供要求 conf 一致的 loadInventory 使用。 */
function exampleWorkspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nestwatch-inventory-example-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  // 本机可能有由私有清单生成的 conf，不带进工作区。
  fs.cpSync(path.join(repoRoot, 'checks'), path.join(root, 'checks'), {
    recursive: true,
    filter: (source) => !source.endsWith('.conf')
  })
  fs.copyFileSync(EXAMPLE_PATH, path.join(root, 'inventory.yaml'))
  writePlan(root, buildPlan(root))
  return root
}

function mutateBase(mutator) {
  const inventory = structuredClone(BASE_INVENTORY)
  mutator(inventory)
  return inventory
}

/** 只含给定组件可执行脚本的临时仓库，供不要求 conf 已生成的 parseInventoryText 使用。 */
function componentRepo(t, modules) {
  const files = {}
  for (const module of modules) files[`checks/${module}/check.sh`] = { body: '#!/bin/sh\nexit 0\n', mode: 0o755 }
  const root = tempRepo(files)
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

test('canonicalInventory 复现 Go canonical-json-v1 的 fixture golden', () => {
  const root = openwrtRepo(FIXTURE_INVENTORY)
  const loaded = loadInventory(root)

  assert.equal(loaded.canonical, GOLDEN_FIXTURE_CANONICAL)
  assert.equal(loaded.version, GOLDEN_FIXTURE_VERSION)
  assert.equal(loaded.digest, `sha256:${GOLDEN_FIXTURE_VERSION.split('sha256-')[1]}`)
  assert.equal(new Set(loaded.inventory.checks.flatMap((binding) => binding.targets)).size, 1)
  assert.equal(loaded.inventory.checks.length, 1)
  assert.equal(canonicalInventory(loaded.inventory), loaded.canonical)
  // 推导出的巡检绑定挂在加载结果上，但不属于文件内容，不进入 canonical/digest。
  assert.deepEqual(loaded.inventory.checks, FIXTURE_BINDINGS)
  assert.ok(!loaded.canonical.includes('"checks"'))
  assert.equal(canonicalInventory({ ...loaded.inventory, checks: [] }), loaded.canonical)

  // 与 Go 测试一致：YAML 格式与 map 键顺序不影响 canonical。
  writeFiles(root, { 'inventory.yaml': EQUIVALENT_FIXTURE_INVENTORY })
  assert.equal(loadInventory(root).canonical, GOLDEN_FIXTURE_CANONICAL)
  assert.deepEqual(loadInventory(root).inventory.checks, FIXTURE_BINDINGS)

  // 数组顺序必须影响 canonical。
  writeFiles(root, {
    'inventory.yaml': EQUIVALENT_FIXTURE_INVENTORY.replace(
      '[192.0.2.0/24, 198.51.100.0/24]',
      '[198.51.100.0/24, 192.0.2.0/24]'
    )
  })
  assert.notEqual(loadInventory(root).canonical, GOLDEN_FIXTURE_CANONICAL)
})

test('canonicalInventory 按键排序、数组保序且不做 HTML 转义', () => {
  const inventory = {
    schemaVersion: 3,
    sites: [{ id: 's', name: 'A<B>&C', cidrs: ['192.0.2.0/24'] }],
    nodes: [
      { id: 'z', name: 'Z', site: 's', address: '192.0.2.2', components: ['nut', 'proxmox-ve'], x: 0, y: 0 },
      { id: 'a', name: 'A', site: 's', address: '192.0.2.1', x: 0, y: 0 }
    ],
    edges: [],
    // 内存中的推导字段：canonical 编码时忽略。
    checks: [{ module: 'm', conf: 'checks/m/x.conf', targets: ['a', 'z'] }]
  }
  const canonical = canonicalInventory(inventory)
  assert.ok(canonical.includes('"name":"A<B>&C"'))
  assert.ok(!canonical.includes('\\u003c'))
  assert.ok(canonical.startsWith('{"edges":'))
  assert.ok(!canonical.includes('"checks"'))
  // 数组保持声明顺序（z 在 a 之前、components 不重排），对象键排序（address、components 在 id 之前）。
  assert.ok(canonical.indexOf('"id":"z"') < canonical.indexOf('"id":"a"'))
  assert.ok(canonical.includes('"address":"192.0.2.2","components":["nut","proxmox-ve"],"id":"z"'))
  // 没有组件的节点省略 components（omitempty）。
  assert.ok(canonical.includes('{"address":"192.0.2.1","id":"a"'))

  // Go encoder 始终转义 U+2028/U+2029。
  const withSeparator = canonicalInventory({ ...inventory, sites: [{ ...inventory.sites[0], name: 'A\u2028B' }] })
  assert.ok(withSeparator.includes('"A\\u2028B"'))
})

test('示例 inventory 的 canonical digest 与登记的保护任务一致', (t) => {
  const loaded = exampleInventory()
  assert.equal(loaded.version, GOLDEN_EXAMPLE_VERSION)
  assert.equal(loaded.digest, `sha256:${GOLDEN_EXAMPLE_VERSION.split('sha256-')[1]}`)
  assert.match(loaded.digest, /^sha256:[0-9a-f]{64}$/)
  assert.match(loaded.version, /^inventory-v3-sha256-[0-9a-f]{64}$/)
  assert.equal(new Set(loaded.inventory.checks.flatMap((binding) => binding.targets)).size, 17)
  assert.equal(loaded.inventory.checks.length, 11)
  assert.equal(canonicalInventory(loaded.inventory), loaded.canonical)
  const parsed = JSON.parse(loaded.canonical)
  assert.equal(parsed.schemaVersion, 3)
  assert.equal(parsed.checks, undefined)
  assert.equal(parsed.protectionJobs.length, 16)
  assert.equal(parsed.protectionJobs.filter(job => job.category === 'backup').length, 12)
  // Go 结构体 omitempty：空的 services/relations 不会出现，这里示例有值。
  assert.ok(Array.isArray(parsed.services))
  // 要求 conf 一致的完整加载路径与文本解析得到同一份 canonical。
  const workspace = loadInventory(exampleWorkspace(t))
  assert.equal(workspace.canonical, loaded.canonical)
  assert.equal(workspace.version, loaded.version)
})

test('示例 inventory 保持运行拓扑、selector 与绑定', () => {
  const { inventory } = exampleInventory()
  const members = {
    'k3s-node-1': '203.0.113.11:9100',
    'k3s-node-2': '203.0.113.12:9100',
    'k3s-node-3': '203.0.113.13:9100'
  }
  const clusterMembers = new Set()
  const dependencies = new Map()
  for (const edge of inventory.edges) {
    if (edge.from === 'k3s' && edge.kind === 'cluster-member') clusterMembers.add(edge.to)
    if (members[edge.to] && edge.from === 'k3s-gw' && edge.kind === 'virtual') {
      assert.fail(`K3S member ${edge.to} must not be an experimental-gateway virtual guest`)
    }
    dependencies.set(`${edge.kind}:${edge.from}:${edge.to}`, edge.label)
  }
  assert.equal(clusterMembers.size, Object.keys(members).length)
  for (const [id, instance] of Object.entries(members)) {
    assert.ok(clusterMembers.has(id), `missing cluster-member edge for ${id}`)
    const node = inventory.nodes.find((candidate) => candidate.id === id)
    assert.ok(node?.observability, `K3S member ${id} has no observability mapping`)
    const selectors = node.observability.prometheus.selectors
    for (const wanted of [
      { job: 'node-exporter', instance },
      { job: 'kube-state-metrics', node: id },
      { job: 'scrutiny-external-api', host_id: id }
    ]) {
      assert.ok(
        selectors.some((selector) => JSON.stringify(selector) === JSON.stringify(wanted)),
        `K3S member ${id} missing selector ${JSON.stringify(wanted)}`
      )
    }
  }
  assert.equal(dependencies.get('ingress:k3s-gw:k3s-node-2'), 'DNAT 80/443')
  assert.equal(dependencies.get('storage:k3s:k3s-node-3'), 'NFS PVC')

  const hass = inventory.checks.find((binding) => binding.module === 'home-assistant')
  assert.deepEqual(hass?.targets, ['lab-hass', 'edge-hass'])
  const ups = inventory.checks.find((binding) => binding.module === 'nut')
  assert.deepEqual(ups?.targets, ['lab-pve'])
})

test('modulesForTarget 按注册表组件顺序返回模块', () => {
  const { inventory } = exampleInventory()
  assert.deepEqual(modulesForTarget(inventory, 'lab-pve'), ['proxmox-ve', 'nut'])
  assert.deepEqual(modulesForTarget(inventory, 'k3s-node-3'), ['kubernetes'])
  // argocd、reflector 没有巡检设置，k3s 只绑定 kubernetes。
  assert.deepEqual(modulesForTarget(inventory, 'k3s'), ['kubernetes'])
  assert.deepEqual(modulesForTarget(inventory, 'lab-hass'), ['home-assistant'])
  assert.deepEqual(modulesForTarget(inventory, 'smart'), ['scrutiny'])
  // 没有组件的节点不是任何巡检目标。
  assert.deepEqual(modulesForTarget(inventory, 'lab-desktop'), [])
  assert.deepEqual(modulesForTarget(inventory, 'not-registered'), [])
})

test('巡检绑定由组件推导：组件按注册表顺序，目标按出现顺序，没有目标的组件不产生绑定', (t) => {
  const root = componentRepo(t, ['openwrt', 'proxmox-ve', 'fnos', 'scrutiny', 'nut'])
  const endpoint = (host) => [{ protocol: 'https', host, port: 443 }]
  const document = {
    schemaVersion: 3,
    sites: [{ id: 'home', name: 'Home' }],
    // services 写在 nodes 之前也不影响推导：先 nodes 后 services，各自按出现顺序。
    services: [
      { id: 'smart-b', name: 'Smart B', runsOn: 'nas', components: ['scrutiny'], endpoints: endpoint('smart-b.example.com') },
      { id: 'plain', name: 'Plain', runsOn: 'nas' },
      { id: 'smart-a', name: 'Smart A', runsOn: 'nas', components: ['scrutiny'], endpoints: endpoint('smart-a.example.com') }
    ],
    nodes: [
      // 节点内的组件顺序（主组件在前）不改变巡检模块的执行顺序。
      { id: 'pve-b', name: 'PVE B', site: 'home', address: '192.0.2.12', components: ['nut', 'proxmox-ve'] },
      { id: 'router', name: 'Router', site: 'home', address: '192.0.2.1', components: ['openwrt'] },
      { id: 'pve-a', name: 'PVE A', site: 'home', address: '192.0.2.11', components: ['proxmox-ve'] },
      { id: 'nas', name: 'NAS', site: 'home', address: '192.0.2.20', components: ['fnos'] },
      // argocd、reflector 已登记但没有巡检设置，不产生绑定，也不要求 checks/<id>/check.sh。
      { id: 'cluster', name: 'Cluster', site: 'home', address: '203.0.113.0/24', components: ['argocd', 'reflector'] },
      { id: 'desktop', name: 'Desktop', site: 'home', address: '192.0.2.40' }
    ],
    edges: []
  }
  const loaded = parseInventoryText(JSON.stringify(document), root)
  assert.deepEqual(loaded.inventory.checks, [
    { module: 'openwrt', conf: 'checks/openwrt/hosts.conf', targets: ['router'] },
    { module: 'proxmox-ve', conf: 'checks/proxmox-ve/hosts.conf', targets: ['pve-b', 'pve-a'] },
    { module: 'fnos', conf: 'checks/fnos/hosts.conf', targets: ['nas'] },
    { module: 'scrutiny', conf: 'checks/scrutiny/instances.conf', targets: ['smart-b', 'smart-a'] },
    { module: 'nut', conf: 'checks/nut/ups.conf', targets: ['pve-b'] }
  ])
  assert.equal(loaded.inventory.checks.length, 5)
  assert.equal(new Set(loaded.inventory.checks.flatMap((binding) => binding.targets)).size, 6)
  assert.deepEqual(modulesForTarget(loaded.inventory, 'pve-b'), ['proxmox-ve', 'nut'])
  assert.ok(!loaded.canonical.includes('"checks"'))

  // components 是有序列表（第一个是主组件），顺序变化进入 canonical，但推导出的绑定不变。
  const reordered = structuredClone(document)
  reordered.nodes[0].components = ['proxmox-ve', 'nut']
  const reloaded = parseInventoryText(JSON.stringify(reordered), root)
  assert.notEqual(reloaded.digest, loaded.digest)
  assert.deepEqual(reloaded.inventory.checks, loaded.inventory.checks)

  // 纯函数契约：同一组件的目标先列节点、再列服务。当前注册表没有可同时挂在两类资源上的组件，
  // 这里直接调用推导函数固定顺序，不经过 attach 校验。
  assert.deepEqual(
    inspectionBindings({
      services: [{ id: 'svc', components: ['openwrt'] }],
      nodes: [{ id: 'node-2', components: ['openwrt'] }, { id: 'node-1', components: ['openwrt'] }]
    }),
    [{ module: 'openwrt', conf: 'checks/openwrt/hosts.conf', targets: ['node-2', 'node-1', 'svc'] }]
  )
})

test('保留 edge label 与三列目标清单（移植 Go 用例）', () => {
  const root = tempRepo({
    'inventory.yaml': `schemaVersion: 3
sites:
  - { id: home, name: Home, cidrs: [192.0.2.0/24] }
nodes:
  - { id: router, name: Router, site: home, address: 192.0.2.1, x: 0, y: 0 }
  - id: ap-one
    name: AP
    site: home
    address: 192.0.2.2
    components: [tplink]
    x: 1
    y: 1
    observability:
      loki:
        selectors:
          - { host: ap-one }
edges:
  - { from: router, to: ap-one, kind: lan, label: 2.5GbE }
`,
    'checks/tplink/hosts.conf': 'ap-one\tAP one\t192.0.2.2\n',
    'checks/tplink/check.sh': { body: '#!/bin/sh\nexit 0\n', mode: 0o755 }
  })
  const { inventory } = loadInventory(root)
  assert.equal(inventory.edges.length, 1)
  assert.equal(inventory.edges[0].label, '2.5GbE')
  assert.deepEqual(inventory.checks, [{ module: 'tplink', conf: 'checks/tplink/hosts.conf', targets: ['ap-one'] }])
  assert.deepEqual(inventory.nodes[1].observability.prometheus.selectors, [])
  assert.deepEqual(inventory.nodes[1].observability.loki.selectors, [{ host: 'ap-one' }])
})

test('validateSnapshot 忽略 conf 漂移并补全缺失 selector', () => {
  const root = openwrtRepo(FIXTURE_INVENTORY)
  const loaded = loadInventory(root)
  writeFiles(root, { 'checks/openwrt/hosts.conf': 'other\tOther\n' })

  // canonical 不含巡检绑定，恢复时按组件重新推导。
  const restored = validateSnapshot(root, JSON.parse(loaded.canonical))
  assert.equal(canonicalInventory(restored), loaded.canonical)
  assert.deepEqual(restored.checks, FIXTURE_BINDINGS)

  const partial = JSON.parse(loaded.canonical)
  partial.nodes[0].observability = { prometheus: {}, loki: { selectors: null } }
  const normalized = validateSnapshot(root, partial)
  assert.deepEqual(normalized.nodes[0].observability.prometheus.selectors, [])
  assert.deepEqual(normalized.nodes[0].observability.loki.selectors, [])

  assert.throws(
    () => validateSnapshot(root, { ...JSON.parse(loaded.canonical), schemaVersion: 2 }),
    (error) => error instanceof InventoryError && /schemaVersion 必须为 3（当前 2）/.test(error.message)
  )
})

test('validateSnapshot 仍要求模块脚本存在且可执行', () => {
  const root = openwrtRepo(FIXTURE_INVENTORY)
  const loaded = loadInventory(root)
  fs.chmodSync(path.join(root, 'checks/openwrt/check.sh'), 0o644)
  assert.throws(() => validateSnapshot(root, loaded.inventory), /可执行文件/)
  fs.rmSync(path.join(root, 'checks/openwrt/check.sh'))
  assert.throws(() => validateSnapshot(root, loaded.inventory), InventoryError)
})

test('loadInventory 缺少 inventory 文件时报 IO 错误', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nestwatch-inventory-'))
  assert.throws(
    () => loadInventory(root),
    (error) => error instanceof InventoryError && error.code === 'inventory_io'
  )
})

test('validateRunRequest 语义与 Go ValidateRequest 一致', () => {
  const { inventory } = exampleInventory()
  assert.doesNotThrow(() => validateRunRequest({}, inventory))
  assert.doesNotThrow(() => validateRunRequest({ module: null, target: null }, inventory))
  assert.doesNotThrow(() => validateRunRequest({ module: 'nginx' }, inventory))
  assert.doesNotThrow(() => validateRunRequest({ module: 'nginx', target: 'lab-proxy' }, inventory))

  const invalidRequest = (request) =>
    assert.throws(
      () => validateRunRequest(request, inventory),
      (error) => error instanceof InventoryError && error.code === 'invalid_run_request'
    )
  invalidRequest({ target: 'lab-proxy' })
  invalidRequest({ module: 'unknown' })
  invalidRequest({ module: ' nginx' })
  invalidRequest({ module: 'nginx ' })
  invalidRequest({ module: 'nginx', target: 'lab-hass' })
})

test('loadInventory 拒绝无效 inventory', async (t) => {
  const protectionJob = (overrides) => ({
    jobId: 'job-1', provider: 'p', category: 'backup', name: 'n', source: 'router', target: 't',
    timezone: 'Asia/Shanghai', schedule: '1h', included: [], excluded: [], ...overrides
  })
  // 每条用例同时断言错误消息，证明拒绝来自对应规则，而不是其它更早的校验。
  const cases = [
    ['schemaVersion 不是 3', () => mutateBase((value) => { value.schemaVersion = 2 }), /schemaVersion 必须为 3（当前 2）；本版本不兼容旧格式/],
    ['缺少 schemaVersion', () => mutateBase((value) => { delete value.schemaVersion }), /schemaVersion 必须为 3（当前 null）/],
    ['没有 sites', () => mutateBase((value) => { value.sites = [] }), /inventory\.yaml 格式无效/],
    ['没有 nodes', () => mutateBase((value) => { value.nodes = [] }), /inventory\.yaml 格式无效/],
    ['没有声明可巡检组件', () => mutateBase((value) => { delete value.nodes[1].components }), /inventory 中没有节点或服务声明可巡检的组件/],
    [
      '只声明没有巡检设置的组件',
      () => mutateBase((value) => { value.nodes[1].components = ['argocd'] }),
      /inventory 中没有节点或服务声明可巡检的组件/
    ],
    ['重复 site', () => mutateBase((value) => { value.sites.push({ ...value.sites[0] }) }), /重复的 site：home/],
    ['重复 node', () => mutateBase((value) => { value.nodes.push({ ...value.nodes[0] }) }), /重复的 node：router/],
    ['node 引用未知 site', () => mutateBase((value) => { value.nodes[0].site = 'unknown' }), /node router 引用了未知 site unknown/],
    ['node 声明未登记组件', () => mutateBase((value) => { value.nodes[1].components = ['TP-Link'] }), /node ap 声明了未登记的组件 TP-Link/],
    ['node 重复声明组件', () => mutateBase((value) => { value.nodes[1].components = ['tplink', 'tplink'] }), /node ap 重复声明组件 tplink/],
    [
      'service 专属组件写在节点上',
      () => mutateBase((value) => { value.nodes[0].components = ['scrutiny'] }),
      /组件 scrutiny 不能声明在节点上（node router）/
    ],
    [
      'node 专属组件写在服务上',
      () => mutateBase((value) => { value.services = [{ id: 'svc', name: 'Svc', runsOn: 'router', components: ['tplink'] }] }),
      /组件 tplink 不能声明在服务上（service svc）/
    ],
    [
      'service 声明未登记组件',
      () => mutateBase((value) => { value.services = [{ id: 'svc', name: 'Svc', runsOn: 'router', components: ['future-component'] }] }),
      /service svc 声明了未登记的组件 future-component/
    ],
    [
      'service 重复声明组件',
      () => mutateBase((value) => { value.services = [{ id: 'svc', name: 'Svc', runsOn: 'router', components: ['scrutiny', 'scrutiny'] }] }),
      /service svc 重复声明组件 scrutiny/
    ],
    [
      'v2 的 checks 分区',
      () => mutateBase((value) => { value.checks = [{ module: 'tplink', conf: 'checks/tplink/hosts.conf', targets: ['ap'] }] }),
      /inventory 含未知字段 "checks"/
    ],
    [
      'v2 的 services[].kind',
      () => mutateBase((value) => { value.services = [{ id: 'svc', name: 'Svc', kind: 'web', runsOn: 'router' }] }),
      /inventory\.services\[0\] 含未知字段 "kind"/
    ],
    [
      'edge 引用未知 node',
      () => mutateBase((value) => { value.edges.push({ from: 'router', to: 'ghost', kind: 'lan' }) }),
      /edge 引用了未知 node ghost/
    ],
    ['edge 缺少 kind', () => mutateBase((value) => { delete value.edges[0].kind }), /edge 的 kind 必填/],
    [
      'relation 引用未知资源',
      () => mutateBase((value) => { value.relations = [{ from: 'router', to: 'ghost', kind: 'link' }] }),
      /relation 引用了未知资源 ghost/
    ],
    [
      'relation 缺少 kind',
      () => mutateBase((value) => { value.relations = [{ from: 'router', to: 'ap' }] }),
      /relation 的 from、to 与 kind 必填/
    ],
    [
      'service 引用未知 node',
      () => mutateBase((value) => { value.services = [{ id: 'svc', name: 'Svc', runsOn: 'ghost' }] }),
      /service svc 引用了未知 node ghost/
    ],
    [
      'service endpoint 无效',
      () =>
        mutateBase((value) => {
          value.services = [{ id: 'svc', name: 'Svc', runsOn: 'router', endpoints: [{ protocol: 'http', host: 'h', port: 0 }] }]
        }),
      /service svc 的 endpoint 无效/
    ],
    [
      'service 与 node id 冲突',
      () => mutateBase((value) => { value.services = [{ id: 'router', name: 'Svc', runsOn: 'ap' }] }),
      /重复的资源：router/
    ],
    [
      'selector 标签非法',
      () =>
        mutateBase((value) => {
          value.nodes[1].observability = { prometheus: { selectors: [{ 'bad.label': 'x' }] }, loki: { selectors: [] } }
        }),
      /selector 含非法标签 "bad\.label"/
    ],
    [
      'selector 为空',
      () =>
        mutateBase((value) => {
          value.nodes[1].observability = { prometheus: { selectors: [{}] }, loki: { selectors: [] } }
        }),
      /node ap 的 prometheus selector 不能为空/
    ],
    [
      'selector 重复',
      () =>
        mutateBase((value) => {
          value.nodes[1].observability = {
            prometheus: { selectors: [{ host: 'ap' }, { host: 'ap' }] },
            loki: { selectors: [] }
          }
        }),
      /node ap 的 prometheus selector 重复/
    ],
    [
      'selector 值为空',
      () =>
        mutateBase((value) => {
          value.nodes[1].observability = { prometheus: { selectors: [{ host: '  ' }] }, loki: { selectors: [] } }
        }),
      /selector 的 host 值为空/
    ],
    [
      'protection job id 非法',
      () => mutateBase((value) => { value.protectionJobs = [protectionJob({ jobId: 'Bad' })] }),
      /protection job id 非法：Bad/
    ],
    [
      'protection job 分类非法',
      () => mutateBase((value) => { value.protectionJobs = [protectionJob({ category: 'archive' })] }),
      /protection job job-1 定义不完整/
    ],
    [
      'protection job timezone 非法',
      () => mutateBase((value) => { value.protectionJobs = [protectionJob({ timezone: 'Mars/Olympus' })] }),
      /protection job job-1 的 timezone 无效/
    ],
    [
      'protection job rpoSeconds 非正数',
      () => mutateBase((value) => { value.protectionJobs = [protectionJob({ rpoSeconds: 0 })] }),
      /protection job job-1 的 rpoSeconds 必须为正数/
    ],
    [
      'protection job 覆盖对象重复',
      () =>
        mutateBase((value) => {
          value.protectionJobs = [protectionJob({ included: [{ id: 'x', kind: 'vm', name: 'X' }], excluded: [{ id: 'x', kind: 'vm', name: 'X' }] })]
        }),
      /protection job job-1 的覆盖对象 x 重复/
    ],
    [
      'protection job provider 未登记',
      () => mutateBase((value) => { value.protectionJobs = [protectionJob({})] }),
      /protection job job-1 provider p 未登记/
    ]
  ]

  for (const [name, build, pattern] of cases) {
    await t.test(`拒绝：${name}`, () => {
      const root = repoWithInventory(build())
      assert.throws(
        () => loadInventory(root),
        (error) => {
          assert.ok(error instanceof InventoryError, `期望 InventoryError，实际 ${error}`)
          assert.equal(error.code, 'inventory_invalid')
          assert.match(error.message, pattern)
          return true
        }
      )
    })
  }

  /** 仓库外的目录：用于构造逃出仓库的符号链接。 */
  const outsideDir = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nestwatch-inventory-outside-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    return dir
  }
  const filesystemCases = [
    [
      'conf 文件缺失',
      () => repoWithInventory(BASE_INVENTORY, {}, ['checks/tplink/hosts.conf']),
      /路径不存在：checks\/tplink\/hosts\.conf/
    ],
    [
      'conf 与推导目标不一致',
      () => repoWithInventory(BASE_INVENTORY, { 'checks/tplink/hosts.conf': 'other\tOther\n' }),
      /组件 tplink 的目标与 checks\/tplink\/hosts\.conf 不一致/
    ],
    [
      // conf 路径由注册表固定为 checks/<组件>/<文件名>；仍要求它解析符号链接后留在仓库内。
      'conf 是指向仓库外的符号链接',
      () => {
        const outside = outsideDir()
        fs.writeFileSync(path.join(outside, 'hosts.conf'), 'ap\tAP\n')
        const root = repoWithInventory(BASE_INVENTORY, {}, ['checks/tplink/hosts.conf'])
        fs.symlinkSync(path.join(outside, 'hosts.conf'), path.join(root, 'checks/tplink/hosts.conf'))
        return root
      },
      /路径逃出仓库：checks\/tplink\/hosts\.conf/
    ],
    [
      '组件目录是指向仓库外的符号链接',
      () => {
        const outside = outsideDir()
        writeFiles(outside, {
          'hosts.conf': 'ap\tAP\n',
          'check.sh': { body: '#!/bin/sh\nexit 0\n', mode: 0o755 }
        })
        const root = repoWithInventory(BASE_INVENTORY, {}, ['checks/tplink/hosts.conf', 'checks/tplink/check.sh'])
        fs.mkdirSync(path.join(root, 'checks'))
        fs.symlinkSync(outside, path.join(root, 'checks/tplink'), 'dir')
        return root
      },
      /路径逃出仓库/
    ],
    [
      '模块脚本缺失',
      () => repoWithInventory(BASE_INVENTORY, {}, ['checks/tplink/check.sh']),
      /路径不存在：checks\/tplink\/check\.sh/
    ],
    [
      '模块脚本不可执行',
      () =>
        repoWithInventory(BASE_INVENTORY, {
          'checks/tplink/check.sh': { body: '#!/bin/sh\nexit 0\n', mode: 0o644 }
        }),
      /组件 tplink 的脚本不是可执行文件/
    ]
  ]
  for (const [name, build, pattern] of filesystemCases) {
    await t.test(`拒绝：${name}`, () => {
      const root = build()
      assert.throws(() => loadInventory(root), (error) => {
        assert.ok(error instanceof InventoryError, `期望 InventoryError，实际 ${error}`)
        assert.match(error.message, pattern)
        return true
      })
    })
  }
})
test('YAML 解析严格性：未知字段、重复键与类型错误都被拒绝', async (t) => {
  await t.test('顶层未知字段', () => {
    const root = repoWithInventory(`${FIXTURE_INVENTORY}\nunknownField: 1\n`)
    assert.throws(() => loadInventory(root), /inventory 含未知字段 "unknownField"/)
  })
  await t.test('嵌套未知字段', () => {
    const root = repoWithInventory(
      `${FIXTURE_INVENTORY.replace('    x: 1\n', '    x: 1\n    weight: 3\n')}`
    )
    assert.throws(() => loadInventory(root), /inventory\.nodes\[0\] 含未知字段 "weight"/)
  })
  await t.test('重复键', () => {
    const root = repoWithInventory(`${FIXTURE_INVENTORY}\nschemaVersion: 3\n`)
    assert.throws(
      () => loadInventory(root),
      (error) => error instanceof InventoryError && error.code === 'inventory_parse'
    )
  })
  await t.test('字段类型错误', () => {
    const root = repoWithInventory(`${FIXTURE_INVENTORY.replace('    x: 1\n', "    x: 'one'\n")}`)
    assert.throws(() => loadInventory(root), /必须是整数/)
  })
  await t.test('components 不是字符串数组', () => {
    const scalar = repoWithInventory(FIXTURE_INVENTORY.replace('components: [openwrt]', 'components: openwrt'))
    assert.throws(() => loadInventory(scalar), /inventory\.nodes\[0\]\.components 必须是数组/)
    const nested = repoWithInventory(FIXTURE_INVENTORY.replace('components: [openwrt]', 'components: [{ id: openwrt }]'))
    assert.throws(() => loadInventory(nested), /inventory\.nodes\[0\]\.components\[0\] 必须是字符串/)
  })
  await t.test('顶层不是映射', () => {
    const root = repoWithInventory('- one\n- two\n')
    assert.throws(
      () => loadInventory(root),
      (error) => error instanceof InventoryError && error.code === 'inventory_parse'
    )
  })
})

test('v2 文档在解码字段前按版本拒绝，错误提示 schemaVersion 必须为 3', (t) => {
  const root = componentRepo(t, ['openwrt'])
  const expectVersionError = (current) =>
    (error) => {
      assert.ok(error instanceof InventoryError, `期望 InventoryError，实际 ${error}`)
      assert.equal(error.code, 'inventory_invalid')
      assert.equal(error.message, `inventory 的 schemaVersion 必须为 3（当前 ${current}）；本版本不兼容旧格式`)
      return true
    }
  // 带 checks 与 services[].kind 的 v2 文档报版本错误，而不是逐个报未知字段。
  assert.throws(() => parseInventoryText(V2_INVENTORY, root), expectVersionError('2'))
  fs.writeFileSync(path.join(root, 'inventory.yaml'), V2_INVENTORY)
  assert.throws(() => loadInventory(root), expectVersionError('2'))
  // 版本必须是整数 3，字符串 "3" 也拒绝。
  const quoted = FIXTURE_INVENTORY.replace('schemaVersion: 3', 'schemaVersion: "3"')
  assert.throws(() => parseInventoryText(quoted, root), expectVersionError('"3"'))
})

test('保护任务的 source 必须是声明了 provider 所需组件、且没有 access 覆盖的节点', async (t) => {
  const root = componentRepo(t, ['openwrt', 'proxmox-ve', 'kubernetes', 'scrutiny'])
  const base = {
    schemaVersion: 3,
    sites: [{ id: 'home', name: 'Home' }],
    nodes: [
      { id: 'router', name: 'Router', site: 'home', address: '192.0.2.1', components: ['openwrt'] },
      { id: 'pve', name: 'PVE', site: 'home', address: '192.0.2.10', components: ['proxmox-ve'] },
      {
        id: 'pve-alias',
        name: 'PVE via alias',
        site: 'home',
        address: '192.0.2.11',
        components: ['proxmox-ve'],
        access: { kind: 'ssh_alias', value: 'pve-admin' }
      },
      { id: 'k3s', name: 'K3s', site: 'home', address: '203.0.113.0/24', components: ['kubernetes'] },
      // 没有组件的普通主机：只能作为 source 不限组件的 provider（scrutiny 遥测）的来源。
      { id: 'nas', name: 'NAS', site: 'home', address: '192.0.2.20' }
    ],
    edges: [],
    services: [
      { id: 'smart', name: 'Scrutiny', runsOn: 'k3s', components: ['scrutiny'], endpoints: [{ protocol: 'https', host: 'smart.example.com', port: 443 }] },
      { id: 'web', name: 'Web', runsOn: 'router' }
    ]
  }
  const pbs = (overrides = {}) => ({
    jobId: 'pbs', provider: 'proxmox-pbs', category: 'backup', name: 'PBS', source: 'pve', target: 'pbs',
    timezone: 'UTC', schedule: '02:00', included: [{ id: '100', kind: 'vm', name: 'VM 100' }], excluded: [], ...overrides
  })
  const scrutinyBackup = (overrides = {}) => ({
    jobId: 'scrutiny-backup', provider: 'scrutiny-backup', category: 'backup', name: 'Scrutiny 备份', source: 'k3s',
    target: 'PVC', timezone: 'UTC', schedule: '03:15', params: { namespace: 'scrutiny', cronJob: 'scrutiny-backup' },
    included: [{ id: 'scrutiny-db', kind: 'database', name: 'Scrutiny 数据库' }], excluded: [], ...overrides
  })
  const telemetry = (overrides = {}) => ({
    jobId: 'nas-scrutiny', provider: 'scrutiny', category: 'telemetry', name: 'SMART 上传', source: 'nas',
    target: 'smart', timezone: 'UTC', schedule: '15m', included: [{ id: 'host:nas', kind: 'host', name: 'NAS 硬盘' }],
    excluded: [], ...overrides
  })
  const parse = (...jobs) => parseInventoryText(JSON.stringify({ ...base, protectionJobs: jobs }), root)

  await t.test('接受：source 声明了 provider 所属组件或规则指定的组件', () => {
    const loaded = parse(
      pbs(),
      // scrutiny-backup 属于 scrutiny 组件，但来源是集群的 kubectl context，规则要求 kubernetes。
      scrutinyBackup(),
      // scrutiny 遥测不限制 source 组件；硬盘 id 与 host:<id> 两种登记方式都接受。
      telemetry({ included: [{ id: 'host:nas', kind: 'host', name: 'NAS 硬盘' }, { id: 'disk-0001', kind: 'disk', name: 'sda' }] })
    )
    assert.deepEqual(loaded.inventory.protectionJobs.map((job) => job.jobId), ['pbs', 'scrutiny-backup', 'nas-scrutiny'])
  })

  const rejected = [
    ['source 没有声明 provider 所属组件', () => parse(pbs({ source: 'router' })), /protection job pbs 的 source router 没有声明组件 proxmox-ve/],
    ['source 是服务', () => parse(pbs({ source: 'web' })), /protection job pbs 的 source web 不是已登记的节点/],
    ['source 未登记', () => parse(pbs({ source: 'ghost' })), /protection job pbs 的 source ghost 不是已登记的节点/],
    [
      'source 节点使用 access 覆盖',
      () => parse(pbs({ source: 'pve-alias' })),
      /protection job pbs 的 source 节点 pve-alias 使用了 access 覆盖，来源身份不明确/
    ],
    [
      'scrutiny-backup 的 source 只声明了其它组件',
      () => parse(scrutinyBackup({ source: 'pve' })),
      /protection job scrutiny-backup 的 source pve 没有声明组件 kubernetes/
    ],
    [
      'scrutiny 遥测的 target 是没有 scrutiny 组件的服务',
      () => parse(telemetry({ target: 'web' })),
      /protection job nas-scrutiny 的 target web 必须是声明了组件 scrutiny 的服务/
    ],
    [
      'scrutiny 遥测的 target 是节点',
      () => parse(telemetry({ target: 'k3s' })),
      /protection job nas-scrutiny 的 target k3s 必须是声明了组件 scrutiny 的服务/
    ],
    ['scrutiny 遥测没有登记覆盖对象', () => parse(telemetry({ included: [] })), /protection job nas-scrutiny 缺少覆盖对象/],
    [
      'scrutiny 遥测的覆盖对象 id 格式非法',
      () => parse(telemetry({ included: [{ id: '-sda', kind: 'disk', name: '选项形式的 id' }] })),
      /protection job nas-scrutiny 覆盖对象 -sda 的 id 格式不符合 scrutiny/
    ]
  ]
  for (const [name, run, pattern] of rejected) {
    await t.test(`拒绝：${name}`, () => {
      assert.throws(run, (error) => {
        assert.ok(error instanceof InventoryError, `期望 InventoryError，实际 ${error}`)
        assert.equal(error.code, 'inventory_invalid')
        assert.match(error.message, pattern)
        return true
      })
    })
  }
})
