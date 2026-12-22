/**
 * inventory.ts 的回归测试：canonical-json-v1、校验语义与目标派生。
 *
 * fixture 沿用 Go 基线的结构与编码规则，地址换成 RFC 5737 文档网段，golden
 * version 为该 canonical 字节的 sha256。仓库只提交虚构的 inventory.example.yaml，
 * 示例摘要由 canonical 输出独立核对，更新示例后同时检查保护任务数量、类别和目标清单。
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
  '{"checks":[{"conf":"checks/openwrt/hosts.conf","module":"openwrt","targets":["target"]}],' +
  '"edges":[],"nodes":[{"address":"192.0.2.1","id":"target","name":"Target","observability":' +
  '{"loki":{"selectors":[]},"prometheus":{"selectors":[{"instance":"target","job":"node"}]}},' +
  '"site":"home","x":1,"y":2}],"schemaVersion":2,"sites":[{"cidrs":["192.0.2.0/24",' +
  '"198.51.100.0/24"],"id":"home","name":"Home"}]}'
const GOLDEN_FIXTURE_VERSION = 'inventory-v2-sha256-b4cec7a3ab85ce60b6dfc74c415e79eb3da68f7445aa23c60de66f4f5c7930a8'
const GOLDEN_EXAMPLE_VERSION = 'inventory-v2-sha256-1967c1406a82413e9cd0e4f98de1f313d4fe31db5d925125ff8cb0b440ea3695'

const FIXTURE_INVENTORY = `
schemaVersion: 2
sites:
  - id: home
    name: Home
    cidrs: [192.0.2.0/24, 198.51.100.0/24]
nodes:
  - id: target
    name: Target
    site: home
    address: 192.0.2.1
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
checks:
  - module: openwrt
    conf: checks/openwrt/hosts.conf
    targets: [target]
protectionJobs: []
`

// 与 fixture 等价但 YAML 布局、键顺序、map 顺序都不同。
const EQUIVALENT_FIXTURE_INVENTORY = `
# YAML layout and map order are intentionally different.
checks:
  - targets:
      - target
    conf: checks/openwrt/hosts.conf
    module: openwrt
relations: []
services: []
edges: []
nodes:
  - y: 2
    x: 1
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
schemaVersion: 2
protectionJobs: []
`

const BASE_INVENTORY = {
  schemaVersion: 2,
  sites: [{ id: 'home', name: 'Home', cidrs: ['192.0.2.0/24'] }],
  nodes: [
    { id: 'router', name: 'Router', site: 'home', address: '192.0.2.1', x: 0, y: 0 },
    { id: 'ap', name: 'AP', site: 'home', address: '192.0.2.2', x: 1, y: 1 }
  ],
  edges: [{ from: 'router', to: 'ap', kind: 'lan' }],
  checks: [{ module: 'tplink', conf: 'checks/tplink/hosts.conf', targets: ['ap'] }]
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

test('canonicalInventory 复现 Go canonical-json-v1 的 fixture golden', () => {
  const root = openwrtRepo(FIXTURE_INVENTORY)
  const loaded = loadInventory(root)

  assert.equal(loaded.canonical, GOLDEN_FIXTURE_CANONICAL)
  assert.equal(loaded.version, GOLDEN_FIXTURE_VERSION)
  assert.equal(loaded.digest, `sha256:${GOLDEN_FIXTURE_VERSION.split('sha256-')[1]}`)
  assert.equal(loaded.targetCount, 1)
  assert.equal(loaded.moduleCount, 1)
  assert.equal(canonicalInventory(loaded.inventory), loaded.canonical)

  // 与 Go 测试一致：YAML 格式与 map 键顺序不影响 canonical。
  writeFiles(root, { 'inventory.yaml': EQUIVALENT_FIXTURE_INVENTORY })
  assert.equal(loadInventory(root).canonical, GOLDEN_FIXTURE_CANONICAL)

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
    schemaVersion: 2,
    sites: [{ id: 's', name: 'A<B>&C', cidrs: ['192.0.2.0/24'] }],
    nodes: [
      { id: 'z', name: 'Z', site: 's', address: '192.0.2.2', x: 0, y: 0 },
      { id: 'a', name: 'A', site: 's', address: '192.0.2.1', x: 0, y: 0 }
    ],
    edges: [],
    checks: [{ module: 'm', conf: 'checks/m/x.conf', targets: ['a', 'z'] }]
  }
  const canonical = canonicalInventory(inventory)
  assert.ok(canonical.includes('"name":"A<B>&C"'))
  assert.ok(!canonical.includes('\\u003c'))
  assert.ok(canonical.startsWith('{"checks":'))
  // 数组保持声明顺序（z 在 a 之前），对象键排序（address 在 id 之前）。
  assert.ok(canonical.indexOf('"id":"z"') < canonical.indexOf('"id":"a"'))
  assert.ok(canonical.indexOf('"address":"192.0.2.2"') < canonical.indexOf('"id":"z"'))

  // Go encoder 始终转义 U+2028/U+2029。
  const withSeparator = canonicalInventory({ ...inventory, sites: [{ ...inventory.sites[0], name: 'A\u2028B' }] })
  assert.ok(withSeparator.includes('"A\\u2028B"'))
})

test('示例 inventory 的 canonical digest 与登记的保护任务一致', (t) => {
  const loaded = exampleInventory()
  assert.equal(loaded.version, GOLDEN_EXAMPLE_VERSION)
  assert.equal(loaded.digest, `sha256:${GOLDEN_EXAMPLE_VERSION.split('sha256-')[1]}`)
  assert.match(loaded.digest, /^sha256:[0-9a-f]{64}$/)
  assert.match(loaded.version, /^inventory-v2-sha256-[0-9a-f]{64}$/)
  assert.equal(loaded.targetCount, 17)
  assert.equal(loaded.moduleCount, 11)
  assert.equal(canonicalInventory(loaded.inventory), loaded.canonical)
  const parsed = JSON.parse(loaded.canonical)
  assert.equal(parsed.schemaVersion, 2)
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

test('modulesForTarget 按 checks 声明顺序返回模块', () => {
  const { inventory } = exampleInventory()
  assert.deepEqual(modulesForTarget(inventory, 'lab-pve'), ['proxmox-ve', 'nut'])
  assert.deepEqual(modulesForTarget(inventory, 'k3s-node-3'), ['kubernetes'])
  assert.deepEqual(modulesForTarget(inventory, 'lab-hass'), ['home-assistant'])
  assert.deepEqual(modulesForTarget(inventory, 'not-registered'), [])
})

test('保留 edge label 与三列目标清单（移植 Go 用例）', () => {
  const root = tempRepo({
    'inventory.yaml': `schemaVersion: 2
sites:
  - { id: home, name: Home, cidrs: [192.0.2.0/24] }
nodes:
  - { id: router, name: Router, site: home, address: 192.0.2.1, x: 0, y: 0 }
  - id: ap-one
    name: AP
    site: home
    address: 192.0.2.2
    x: 1
    y: 1
    observability:
      loki:
        selectors:
          - { host: ap-one }
edges:
  - { from: router, to: ap-one, kind: lan, label: 2.5GbE }
checks:
  - { module: tplink, conf: checks/tplink/hosts.conf, targets: [ap-one] }
`,
    'checks/tplink/hosts.conf': 'ap-one\tAP one\t192.0.2.2\n',
    'checks/tplink/check.sh': { body: '#!/bin/sh\nexit 0\n', mode: 0o755 }
  })
  const { inventory } = loadInventory(root)
  assert.equal(inventory.edges.length, 1)
  assert.equal(inventory.edges[0].label, '2.5GbE')
  assert.deepEqual(inventory.checks[0].targets, ['ap-one'])
  assert.deepEqual(inventory.nodes[1].observability.prometheus.selectors, [])
  assert.deepEqual(inventory.nodes[1].observability.loki.selectors, [{ host: 'ap-one' }])
})

test('validateSnapshot 忽略 conf 漂移并补全缺失 selector', () => {
  const root = openwrtRepo(FIXTURE_INVENTORY)
  const loaded = loadInventory(root)
  writeFiles(root, { 'checks/openwrt/hosts.conf': 'other\tOther\n' })

  const restored = validateSnapshot(root, JSON.parse(loaded.canonical))
  assert.equal(canonicalInventory(restored), loaded.canonical)

  const partial = JSON.parse(loaded.canonical)
  partial.nodes[0].observability = { prometheus: {}, loki: { selectors: null } }
  const normalized = validateSnapshot(root, partial)
  assert.deepEqual(normalized.nodes[0].observability.prometheus.selectors, [])
  assert.deepEqual(normalized.nodes[0].observability.loki.selectors, [])

  assert.throws(() => validateSnapshot(root, { ...JSON.parse(loaded.canonical), schemaVersion: 1 }), InventoryError)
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
  const cases = [
    ['schemaVersion 不是 2', () => mutateBase((value) => { value.schemaVersion = 1 })],
    ['没有 sites', () => mutateBase((value) => { value.sites = [] })],
    ['没有 nodes', () => mutateBase((value) => { value.nodes = [] })],
    ['没有 checks', () => mutateBase((value) => { value.checks = [] })],
    ['重复 site', () => mutateBase((value) => { value.sites.push({ ...value.sites[0] }) })],
    ['重复 node', () => mutateBase((value) => { value.nodes.push({ ...value.nodes[0] }) })],
    ['node 引用未知 site', () => mutateBase((value) => { value.nodes[0].site = 'unknown' })],
    ['module 名称非法', () => mutateBase((value) => { value.checks[0].module = 'TP-Link' })],
    ['重复 module', () => mutateBase((value) => { value.checks.push({ ...value.checks[0] }) })],
    ['module 没有目标', () => mutateBase((value) => { value.checks[0].targets = [] })],
    ['module 引用未知目标', () => mutateBase((value) => { value.checks[0].targets = ['ghost'] })],
    [
      'edge 引用未知 node',
      () => mutateBase((value) => { value.edges.push({ from: 'router', to: 'ghost', kind: 'lan' }) })
    ],
    ['edge 缺少 kind', () => mutateBase((value) => { delete value.edges[0].kind })],
    [
      'relation 引用未知资源',
      () => mutateBase((value) => { value.relations = [{ from: 'router', to: 'ghost', kind: 'link' }] })
    ],
    ['relation 缺少 kind', () => mutateBase((value) => { value.relations = [{ from: 'router', to: 'ap' }] })],
    [
      'service 引用未知 node',
      () =>
        mutateBase((value) => {
          value.services = [{ id: 'svc', name: 'Svc', kind: 'web', runsOn: 'ghost' }]
        })
    ],
    [
      'service endpoint 无效',
      () =>
        mutateBase((value) => {
          value.services = [
            { id: 'svc', name: 'Svc', kind: 'web', runsOn: 'router', endpoints: [{ protocol: 'http', host: 'h', port: 0 }] }
          ]
        })
    ],
    [
      'service 与 node id 冲突',
      () =>
        mutateBase((value) => {
          value.services = [{ id: 'router', name: 'Svc', kind: 'web', runsOn: 'ap' }]
        })
    ],
    [
      'selector 标签非法',
      () =>
        mutateBase((value) => {
          value.nodes[1].observability = { prometheus: { selectors: [{ 'bad.label': 'x' }] }, loki: { selectors: [] } }
        })
    ],
    [
      'selector 为空',
      () =>
        mutateBase((value) => {
          value.nodes[1].observability = { prometheus: { selectors: [{}] }, loki: { selectors: [] } }
        })
    ],
    [
      'selector 重复',
      () =>
        mutateBase((value) => {
          value.nodes[1].observability = {
            prometheus: { selectors: [{ host: 'ap' }, { host: 'ap' }] },
            loki: { selectors: [] }
          }
        })
    ],
    [
      'selector 值为空',
      () =>
        mutateBase((value) => {
          value.nodes[1].observability = { prometheus: { selectors: [{ host: '  ' }] }, loki: { selectors: [] } }
        })
    ],
    [
      'protection job id 非法',
      () => mutateBase((value) => {
        value.protectionJobs = [{ jobId: 'Bad', provider: 'p', category: 'backup', name: 'n', source: 'router', target: 't', timezone: 'Asia/Shanghai', schedule: '1h', included: [], excluded: [] }]
      })
    ],
    [
      'protection job 分类非法',
      () => mutateBase((value) => {
        value.protectionJobs = [{ jobId: 'job-1', provider: 'p', category: 'archive', name: 'n', source: 'router', target: 't', timezone: 'Asia/Shanghai', schedule: '1h', included: [], excluded: [] }]
      })
    ],
    [
      'protection job timezone 非法',
      () => mutateBase((value) => {
        value.protectionJobs = [{ jobId: 'job-1', provider: 'p', category: 'backup', name: 'n', source: 'router', target: 't', timezone: 'Mars/Olympus', schedule: '1h', included: [], excluded: [] }]
      })
    ],
    [
      'protection job rpoSeconds 非正数',
      () => mutateBase((value) => {
        value.protectionJobs = [{ jobId: 'job-1', provider: 'p', category: 'backup', name: 'n', source: 'router', target: 't', timezone: 'Asia/Shanghai', schedule: '1h', rpoSeconds: 0, included: [], excluded: [] }]
      })
    ],
    [
      'protection job 覆盖对象重复',
      () => mutateBase((value) => {
        value.protectionJobs = [{ jobId: 'job-1', provider: 'p', category: 'backup', name: 'n', source: 'router', target: 't', timezone: 'Asia/Shanghai', schedule: '1h', included: [{ id: 'x', kind: 'vm', name: 'X' }], excluded: [{ id: 'x', kind: 'vm', name: 'X' }] }]
      })
    ]
  ]

  for (const [name, build] of cases) {
    await t.test(`拒绝：${name}`, () => {
      const root = repoWithInventory(build())
      assert.throws(
        () => loadInventory(root),
        (error) => error instanceof InventoryError && error.code === 'inventory_invalid'
      )
    })
  }

  const filesystemCases = [
    [
      'conf 文件缺失',
      () => repoWithInventory(BASE_INVENTORY, {}, ['checks/tplink/hosts.conf'])
    ],
    [
      'conf 与 targets 不一致',
      () => repoWithInventory(BASE_INVENTORY, { 'checks/tplink/hosts.conf': 'other\tOther\n' })
    ],
    [
      'conf 使用绝对路径',
      () => repoWithInventory(mutateBase((value) => { value.checks[0].conf = '/etc/passwd' }))
    ],
    [
      'conf 逃出仓库',
      () => repoWithInventory(mutateBase((value) => { value.checks[0].conf = '../../etc/passwd' }))
    ],
    [
      '模块脚本缺失',
      () => repoWithInventory(BASE_INVENTORY, {}, ['checks/tplink/check.sh'])
    ],
    [
      '模块脚本不可执行',
      () =>
        repoWithInventory(BASE_INVENTORY, {
          'checks/tplink/check.sh': { body: '#!/bin/sh\nexit 0\n', mode: 0o644 }
        })
    ]
  ]
  for (const [name, build] of filesystemCases) {
    await t.test(`拒绝：${name}`, () => {
      assert.throws(() => loadInventory(build()), InventoryError)
    })
  }
})

test('YAML 解析严格性：未知字段、重复键与类型错误都被拒绝', async (t) => {
  await t.test('顶层未知字段', () => {
    const root = repoWithInventory(`${FIXTURE_INVENTORY}\nunknownField: 1\n`)
    assert.throws(() => loadInventory(root), /未知字段/)
  })
  await t.test('嵌套未知字段', () => {
    const root = repoWithInventory(
      `${FIXTURE_INVENTORY.replace('    x: 1\n', '    x: 1\n    weight: 3\n')}`
    )
    assert.throws(() => loadInventory(root), /未知字段/)
  })
  await t.test('重复键', () => {
    const root = repoWithInventory(`${FIXTURE_INVENTORY}\nschemaVersion: 2\n`)
    assert.throws(
      () => loadInventory(root),
      (error) => error instanceof InventoryError && error.code === 'inventory_parse'
    )
  })
  await t.test('字段类型错误', () => {
    const root = repoWithInventory(`${FIXTURE_INVENTORY.replace('    x: 1\n', "    x: 'one'\n")}`)
    assert.throws(() => loadInventory(root), /必须是整数/)
  })
  await t.test('顶层不是映射', () => {
    const root = repoWithInventory('- one\n- two\n')
    assert.throws(
      () => loadInventory(root),
      (error) => error instanceof InventoryError && error.code === 'inventory_parse'
    )
  })
})
