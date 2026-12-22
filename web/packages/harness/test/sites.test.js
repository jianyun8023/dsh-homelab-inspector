import test from 'node:test'
import assert from 'node:assert/strict'
import { groupNodesBySite } from '../src/client/sites.js'

const sites = [{ id: 'main', name: '主站' }, { id: 'edge', name: '异地站' }]

test('按站点分组并统计真实状态计数，fail 站点排前', () => {
  const groups = groupNodesBySite([
    { id: 'a', site: 'main', status: 'ok' },
    { id: 'b', site: 'main', status: 'warn' },
    { id: 'c', site: 'edge', status: 'fail', stale: true },
    { id: 'd', site: 'edge', status: 'ok' }
  ], sites)
  assert.equal(groups.length, 2)
  assert.equal(groups[0].id, 'edge')
  const main = groups.find((group) => group.id === 'main')
  assert.equal(main.name, '主站')
  assert.deepEqual(main.counts, { ok: 1, warn: 1, fail: 0, unknown: 0, unmonitored: 0, stale: 0 })
  assert.deepEqual(groups[0].counts, { ok: 1, warn: 0, fail: 1, unknown: 0, unmonitored: 0, stale: 1 })
})

test('未知状态与 inventory 外站点不回填为正常', () => {
  const groups = groupNodesBySite([
    { id: 'x', status: 'unexpected' },
    { id: 'y', site: 'unlisted', status: 'ok' }
  ], sites)
  const unknown = groups.find((group) => group.id === 'unknown')
  assert.equal(unknown.counts.unknown, 1)
  assert.equal(unknown.counts.ok, 0)
  const unlisted = groups.find((group) => group.id === 'unlisted')
  assert.equal(unlisted.name, 'unlisted')
})

test('空投影返回空分组，不伪造站点', () => {
  assert.deepEqual(groupNodesBySite([], sites), [])
  assert.deepEqual(groupNodesBySite(null, null), [])
})

test('未覆盖单独计数，不计入健康告警或未知', () => {
  const [site] = groupNodesBySite([{ id: 'n1', site: 'home', status: 'unmonitored', stale: false }])
  assert.deepEqual(site.counts, { ok: 0, warn: 0, fail: 0, unknown: 0, unmonitored: 1, stale: 0 })
})
