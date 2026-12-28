import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { readDraft, patchDraft, lineChanges } from '../src/client/config-document.js'

const example = fs.readFileSync(new URL('../../../../inventory.example.yaml', import.meta.url), 'utf8')
function update(text, fn) {
  const draft = readDraft(text)
  const model = structuredClone(draft.model)
  fn(model)
  return patchDraft(text, draft, model)
}

test('注释、换行、引号、字段顺序与缺省分区逐字保留，差异仅含变动行', () => {
  const text = "# 说明\r\nschemaVersion: 3\r\nnodes:\r\n  - { name: '原名', id: foo } # 保留\r\nsites: []\r\n"
  const changed = update(text, m => { m.nodes[0].name = "it's" })
  assert.equal(changed, text.replace('原名', "it''s"))
  assert.equal(lineChanges(text, changed).split('\n').length, 2)
  assert.equal(update(changed, m => { m.nodes[0].name = '原名' }), text)
  assert.equal(lineChanges('a\nb\nc', 'a\nc'), '- 2  b')
  assert.equal(lineChanges('a\nc', 'a\nb\nc'), '+ 2  b')
})

test('示例清单局部标量与结构编辑不会格式化其它资源', () => {
  const draft = update(example, m => { m.nodes[0].name = '路由器' })
  assert.equal(draft, example.replace('主站 OpenWrt', '路由器'))
  const appended = update(example, m => m.nodes.push({ id: 'lab-added', site: 'main', name: '临时设备' }))
  assert.equal(update(appended, m => m.nodes.pop()), example)
  assert.equal(update(example, m => { m.protectionJobs.find(job => job.jobId === 'dsm-cloud').included[0].id = '007' }),
    example.replace(/(jobId: dsm-cloud[\s\S]*?id: ")1"/, '$1' + '007"'))
})

test('别名或有特殊结构的字段不可静默展开，仍可编辑独立字段', () => {
  const text = 'sites: []\nnodes:\n  - &shared { id: lab, name: 原名 }\n  - *shared\n'
  assert.throws(() => update(text, m => { m.nodes[1].name = '改名' }), /高级 YAML/)
  assert.throws(() => update(text, m => { m.nodes[0].name = '改名' }), /高级 YAML/)
  assert.ok(update(text, m => m.sites.push({ id: 'main' })).includes('&shared'))
})

test('错误结构留在原文编辑器，不把不安全的嵌套值交给表单', () => {
  for (const yaml of ['nodes: [', 'sites: [null]', 'nodes: [{ components: {} }]', 'services: [{ endpoints: [null] }]',
    'nodes: [{ name: {} }]', 'nodes: [{ observability: { loki: { selectors: [null] } } }]',
    'protectionJobs: [{ included: null }]', 'nodes: []\n---\nsites: []']) {
    assert.throws(() => readDraft(yaml))
  }
})
