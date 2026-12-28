import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { readDraft, patchDraft } from '../src/client/config-document.js'
import { createEmptyModel } from '../src/client/config-model.js'
import { connections, duration, locate, moveMember, references, rehost, resolveRemoval, roots } from '../src/client/config-workspace-model.js'

const text = fs.readFileSync(new URL('../../../../inventory.example.yaml', import.meta.url), 'utf8')
const draft = readDraft(text)
const model = draft.model
const components = ['proxmox-ve', 'tplink', 'nut', 'kubernetes'].map(id => ({ id, inspection: true }))
components.push({ id: 'argocd', inspection: false })

test('连接按组件和上下文显示，SSH 展示地址和 AP 管理地址语义不同', () => {
  const pve = model.nodes.find(item => item.id === 'lab-pve')
  const ap = model.nodes.find(item => item.id === 'lab-ap')
  for (const address of ['192.0.2.4', '192.0.2.5']) {
    assert.deepEqual(connections(model, { ...pve, address }, components).map(n => n.target), ['SSH · lab-pve', 'SSH · lab-pve'])
    assert.equal(connections(model, { ...ap, address }, components)[0].target, '管理地址 · ' + address)
  }
  const cluster = roots(model)[0]
  assert.equal(connections(model, cluster, components).find(item => item.label === 'Argo CD').target, '可配置保护任务')
  const node = model.nodes.find(item => item.id === 'k3s-node-1')
  assert.equal(connections(model, node, components)[0].target, 'context · k3s / 节点 k3s-node-1')
})

test('集群成员迁移只改目标成员的父节点，原宿主与同端点的存储边保留', () => {
  const id = 'k3s-node-3'
  const other = { id: 'lab-new', site: 'edge', components: ['kubernetes'] }
  const before = { ...model, nodes: [...model.nodes, other] }
  const changed = moveMember(before, id, other.id)
  assert.equal(changed.edges.find(e => e.kind === 'cluster-member' && e.to === id).from, other.id)
  assert.deepEqual(changed.edges.filter(e => e.kind !== 'cluster-member'), before.edges.filter(e => e.kind !== 'cluster-member'))
  assert.equal(moveMember(before, id, id), before)
  assert.equal(moveMember(before, 'k3s', other.id), before)
  const independent = moveMember(before, id, null)
  assert(roots(independent).some(n => n.id === id))
  assert.deepEqual(moveMember(independent, id, 'k3s').edges.at(-1), { from: 'k3s', to: id, kind: 'cluster-member' })
  const stopped = moveMember(before, id, '')
  assert(!stopped.nodes.find(n => n.id === id).components.includes('kubernetes'))
  const result = readDraft(patchDraft(text, draft, stopped)).model
  assert.deepEqual(result, stopped)
})

test('移除引用时必须显式解决依赖，平行边与相同文本的自由目标独立处理', () => {
  const fixture = {
    ...createEmptyModel(),
    nodes: [{ id: 'source', components: ['dsm'] }, { id: 'replacement', components: ['dsm'] }, { id: 'other' }],
    edges: [{ from: 'source', to: 'other', kind: 'host' }, { from: 'source', to: 'other', kind: 'storage' }],
    services: [{ id: 'svc', runsOn: 'source' }],
    relations: [{ from: 'source', to: 'svc', kind: 'hosts', protocol: 'http' }],
    protectionJobs: [{ jobId: 'a', source: 'source', provider: 'dsm-cloud', target: 'source' }]
  }
  const refs = references(fixture, [{ id: 'dsm-cloud', sourceComponent: 'dsm' }], 'node', 'source')
  assert.deepEqual(refs.map(item => item.key), ['services[0].runsOn', 'edges[0].from', 'edges[1].from', 'relations[0].from', 'protectionJobs[0].source'])
  assert.equal(resolveRemoval(fixture, 'nodes', 0, refs, {}), null)
  const choices = Object.fromEntries(refs.map(ref => [ref.key, 'replace:replacement']))
  choices['edges[0].from'] = 'remove'
  const result = resolveRemoval(fixture, 'nodes', 0, refs, choices)
  assert.deepEqual(result.edges, [{ from: 'replacement', to: 'other', kind: 'storage' }])
  assert.equal(result.services[0].runsOn, 'replacement')
  assert.equal(result.protectionJobs[0].source, 'replacement')
  assert.equal(result.protectionJobs[0].target, 'source')
  assert.equal(fixture.nodes.length, 3)
  assert.equal(fixture.edges[1].from, 'source')
  choices['protectionJobs[0].source'] = 'replace:other'
  assert.equal(resolveRemoval(fixture, 'nodes', 0, refs, choices), null)
})

test('Scrutiny 目标由 provider 规则决定，承载迁移按选择保留协议和独立关系', () => {
  const refs = references(model, [{ id: 'scrutiny', targetComponent: 'scrutiny' }], 'service', 'smart')
  assert(refs.some(r => r.field === 'target'))
  const moved = rehost(model, 0, 'lab-pve', true)
  assert.deepEqual(moved.relations[0], { from: 'lab-pve', to: 'smart', kind: 'hosts', protocol: 'kubernetes' })
  assert.equal(rehost(model, 0, 'lab-pve', false).relations, model.relations)
  assert.deepEqual(readDraft(patchDraft(text, draft, moved)).model, moved)
})

test('RPO 空值和复合时长均保留，字段路径定位到资源及页签', () => {
  assert.deepEqual(duration(undefined), { amount: '', unit: '小时' })
  assert.deepEqual(duration(86400), { amount: 1, unit: '天' })
  assert.deepEqual(duration(93600), { amount: 26, unit: '小时' })
  assert.deepEqual(duration(90), { amount: 90, unit: '秒' })
  assert.equal(locate(model, { path: 'nodes[2].observability.loki.selectors[0]' }).tab, '连接与巡检')
  assert.equal(locate(model, { path: 'protectionJobs[2].params' }).id, model.protectionJobs[2].jobId)
  const index = model.edges.findIndex(e => e.kind === 'cluster-member')
  assert.equal(locate(model, { path: 'edges[' + index + '].from' }).tab, '成员')
  assert.equal(locate(model, { path: 'relations[0].to' }).tab, '关联关系')
})
