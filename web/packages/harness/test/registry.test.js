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

test('未登记的巡检模块与 provider 在 inventory 校验时被拒绝', () => {
  const text = fs.readFileSync(path.join(repoRoot, 'inventory.example.yaml'), 'utf8')
  const { inventory } = parseInventoryText(text, repoRoot)
  const withModule = structuredClone(inventory)
  withModule.checks.push({ module: 'future-module', conf: 'checks/future-module/hosts.conf', targets: ['lab-pve'] })
  assert.throws(() => parseInventoryText(JSON.stringify(withModule), repoRoot), /module future-module 不是已登记的巡检组件/)
  const withProvider = structuredClone(inventory)
  withProvider.protectionJobs[0].provider = 'documented-manual'
  assert.throws(() => parseInventoryText(JSON.stringify(withProvider), repoRoot), /provider documented-manual 未登记/)
  const injected = structuredClone(inventory)
  injected.protectionJobs[0].source = '-oProxyCommand=example'
  assert.throws(() => parseInventoryText(JSON.stringify(injected), repoRoot), /source 必须是/)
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
