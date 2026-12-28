import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse, stringify } from 'yaml'
import { reviewConfig } from '../../lib/collector/config-review.js'
import { parseInventoryText } from '../../lib/collector/inventory.js'
import { renderTargetsFor } from '../../lib/collector/inventorygen.js'

const root = fileURLToPath(new URL('../../../../../', import.meta.url))
const source = fs.readFileSync(path.join(root, 'inventory.example.yaml'), 'utf8')
const active = parseInventoryText(source, root)

function review(edit) {
  const doc = parse(source)
  edit(doc)
  return reviewConfig(root, stringify(doc), active.inventory, source)
}

test('格式、注释、键序及损坏的工作区原文不影响运行基线，也不改变活动对象', () => {
  for (const original of [source, 'bad: [']) {
    const result = reviewConfig(root, '# note\n' + stringify(parse(source)), active.inventory, original)
    assert.deepEqual(result.issues, [])
    assert.equal(result.parsed.digest, active.digest)
    assert.deepEqual(result.impact, { targets: [], selectors: [], jobs: [], files: [], resources: [] })
    assert.deepEqual(result.reviewKeys, [])
  }
  assert.deepEqual(active.inventory, parseInventoryText(source, root).inventory)
})

test('展示、位置、保护、selector 与执行变化分别计算，忽略 conf 摘要', () => {
  const result = review(doc => {
    const pve = doc.nodes.find(node => node.id === 'lab-pve')
    pve.address = '192.0.2.201'
    pve.x += 100
    pve.observability.prometheus.selectors = [{ job: 'other' }]
    doc.protectionJobs[0].rpoSeconds = 43200
  })
  assert.deepEqual(result.issues, [])
  const { targets, files, selectors, jobs, resources } = result.impact
  assert.deepEqual(targets, [])
  assert.equal(files.length, 2)
  assert.ok(files.every(file => file.kind === 'display'))
  assert.deepEqual(selectors.map(row => row.fields), [['prometheus']])
  assert.deepEqual(jobs.map(row => row.fields), [['rpoSeconds']])
  assert.deepEqual(resources.map(row => row.fields), [['address', 'x']])
  assert.deepEqual(result.reviewKeys, [])
})

test('AP 地址、HTTP 端点按真实连接复核，确认键与修改值绑定', () => {
  const change = address => review(doc => {
    doc.nodes.find(node => node.id === 'lab-ap').address = address
    doc.services[0].endpoints[0].port = 8443
  })
  const first = change('192.0.2.201')
  assert.deepEqual(first.issues, [])
  assert.deepEqual(first.impact.targets.map(row => row.kind), ['connection', 'connection'])
  assert.deepEqual(first.impact.targets.map(row => row.reviewKey), first.reviewKeys)
  assert.match(first.impact.targets.find(row => row.key === 'scrutiny/smart').after, /:8443/)
  assert.equal(first.impact.files.length, 2)
  assert.deepEqual(first.reviewKeys, change('192.0.2.201').reviewKeys)
  assert.notDeepEqual(first.reviewKeys, change('192.0.2.202').reviewKeys)
})

test('成员迁移仅影响一个目标，解除成员、双父、自指、嵌套和误填类型分别处理', () => {
  const edit = mutate => review(doc => {
    const edge = doc.edges.find(item => item.kind === 'cluster-member')
    mutate(edge, doc)
  })
  const migrated = edit((edge, doc) => {
    doc.nodes.push({ id: 'extra', name: 'Extra', address: '192.0.2.201', site: 'main', components: ['kubernetes'] })
    edge.from = 'extra'
  })
  const changed = migrated.impact.targets.filter(item => item.kind !== 'added')
  assert.equal(changed.length, 1)
  assert.equal(changed[0].kind, 'connection')
  assert.match(changed[0].after, /context=extra/)
  const detach = edit(edge => { edge.kind = 'lan' })
  assert.equal(detach.impact.targets[0].kind, 'role')
  assert.ok(detach.impact.targets[0].reviewKey)
  const duplicate = edit((edge, doc) => doc.edges.push({ ...edge }))
  assert.equal(duplicate.issues[0].code, 'cluster.multiple_parents')
  assert.ok(duplicate.issues[0].relatedPaths[0].endsWith('.to'))
  assert.equal(edit(edge => { edge.to = edge.from }).issues[0].code, 'cluster.self')
  assert.ok(edit(edge => { edge.from = 'k3s-node-2' }).issues.some(issue => issue.code === 'cluster.nested'))
  assert.equal(edit(edge => { edge.kind = 'cluster_member' }).issues[0].code, 'cluster.kind')
  const custom = edit(edge => { edge.kind = 'custom-link' })
  assert.ok(custom.impact.resources.find(row => row.key.includes('custom-link')).reviewKey)
})

test('删除集群后一次返回全部悬空引用，包括服务、关系与保护来源，不猜测自由文本目标', () => {
  const result = review(doc => { doc.nodes = doc.nodes.filter(node => node.id !== 'k3s') })
  const rows = parse(source)
  const expected = [
    ...rows.edges.flatMap((edge, i) => ['from', 'to'].filter(key => edge[key] === 'k3s').map(key => 'edges[' + i + '].' + key)),
    'services[0].runsOn', 'relations[0].from',
    ...rows.protectionJobs.flatMap((job, i) => job.source === 'k3s' ? ['protectionJobs[' + i + '].source'] : [])
  ]
  assert.deepEqual(result.issues.map(issue => issue.path).sort(), expected.sort())
  assert.equal(result.impact, null)
  assert.equal(result.parsed, null)
})

test('语法错误提供位置，类型错误、未知字段和多个独立的 provider 问题精确定位', () => {
  const syntax = reviewConfig(root, 'schemaVersion: 3\nsites: [broken', active.inventory, source)
  assert.ok(syntax.issues[0].line >= 2 && syntax.issues[0].column > 0)
  const multiple = reviewConfig(root, source + '\n---\ninvalid: true\n', active.inventory, source)
  assert.equal(multiple.issues[0].code, 'yaml.multiple_documents')
  assert.equal(multiple.parsed, null)
  const structure = review(doc => {
    doc.nodes[0].fake = 'unknown'
    doc.nodes[1].x = 'abc'
  })
  assert.deepEqual(structure.issues.map(issue => issue.path), ['nodes[0].fake', 'nodes[1].x'])
  const fields = review(doc => {
    const job = doc.protectionJobs.find(job => job.provider === 'dsm-hyper')
    delete job.params
    doc.protectionJobs[0].rpoSeconds = -1
    doc.protectionJobs[0].excluded.push({ ...doc.protectionJobs[0].included[0] })
  })
  assert.ok(fields.issues.some(issue => issue.path === 'protectionJobs[0].rpoSeconds'))
  assert.ok(fields.issues.some(issue => issue.relatedPaths?.includes('protectionJobs[0].included[0].id')))
  assert.equal(fields.issues.filter(issue => issue.path.includes('.params.')).length, 3)
})

test('身份覆盖不能通过预览或直接渲染，禁止生成加载器会拒绝的首列', () => {
  const doc = parse(source)
  const index = doc.nodes.findIndex(node => node.id === 'lab-proxy')
  doc.nodes[index].access = { kind: 'ssh_alias', value: 'other' }
  const text = stringify(doc)
  const result = reviewConfig(root, text, active.inventory, source)
  assert.equal(result.issues[0].path, 'nodes[' + index + '].access.value')
  assert.equal(result.issues[0].code, 'access.mismatch')
  const candidate = parseInventoryText(text, root)
  assert.throws(() => renderTargetsFor(candidate.inventory, root, text), /access.value/)
})

test('保护范围减少、组件停用和仅调整目标顺序的影响可区分', () => {
  const reduced = review(doc => {
    doc.protectionJobs[0].included.pop()
    doc.nodes.find(node => node.id === 'lab-pve').components.pop()
  })
  assert.equal(reduced.impact.targets[0].key, 'nut/lab-pve')
  assert.equal(reduced.impact.targets[0].kind, 'removed')
  assert.equal(reduced.impact.files[0].kind, 'removed')
  assert.ok(reduced.impact.jobs[0].reviewKey)
  const reordered = review(doc => doc.nodes.reverse())
  assert.ok(reordered.impact.targets.length > 0)
  assert.ok(reordered.impact.targets.every(row => row.kind === 'order'))
  assert.deepEqual(reordered.reviewKeys, [])
})
