import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { COMPONENTS, componentById } from '../src/registry/components.js'
import { moduleIcon, moduleLabel } from '../src/client/utils.js'
import {
  INSPECTION_COMPONENTS,
  PROVIDERS,
  componentRuntime,
  inspectionRuntime,
  providerOwner,
  providerRule
} from '../lib/registry/runtime.js'
import { protectionSources } from '../lib/registry/sources.js'
import { parseInventoryText } from '../lib/collector/inventory.js'

const packageRoot = fileURLToPath(new URL('..', import.meta.url))
const repoRoot = path.resolve(packageRoot, '../../..')
const checksDir = path.join(repoRoot, 'checks')

test('组件清单 id 唯一，字段完整，每个组件都有服务端声明', () => {
  const ids = COMPONENTS.map((entry) => entry.id)
  assert.equal(new Set(ids).size, ids.length)
  for (const entry of COMPONENTS) {
    for (const field of ['id', 'label', 'badge', 'icon']) assert.ok(typeof entry[field] === 'string' && entry[field], `${entry.id}.${field}`)
    assert.ok(['ssh', 'kubectl', 'http'].includes(entry.access), `${entry.id}.access`)
    assert.ok(Object.isFrozen(entry))
    assert.notEqual(componentRuntime(entry.id), null, `${entry.id} 缺少运行时声明`)
  }
  assert.equal(componentById('future-module'), null)
  assert.equal(componentById(null), null)
})

test('巡检组件与 checks/ 目录一一对应，脚本可执行且有说明', () => {
  const directories = fs.readdirSync(checksDir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
  assert.deepEqual([...directories].sort(), [...INSPECTION_COMPONENTS].sort())
  for (const id of INSPECTION_COMPONENTS) {
    const script = path.join(checksDir, id, 'check.sh')
    assert.ok((fs.statSync(script).mode & 0o111) !== 0, `${script} 不可执行`)
    assert.ok(fs.existsSync(path.join(checksDir, id, 'README.md')), `${id} 缺少 README`)
    const inspection = inspectionRuntime(id)
    for (const prefix of inspection.env) assert.match(prefix, /^[A-Z][A-Z0-9_]*=$/, `${id} 的环境变量前缀 ${prefix}`)
    for (const helper of Object.values(inspection.helpers)) assert.ok(fs.existsSync(path.join(packageRoot, helper)), `${id} 的辅助程序 ${helper}`)
  }
  for (const entry of COMPONENTS.filter((item) => !INSPECTION_COMPONENTS.includes(item.id))) {
    assert.equal(inspectionRuntime(entry.id), null)
  }
})

test('每个 provider 只属于一个组件，并且恰好绑定一个采集实现', () => {
  assert.equal(new Set(PROVIDERS).size, PROVIDERS.length)
  for (const provider of PROVIDERS) {
    assert.ok(componentById(providerOwner(provider)), `${provider} 的所属组件未登记`)
    assert.ok(providerRule(provider), `${provider} 缺少规则`)
  }
  const sources = protectionSources({ run: async () => '', readReflectorMetadata: async () => ({ items: [] }), scrutiny: null })
  assert.deepEqual(Object.keys(sources).sort(), [...PROVIDERS].sort())
  for (const source of Object.values(sources)) assert.equal(typeof source.collect, 'function')
  assert.equal(providerRule('documented-manual'), null)
})

test('示例清单覆盖每个巡检组件与每个 provider', () => {
  const text = fs.readFileSync(path.join(repoRoot, 'inventory.example.yaml'), 'utf8')
  const { inventory } = parseInventoryText(text, repoRoot)
  assert.deepEqual(inventory.checks.map((binding) => binding.module).sort(), [...INSPECTION_COMPONENTS].sort())
  assert.deepEqual([...new Set(inventory.protectionJobs.map((job) => job.provider))].sort(), [...PROVIDERS].sort())
})

test('inventory 只接受已登记且挂载位置正确的组件，保护任务的来源必须声明对应组件', () => {
  const text = fs.readFileSync(path.join(repoRoot, 'inventory.example.yaml'), 'utf8')
  const { inventory } = parseInventoryText(text, repoRoot)
  // 推导字段不属于文件内容，回写成文档前去掉。
  const documentOf = (mutate) => {
    const document = structuredClone(inventory)
    delete document.checks
    mutate(document)
    return JSON.stringify(document)
  }
  const node = (document, id) => document.nodes.find((item) => item.id === id)
  const job = (document, id) => document.protectionJobs.find((item) => item.jobId === id)
  const rejects = (mutate, pattern) => assert.throws(() => parseInventoryText(documentOf(mutate), repoRoot), pattern)

  assert.doesNotThrow(() => parseInventoryText(documentOf(() => {}), repoRoot))
  rejects((d) => { node(d, 'lab-pve').components.push('future-module') }, /node lab-pve 声明了未登记的组件 future-module/)
  rejects((d) => { node(d, 'lab-pve').components.push('scrutiny') }, /组件 scrutiny 不能声明在节点上（node lab-pve）/)
  rejects((d) => { d.services[0].components.push('openwrt') }, /组件 openwrt 不能声明在服务上（service smart）/)
  rejects((d) => { node(d, 'lab-pve').components.push('proxmox-ve') }, /node lab-pve 重复声明组件 proxmox-ve/)
  rejects((d) => { d.checks = [] }, /含未知字段 "checks"/)
  rejects((d) => { d.schemaVersion = 2 }, /schemaVersion 必须为 3（当前 2）/)
  rejects((d) => {
    // 独立验证空绑定，避免先触发集群成员和保护来源的组件约束。
    d.edges = d.edges.filter(edge => edge.kind !== 'cluster-member')
    d.protectionJobs = []
    for (const item of [...d.nodes, ...d.services]) item.components = []
  }, /没有节点或服务声明可巡检的组件/)

  rejects((d) => { job(d, 'pve-main-pbs').provider = 'documented-manual' }, /provider documented-manual 未登记/)
  rejects((d) => { job(d, 'pve-main-pbs').source = '-oProxyCommand=example' }, /source 必须是/)
  rejects((d) => { job(d, 'pve-main-pbs').source = 'unknown-node' }, /source unknown-node 不是已登记的节点/)
  rejects((d) => { job(d, 'dsm-hyper').source = 'lab-router' }, /source lab-router 没有声明组件 dsm/)
  rejects((d) => { node(d, 'k3s').components = ['kubernetes'] }, /argocd-gitops 的 source k3s 没有声明组件 argocd/)
  // scrutiny-backup 经 kubectl 读取集群中的 CronJob，source 必须是集群。
  rejects((d) => { job(d, 'scrutiny-backup').source = 'lab-pve' }, /scrutiny-backup 的 source lab-pve 没有声明组件 kubernetes/)
  // 遥测任务的 target 必须是 Scrutiny 服务，source 可以是任意节点。
  rejects((d) => { job(d, 'nas-scrutiny').target = 'lab-nas' }, /target lab-nas 必须是声明了组件 scrutiny 的服务/)
  rejects((d) => { job(d, 'nas-scrutiny').included = [] }, /缺少覆盖对象/)
  assert.doesNotThrow(() => parseInventoryText(documentOf((d) => { job(d, 'nas-scrutiny').source = 'lab-dsm' }), repoRoot))
  rejects((d) => { node(d, 'lab-dsm').access = { kind: 'ssh_alias', value: 'other' } }, /source 节点 lab-dsm 使用了 access 覆盖/)
})

test('巡检绑定按注册表顺序由组件推导，目标按 nodes 再 services 的出现顺序，且不进入 canonical', () => {
  const text = fs.readFileSync(path.join(repoRoot, 'inventory.example.yaml'), 'utf8')
  const loaded = parseInventoryText(text, repoRoot)
  const order = COMPONENTS.map((entry) => entry.id)
  const modules = loaded.inventory.checks.map((binding) => binding.module)
  assert.deepEqual(modules, [...modules].sort((a, b) => order.indexOf(a) - order.indexOf(b)))
  assert.deepEqual(loaded.inventory.checks.find((binding) => binding.module === 'openwrt').targets, ['lab-router', 'edge-router', 'k3s-gw'])
  assert.deepEqual(loaded.inventory.checks.find((binding) => binding.module === 'scrutiny'),
    { module: 'scrutiny', conf: 'checks/scrutiny/instances.conf', targets: ['smart'] })
  assert.equal(loaded.inventory.checks.find((binding) => binding.module === 'nut').conf, 'checks/nut/ups.conf')
  // 只作为保护来源的组件（argocd、reflector）不产生巡检绑定。
  assert.equal(modules.includes('argocd'), false)
  assert.doesNotMatch(loaded.canonical, /"checks"/)
  assert.match(loaded.canonical, /"components":\["kubernetes","argocd","reflector"\]/)
})

test('展示层从组件清单取名称与徽标，未知模块安全降级', () => {
  assert.equal(moduleIcon('proxmox-ve'), 'PX')
  assert.equal(moduleLabel('proxmox-ve'), 'Proxmox VE')
  assert.equal(moduleIcon('future-module'), 'NW')
  assert.equal(moduleLabel('future-module'), 'future-module')
  assert.equal(moduleIcon(null), 'NW')
  assert.equal(moduleLabel(''), '未绑定模块')
  const deviceIcon = fs.readFileSync(path.join(packageRoot, 'src/client/components/DeviceIcon.jsx'), 'utf8')
  for (const { id, icon } of COMPONENTS) {
    assert.match(deviceIcon, new RegExp(`(^|[\\s{,])'?${icon}'?: Icon`), `${id} 的图标键 ${icon} 没有映射`)
  }
})

test('图标取主组件，主组件是 components 的第一个，没有组件时用通用图标', () => {
  const source = fs.readFileSync(path.join(packageRoot, 'src/client/components/DeviceIcon.jsx'), 'utf8')
  assert.match(source, /export function DeviceIcon\(\{ components = \[\], size = 20 \}\)/)
  assert.match(source, /const component = components\?\.\[0\]/)
  assert.match(source, /: IconDeviceDesktop/)
  // 所有展示组件都按 components 取图标，不再按巡检模块。
  for (const file of fs.readdirSync(path.join(packageRoot, 'src/client/components'))) {
    const text = fs.readFileSync(path.join(packageRoot, 'src/client/components', file), 'utf8')
    assert.doesNotMatch(text, /<DeviceIcon modules=/, `${file} 仍按巡检模块取图标`)
  }
})

test('SSH 巡检脚本固定 BatchMode 与严格主机密钥校验，且放在可覆盖的 SSH_OPTS 之前', () => {
  // ssh 对同一选项取第一次出现的值：固定选项在前，SSH_OPTS 或用户 ~/.ssh/config 都不能放宽。
  const sshComponents = COMPONENTS.filter((entry) => entry.access === 'ssh' && INSPECTION_COMPONENTS.includes(entry.id))
  assert.ok(sshComponents.length > 0)
  for (const { id } of sshComponents) {
    const script = fs.readFileSync(path.join(checksDir, id, 'check.sh'), 'utf8')
    const calls = [...script.matchAll(/\|\s*ssh\s+([^\n]*?)"\$host"/g)].map((match) => match[1])
    assert.ok(calls.length > 0, `${id} 应通过 ssh 采集`)
    for (const args of calls) {
      assert.match(args, /^-o BatchMode=yes -o StrictHostKeyChecking=yes \$SSH_OPTS\s*$/, `${id} 的 ssh 参数：${args}`)
    }
  }
})

test('Argo CD 与 Reflector 分别只调用各自登记的只读来源', async () => {
  const calls = []
  const sources = protectionSources({
    run: async (name, args) => {
      calls.push([name, args[4], args[5]])
      return '{"items":[]}'
    },
    readReflectorMetadata: async context => {
      calls.push(['metadata', context])
      return { metadata: { resourceVersion: '1' }, items: [] }
    },
    scrutiny: null
  })
  const { inventory } = parseInventoryText(fs.readFileSync(path.join(repoRoot, 'inventory.example.yaml'), 'utf8'), repoRoot)
  for (const provider of ['argocd', 'reflector']) {
    const job = inventory.protectionJobs.find(item => item.provider === provider)
    await sources[provider].collect(job, new Date())
    assert.deepEqual(calls.splice(0), provider === 'argocd'
      ? [['kubectl', 'get', 'applications.argoproj.io']]
      : [['metadata', job.source]])
  }
})
