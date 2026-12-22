// Go Collector / TS 引擎对拍测试（Phase 0）
//
// 覆盖三件事：
//   1. 夹具仓库与 golden 结构完整（不依赖 Go 工具链）；
//   2. golden 可被真实 Go Collector 复现（Go 不可用时 skip 并说明原因）；
//   3. TS 引擎就绪时跑完整对拍，未就绪时 skip（不把“未接线”当成通过）。
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url))
const PACKAGE_ROOT = path.resolve(TEST_DIR, '..', '..')
const FIXTURE_ROOT = path.join(PACKAGE_ROOT, 'test', 'fixtures', 'collector-parity')
const GOLDEN_DIR = path.join(FIXTURE_ROOT, 'golden')
const ORACLE_SCRIPT = path.join(PACKAGE_ROOT, 'scripts', 'collector-oracle.js')
const PARITY_SCRIPT = path.join(PACKAGE_ROOT, 'scripts', 'collector-parity.js')
const ENGINE_PATH = path.join(PACKAGE_ROOT, 'lib', 'collector', 'engine.js')

// oracle 复现测试把同一份 DB 留给 TS 对拍测试复用，避免重复 go build。
let oracleRoot = ''
let oracleDataDir = ''

after(() => {
  if (oracleRoot) {
    fs.rmSync(oracleRoot, { recursive: true, force: true })
  }
})

const EXPECTED_ENDPOINT_KEYS = [
  'health',
  'inventory',
  'overview',
  'graph',
  'history',
  'history?module=openwrt',
  'history?module=pve',
  'node:parity-node-ok',
  'node:parity-node-warn',
  'node:parity-node-fail',
  'projection:1',
  'run:1'
]

function readJson(filename) {
  return JSON.parse(fs.readFileSync(filename, 'utf8'))
}

// Phase 4 删除 Go 采集器后，只有本机仍装着 Go 工具链且检出了旧源码时才可能复现 golden。
const GO_COLLECTOR_SOURCES = ['go.mod', 'cmd/collector', 'internal'].map((entry) => path.resolve(PACKAGE_ROOT, '..', '..', '..', entry))

function hasGoToolchain() {
  if (!GO_COLLECTOR_SOURCES.every((entry) => fs.existsSync(entry))) return false
  const result = spawnSync('mise', ['exec', '--', 'go', 'version'], { encoding: 'utf8', timeout: 60_000 })
  return result.status === 0
}

async function tsParityHookReady() {
  if (!fs.existsSync(ENGINE_PATH)) {
    return false
  }
  try {
    const module = await import(pathToFileURL(ENGINE_PATH).href)
    return typeof module.collectParitySnapshot === 'function' || typeof module.createParityEngine === 'function'
  } catch {
    return false
  }
}

test('夹具仓库结构完整', () => {
  assert.ok(fs.existsSync(path.join(FIXTURE_ROOT, 'inventory.yaml')), '缺少 inventory.yaml')
  for (const module of ['openwrt', 'pve']) {
    const script = path.join(FIXTURE_ROOT, 'checks', module, 'check.sh')
    assert.ok(fs.existsSync(script), `缺少 ${module} check.sh`)
    assert.ok((fs.statSync(script).mode & 0o111) !== 0, `${module} check.sh 不可执行`)
  }
  assert.ok(fs.existsSync(path.join(FIXTURE_ROOT, 'lib', 'check-jsonl.sh')), '缺少 marker-v2 适配器')
})

test('golden 结构符合对拍契约', (t) => {
  for (const file of ['meta.json', 'endpoints.json', 'rows.json']) {
    if (!fs.existsSync(path.join(GOLDEN_DIR, file))) {
      t.skip(`golden/${file} 不存在，先运行 node scripts/collector-oracle.js --update`)
      return
    }
  }
  const meta = readJson(path.join(GOLDEN_DIR, 'meta.json'))
  const endpoints = readJson(path.join(GOLDEN_DIR, 'endpoints.json'))
  const rows = readJson(path.join(GOLDEN_DIR, 'rows.json'))

  assert.equal(meta.schemaVersion, 1)
  assert.match(meta.fixtureDigest, /^sha256:[0-9a-f]{64}$/)
  assert.equal(meta.runId, 1)
  assert.deepEqual(meta.modules, ['openwrt', 'pve'])
  assert.equal(meta.inventoryVersion.startsWith('inventory-v2-sha256-'), true)
  for (const key of EXPECTED_ENDPOINT_KEYS) {
    assert.ok(meta.endpointKeys.includes(key), `golden 缺少端点 ${key}`)
  }

  assert.equal(endpoints.schemaVersion, 1)
  assert.equal(endpoints.runId, 1)
  for (const [key, value] of Object.entries(endpoints.endpoints)) {
    assert.equal(typeof value.status, 'number', `${key} 缺少 status`)
    assert.ok('body' in value, `${key} 缺少 body`)
  }
  assert.equal(endpoints.endpoints.health.status, 200)
  assert.deepEqual(endpoints.endpoints.health.body, { ok: true })

  assert.equal(rows.schemaVersion, 1)
  const { runs, moduleResults, targetResults, checkResults, anomalyOccurrences } = rows.rows
  assert.equal(runs.length, 1)
  assert.equal(runs[0].status, 'finished')
  assert.equal(runs[0].valid, true)
  assert.equal(moduleResults.length, 2)
  assert.deepEqual(
    moduleResults.map((item) => [item.module, item.status, item.exitCode]),
    [
      ['openwrt', 'warn', 1],
      ['pve', 'fail', 2]
    ]
  )
  assert.equal(targetResults.length, 3)
  const failedTarget = targetResults.find((item) => item.target === 'parity-node-fail')
  assert.equal(failedTarget.status, 'fail')
  assert.equal(failedTarget.error, 'ssh_unreachable')
  assert.equal(checkResults.length, 5)
  assert.ok(checkResults.some((item) => item.checkId === 'pve.parity-node-fail.ssh' && item.status === 'fail'))
  assert.equal(anomalyOccurrences.length, 2)
  assert.deepEqual(
    anomalyOccurrences.map((item) => [item.target, item.checkId, item.lastStatus]),
    [
      ['parity-node-warn', 'openwrt.parity-node-warn.disk', 'warn'],
      ['parity-node-fail', 'target.error', 'fail']
    ]
  )
})

test('golden 可由真实 Go Collector 复现', (t) => {
  if (!hasGoToolchain()) {
    t.skip('Go 采集器已在 Phase 4 删除（或本机无 Go 工具链），跳过 oracle 复现；对拍需额外安装 Go 并检出旧源码')
    return
  }
  oracleRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-parity-test-'))
  oracleDataDir = path.join(oracleRoot, 'data')
  const outDir = path.join(oracleRoot, 'out')
  const result = spawnSync(
    process.execPath,
    [ORACLE_SCRIPT, '--data-dir', oracleDataDir, '--out', outDir, '--json'],
    { cwd: PACKAGE_ROOT, encoding: 'utf8', timeout: 300_000 }
  )
  assert.equal(
    result.status,
    0,
    `oracle 未能复现 golden：\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`
  )
  assert.match(result.stdout, /与 golden 一致/)
})

test('TS 引擎读取同一 DB 并与 golden 一致（未就绪时跳过）', async (t) => {
  if (!(await tsParityHookReady())) {
    // 未就绪也必须保持明确的退出码 2，不能静默当成通过。
    const notReady = spawnSync(process.execPath, [PARITY_SCRIPT, '--json'], {
      cwd: PACKAGE_ROOT,
      encoding: 'utf8',
      timeout: 60_000
    })
    assert.equal(
      notReady.status,
      2,
      `TS 引擎未就绪时 collector-parity.js 应以 2 退出：\nstdout:\n${notReady.stdout}\nstderr:\n${notReady.stderr}`
    )
    t.skip(
      `TS 引擎未就绪：lib/collector/engine.js 未导出 collectParitySnapshot/createParityEngine（Phase 1 待接入）；collector-parity.js 退出码 2`
    )
    return
  }
  if (!oracleDataDir) {
    t.skip('需要 Go oracle 先生成同一份 DB；Go 采集器已删除或 oracle 测试被跳过，本项未验证')
    return
  }
  const result = spawnSync(process.execPath, [PARITY_SCRIPT, '--data-dir', oracleDataDir, '--json'], {
    cwd: PACKAGE_ROOT,
    encoding: 'utf8',
    timeout: 300_000
  })
  if (result.status === 2) {
    t.skip(`TS 引擎报告未就绪：${(result.stderr || '').trim()}`)
    return
  }
  assert.equal(
    result.status,
    0,
    `对拍失败：\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`
  )
})
