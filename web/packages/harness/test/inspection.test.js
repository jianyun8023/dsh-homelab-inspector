import test from 'node:test'
import assert from 'node:assert/strict'
import { analysisPrompt } from '../src/client/panel-routes.js'
import { deviceList, DEVICE_FILTERS } from '../src/client/devices.js'
import { demoFixture } from '../src/client/demo-fixture.js'
import { eventList, focusFirst, checkEvidence, runResults, haCoreUpdateUrl, isRunFinished } from '../src/client/inspection.js'
import { createProjectionStore } from '../src/client/projection-store.js'

const { overview, inventory } = demoFixture

test('待处理与暂不处理分开计数，确认不改变健康状态，服务不跳转到设备', () => {
  const all = eventList(overview, inventory, 'all')
  assert.deepEqual(all.counts, { all: 4, pending: 2, deferred: 2 })
  assert.deepEqual(eventList(overview, inventory, 'pending').items.map(({ event }) => event.id), [91, 92])
  const deferred = eventList(overview, inventory, 'deferred')
  const scrutiny = deferred.items.find(({ service }) => service)
  assert.equal(scrutiny.name, 'Scrutiny')
  assert.equal(scrutiny.bound, true)
  assert.equal(scrutiny.node, undefined)
  assert.equal(scrutiny.event.lastStatus, 'warn')
  assert.equal(eventList(overview, { ...inventory, checks: [] }, 'deferred').items.find(({ service }) => service).bound, false)
  assert.ok(eventList(overview, null, 'all').items.some((item) => !item.bound && item.name === 'smart-demo'))
  assert.deepEqual(eventList(null, null, 'all').items, [])
})

test('HA Core 升级入口仅匹配本设备已绑定的更新警告，拒绝其它检查和不可信地址', () => {
  const { node, event } = eventList(overview, inventory, 'pending').items.find(({ event }) => event.module === 'home-assistant')
  const url = (address) => haCoreUpdateUrl({ ...node, address }, event.module, event.checkId, event.lastStatus)
  assert.equal(url(node.address), 'http://198.51.100.3:8123/config/updates')
  assert.equal(url('https://ha.example.com/'), 'https://ha.example.com/config/updates')
  assert.equal(url('ha.example.com:8888'), 'http://ha.example.com:8888/config/updates')
  assert.equal(url('https://[2001:db8::1]:8443'), 'https://[2001:db8::1]:8443/config/updates')
  for (const address of ['', 'javascript:alert(1)', 'https://user@ha.example.com', 'ha.example.com:99999',
    'ha.example.com/?token=x', 'ha.example.com/path', '192.0.2.0/24']) assert.equal(url(address), null)
  assert.equal(haCoreUpdateUrl({ ...node, modules: [] }, event.module, event.checkId, 'warn'), null)
  assert.equal(haCoreUpdateUrl({ ...node, id: 'other' }, event.module, event.checkId, 'warn'), null)
  assert.equal(haCoreUpdateUrl(node, event.module, event.checkId, 'ok'), null)
  assert.equal(haCoreUpdateUrl(node, 'other', event.checkId, 'warn'), null)
  for (const key of ['ha core', 'supervisor update', 'ha core update extra']) {
    assert.equal(haCoreUpdateUrl(node, event.module, `home-assistant.${node.id}.${key}`, 'warn'), null)
  }
})

test('从多模块异常进入详情只把目标模块和检查项置顶，保留原始顺序', () => {
  const original = demoFixture.details['demo-pve-main'].latest
  const results = focusFirst(original, (row) => row.module === 'nut')
  const checks = focusFirst(results[0].checks, (row) => row.checkId === 'nut.charge')
  assert.equal(results[0].module, 'nut')
  assert.equal(checks[0].checkId, 'nut.charge')
  const { filtered } = deviceList(overview, inventory.sites, DEVICE_FILTERS)
  assert.equal(filtered.find((item) => item.id === 'demo-pve-main').checkId, 'proxmox-ve.capacity')
  assert.equal(original[0].module, 'proxmox-ve')
  assert.equal(original[1].checks[0].checkId, 'nut.load')
  assert.equal(focusFirst(original, () => false), original)
})

test('从异常开始分析时只附带目标检查标识与证据，不携带备注或原始输出', () => {
  const issue = overview.anomalies.find((item) => item.checkId === 'nut.charge')
  const prompt = analysisPrompt(demoFixture.details[issue.target], issue)
  const evidence = JSON.parse(prompt.slice(prompt.indexOf('{')))
  assert.deepEqual(evidence.focus, { module: 'nut', checkId: 'nut.charge', lastRunId: 7001, lastStatus: 'warn' })
  assert.ok(!prompt.includes(issue.ackNote))
  assert.ok(!prompt.includes(demoFixture.sentinel))
  assert.match(prompt, /仅执行只读检查/)
})

test('仅相同检查项明确返回正常才视作通过，目标采集错误优先于残留检查数据', () => {
  const result = { status: 'warn', error: null, checks: [{ checkId: 'adguard-home.query', status: 'ok' }] }
  assert.equal(checkEvidence(result, 'adguard-home.query').status, 'ok')
  assert.equal(checkEvidence(result, 'dns.other').status, 'unknown')
  assert.equal(checkEvidence(undefined, 'adguard-home.query').status, 'unknown')
  assert.equal(checkEvidence({ status: 'ok' }, 'adguard-home.query').status, 'unknown')
  assert.equal(checkEvidence(result, 'target.error').label, '采集成功')
  const error = { ...result, error: 'timeout' }
  assert.deepEqual(checkEvidence(error, 'adguard-home.query'), { status: 'error', label: '采集出错', message: 'timeout' })
  assert.equal(checkEvidence(error, 'target.error').status, 'error')
})

test('按巡检编号、模块和目标核对结果，截断和采集出错分别保留', () => {
  const run = { id: 12, module: 'tplink', target: 'lab-ap' }
  const row = { runId: 12, module: 'tplink', target: 'lab-ap', status: 'warn' }
  const history = { complete: false, truncated: true, results: [
    { ...row, runId: 13, status: 'ok' }, { ...row, module: 'nut', status: 'fail' }, row,
    { ...row, target: 'edge-ap', status: 'fail', error: 'timeout' }, { ...row, target: 'other', status: 'ok' }
  ] }
  assert.deepEqual(runResults(run, history).results, [row])
  const full = runResults({ id: 12 }, history)
  assert.deepEqual(full.counts, { ok: 1, warn: 1, fail: 1, error: 1 })
  assert.equal(full.truncated, true)
  assert.equal(runResults({ id: 14 }, history).results.length, 0)
})

test('证据按秒级脚本采集时间取指定窗口，独立于当前与历史页面，失败不入队', async () => {
  const calls = []
  const store = createProjectionStore({ async call(endpoint, payload) {
    calls.push([endpoint, payload])
    if (endpoint === 'homelab/run-status') return { ok: true, value: { startedAt: '2026-12-02T00:00:00.723Z', finishedAt: '2026-12-02T00:00:09Z' } }
    if (payload.target === 'missing') return { ok: false, error: { message: '未绑定' } }
    return { ok: true, value: { results: [{ runId: 23, target: 'smart', module: 'scrutiny', status: 'warn' }], complete: true } }
  } })
  const previous = store.getSnapshot()
  const result = await store.readRunResults({ id: 23, module: 'scrutiny', target: 'smart' })
  assert.equal(result.counts.warn, 1)
  assert.deepEqual(calls, [
    ['homelab/run-status', { id: 23 }],
    ['homelab/history', { target: 'smart', module: 'scrutiny', limit: 200, since: '2026-12-02T00:00:00.000Z', end: '2026-12-02T00:00:09Z' }]
  ])
  await assert.rejects(store.readRunResults({ id: 24, target: 'missing', startedAt: '2026-12-02T00:00:01Z' }), /未绑定/)
  assert.equal(calls.length, 3)
  assert.equal(calls[2][0], 'homelab/history')
  assert.equal(store.getSnapshot(), previous)
})

test('复查只向已有巡检入口传递模块和目标，异常编号、备注与比较信息留在界面', async () => {
  const event = overview.anomalies.find((item) => item.checkId === 'nut.charge')
  const store = createProjectionStore({ async call(endpoint, payload) {
    assert.equal(endpoint, 'homelab/run')
    assert.deepEqual(payload, { module: 'nut', target: 'demo-pve-main' })
    return { ok: true, value: { id: 9002, position: 1 } }
  } })
  const run = await store.run(event.module, event.target, event)
  assert.deepEqual(run.review, { checkId: 'nut.charge', lastStatus: 'warn', lastRunId: 7001 })
})

test('巡检只把 finished 与 failed 当作终态', () => {
  assert.deepEqual(['queued', 'running', 'finished', 'failed'].map((status) => isRunFinished({ status })), [false, false, true, true])
  assert.equal(isRunFinished(null), false)
})
