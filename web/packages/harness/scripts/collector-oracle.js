#!/usr/bin/env node
// collector-oracle.js - Go Collector 对拍基线（oracle）生成器
//
// 用途（Phase 0）：
//   1. 用 `mise exec -- go build` 构建真实 Go Collector（GOCACHE 用 mktemp）；
//   2. 以 test/fixtures/collector-parity 为 NESTWATCH_REPO_ROOT、临时数据目录和
//      Unix Socket 启动 Collector（NESTWATCH_DISABLE_SCHEDULER=1）；
//   3. POST /v1/runs 触发一次夹具巡检，轮询到终态；
//   4. 通过 Unix Socket 请求全部只读端点，并导出 runs/module_results/
//      target_results/check_results/anomaly_occurrences 行；
//   5. 写入 test/fixtures/collector-parity/golden/*.json。
//
// 用法：
//   node scripts/collector-oracle.js --update            # 覆盖 golden
//   node scripts/collector-oracle.js                     # 重新生成并与 golden 比较
//   node scripts/collector-oracle.js --out /tmp/out      # 输出到指定目录
//   node scripts/collector-oracle.js --data-dir /tmp/db  # 复用调用方提供的空数据目录
//   node scripts/collector-oracle.js --module openwrt    # 只跑一个模块（默认跑全部夹具模块）
//   node scripts/collector-oracle.js --include-storage --include-protection
//   node scripts/collector-oracle.js --no-observability
//   node scripts/collector-oracle.js --json              # 末尾输出一行机器可读摘要
//
// 退出码：0 = 成功（或与 golden 一致）；1 = 构建/启动/巡检/比较失败。
//
// 归一化：collector-parity.js 会 import 本文件的 normalizeSnapshot/diffSnapshots。
// 易变字段（generatedAt、loadedAt、observedAt、queuedAt/startedAt/finishedAt、
// history 的 start/end、rawOutput 内嵌 JSONL 时间等）统一替换为 <timestamp>；
// runId 默认保留（两套引擎读同一个 DB），需要时可开 --normalize-run-id。
import { spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const PACKAGE_ROOT = path.resolve(SCRIPT_DIR, '..')
const REPO_ROOT = path.resolve(PACKAGE_ROOT, '..', '..', '..')
export const FIXTURE_ROOT = path.resolve(PACKAGE_ROOT, 'test', 'fixtures', 'collector-parity')
export const GOLDEN_DIR = path.join(FIXTURE_ROOT, 'golden')

const GOLDEN_SCHEMA_VERSION = 1
const ISO_TIMESTAMP = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g
const PROTECTION_EXECUTION_ID = /[a-z0-9-]+-\d{16,}/g

// ---------------------------------------------------------------------------
// 归一化与逐字段比较（collector-parity.js 复用这些导出）
// ---------------------------------------------------------------------------

// normalizationOptions 统一决定哪些易变字段需要归一化。protection 端点的
// executionId 内含 UnixNano，只有显式比较 protection 时才归一化。
export function normalizationOptions(options = {}) {
  return {
    normalizeRunIds: options.normalizeRunIds === true,
    normalizeProtectionIds: options.normalizeProtectionIds === true || options.includeProtection === true
  }
}

// normalizeSnapshot 把易变字段替换成稳定占位符。它作用于完整快照（endpoints +
// rows），因此 rawOutput 里内嵌的 JSONL observedAt 也会被归一化。
export function normalizeSnapshot(value, options = {}) {
  return normalizeValue(value, normalizationOptions(options))
}

function normalizeValue(value, options) {
  if (typeof value === 'string') {
    let result = value.replace(ISO_TIMESTAMP, '<timestamp>')
    if (options.normalizeProtectionIds) {
      result = result.replace(PROTECTION_EXECUTION_ID, '<executionId>')
    }
    return result
  }
  if (Array.isArray(value)) {
    return value.map((item) => normalizeValue(item, options))
  }
  if (value && typeof value === 'object') {
    const result = {}
    for (const key of Object.keys(value).sort()) {
      const item = value[key]
      if (options.normalizeProtectionIds && key === 'executionId') {
        result[key] = '<executionId>'
        continue
      }
      if (options.normalizeRunIds && (key === 'runId' || key === 'lastRunId') && typeof item === 'number') {
        result[key] = '<runId>'
        continue
      }
      result[key] = normalizeValue(item, options)
    }
    return result
  }
  return value
}

// normalizeEndpointKeys 在 --normalize-run-id 时把 projection:<id>/run:<id> 的
// 具体数字也替换掉；默认不调用，保持 runId 参与比较。
export function normalizeEndpointKeys(endpoints, options = {}) {
  const normalized = normalizationOptions(options)
  if (!normalized.normalizeRunIds) {
    return normalizeSnapshot(endpoints, normalized)
  }
  const result = {}
  for (const key of Object.keys(endpoints).sort()) {
    const normalizedKey = key
      .replace(/^projection:\d+$/, 'projection:<runId>')
      .replace(/^run:\d+$/, 'run:<runId>')
    result[normalizedKey] = normalizeSnapshot(endpoints[key], normalized)
  }
  return result
}

// diffSnapshots 返回差异数组：{ path, expected, actual }。对象按键集合比较，
// 数组按长度与元素比较，原始值用 Object.is。
export function diffSnapshots(expected, actual, options = {}) {
  const diffs = []
  const maxDiffs = options.maxDiffs ?? 200
  walk('$', expected, actual, diffs, maxDiffs)
  return diffs
}

function walk(currentPath, expected, actual, diffs, maxDiffs) {
  if (diffs.length >= maxDiffs) {
    return
  }
  if (Array.isArray(expected) || Array.isArray(actual)) {
    if (!Array.isArray(expected) || !Array.isArray(actual)) {
      pushDiff(diffs, currentPath, expected, actual, maxDiffs)
      return
    }
    if (expected.length !== actual.length) {
      pushDiff(diffs, `${currentPath}.length`, expected.length, actual.length, maxDiffs)
    }
    const length = Math.min(expected.length, actual.length)
    for (let index = 0; index < length; index += 1) {
      walk(`${currentPath}[${index}]`, expected[index], actual[index], diffs, maxDiffs)
    }
    return
  }
  if (expected && typeof expected === 'object' && actual && typeof actual === 'object') {
    const keys = new Set([...Object.keys(expected), ...Object.keys(actual)])
    for (const key of [...keys].sort()) {
      walk(`${currentPath}.${key}`, expected[key], actual[key], diffs, maxDiffs)
    }
    return
  }
  if (!Object.is(expected, actual)) {
    pushDiff(diffs, currentPath, expected, actual, maxDiffs)
  }
}

function pushDiff(diffs, currentPath, expected, actual, maxDiffs) {
  if (diffs.length >= maxDiffs) {
    return
  }
  diffs.push({ path: currentPath, expected, actual })
}

export function formatDiffs(diffs) {
  return diffs
    .map((item) => {
      const expected = typeof item.expected === 'undefined' ? '<missing>' : JSON.stringify(item.expected)
      const actual = typeof item.actual === 'undefined' ? '<missing>' : JSON.stringify(item.actual)
      return `- ${item.path}\n    期望: ${expected}\n    实际: ${actual}`
    })
    .join('\n')
}

// ---------------------------------------------------------------------------
// 文件与 CLI 工具
// ---------------------------------------------------------------------------

function readJsonFile(filename) {
  return JSON.parse(fs.readFileSync(filename, 'utf8'))
}

function writeJsonFile(filename, value) {
  fs.mkdirSync(path.dirname(filename), { recursive: true })
  fs.writeFileSync(filename, `${JSON.stringify(value, null, 2)}\n`)
}

function parseArgs(argv) {
  const options = {
    update: false,
    outDir: '',
    dataDir: '',
    module: '',
    timeoutMs: 180_000,
    includeStorage: false,
    includeProtection: false,
    includeObservability: true,
    normalizeRunIds: false,
    keep: false,
    json: false,
    verbose: false
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    switch (arg) {
      case '--update':
        options.update = true
        break
      case '--out':
        options.outDir = requireValue(argv, ++index, '--out')
        break
      case '--data-dir':
        options.dataDir = requireValue(argv, ++index, '--data-dir')
        break
      case '--module':
        options.module = requireValue(argv, ++index, '--module')
        break
      case '--timeout':
        options.timeoutMs = Number(requireValue(argv, ++index, '--timeout')) * 1000
        break
      case '--include-storage':
        options.includeStorage = true
        break
      case '--include-protection':
        options.includeProtection = true
        break
      case '--no-observability':
        options.includeObservability = false
        break
      case '--normalize-run-id':
        options.normalizeRunIds = true
        break
      case '--keep':
        options.keep = true
        break
      case '--json':
        options.json = true
        break
      case '--verbose':
        options.verbose = true
        break
      case '--help':
      case '-h':
        printHelp()
        process.exit(0)
        break
      default:
        throw new Error(`未知参数：${arg}`)
    }
  }
  return options
}

function requireValue(argv, index, flag) {
  const value = argv[index]
  if (value === undefined || value.startsWith('--')) {
    throw new Error(`${flag} 缺少参数值`)
  }
  return value
}

function printHelp() {
  console.log(`用法：node scripts/collector-oracle.js [选项]

选项：
  --update               用本次结果覆盖 test/fixtures/collector-parity/golden
  --out <dir>            输出目录（默认 golden；非 --update 时用临时目录）
  --data-dir <dir>       使用调用方提供的空数据目录（不会自动删除）
  --module <name>        只触发一个模块（默认触发夹具全部模块）
  --timeout <seconds>    等待构建/启动/巡检完成的总超时，默认 180
  --include-storage      额外导出 /v1/storage（默认跳过）
  --include-protection   额外导出 /v1/protection（默认跳过）
  --no-observability     跳过 /v1/observability/context
  --normalize-run-id     比较时把 runId 归一化为 <runId>
  --keep                 保留临时数据/输出目录
  --json                 末尾输出一行机器可读摘要
  --verbose              打印 Collector 日志`)
}

function log(message) {
  process.stdout.write(`${message}\n`)
}

function debug(options, message) {
  if (options.verbose) {
    process.stdout.write(`[oracle] ${message}\n`)
  }
}

// ---------------------------------------------------------------------------
// Unix Socket HTTP 客户端
// ---------------------------------------------------------------------------

function unixRequest(socketPath, requestPath, { method = 'GET', body, timeoutMs = 10_000 } = {}) {
  return new Promise((resolve, reject) => {
    const headers = {}
    let payload
    if (body !== undefined) {
      payload = JSON.stringify(body)
      headers['Content-Type'] = 'application/json'
      headers['Content-Length'] = Buffer.byteLength(payload)
    }
    const request = http.request({ socketPath, path: requestPath, method, headers, timeout: timeoutMs }, (response) => {
      let raw = ''
      response.setEncoding('utf8')
      response.on('data', (chunk) => {
        raw += chunk
      })
      response.on('end', () => {
        let parsed = null
        try {
          parsed = JSON.parse(raw)
        } catch {
          parsed = raw
        }
        resolve({ status: response.statusCode ?? 0, body: parsed })
      })
    })
    request.on('timeout', () => request.destroy(new Error(`请求超时：${method} ${requestPath}`)))
    request.on('error', reject)
    if (payload !== undefined) {
      request.write(payload)
    }
    request.end()
  })
}

async function waitForHealth(instance, deadline) {
  let lastError = null
  while (Date.now() < deadline) {
    if (instance.child.exitCode !== null) {
      const detail = instance.logs.join('').trim()
      throw new Error(`Collector 提前退出（exit ${instance.child.exitCode}）：\n${detail}`)
    }
    try {
      const response = await unixRequest(instance.socketPath, '/v1/health', { timeoutMs: 1000 })
      if (response.status === 200 && response.body && response.body.ok === true) {
        return
      }
      lastError = new Error(`health 返回 ${response.status}`)
    } catch (error) {
      lastError = error
    }
    await sleep(50)
  }
  throw new Error(`等待 Collector health 超时：${lastError ? lastError.message : 'unknown'}`)
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

// ---------------------------------------------------------------------------
// 构建与运行 Go Collector
// ---------------------------------------------------------------------------

// Phase 4 已删除 Go 采集器：oracle 依赖 Go 源码，缺失时给出可读错误并以非 0 退出，
// 由 parity.test.js 据此 skip，而不是把“对拍无法运行”当成通过。
const GO_SOURCE_PATHS = [path.join(REPO_ROOT, 'go.mod'), path.join(REPO_ROOT, 'cmd', 'collector'), path.join(REPO_ROOT, 'internal')]

function assertGoCollectorSources() {
  const missing = GO_SOURCE_PATHS.filter((entry) => !fs.existsSync(entry))
  if (missing.length > 0) {
    throw new Error(
      `Go 采集器源码不存在（${missing.map((entry) => path.relative(REPO_ROOT, entry)).join('、')}）：` +
        'Phase 4 已把采集器并入插件并删除 Go 实现。对拍需要额外安装 Go 工具链并检出 Phase 3 之前的源码，' +
        '默认 CI 与日常门禁不跑 oracle。'
    )
  }
  const version = spawnSync('mise', ['exec', '--', 'go', 'version'], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 60_000 })
  if (version.error || version.status !== 0) {
    const detail = `${version.stdout ?? ''}${version.stderr ?? ''}`.trim() || version.error?.message || ''
    throw new Error(`Go 工具链不可用（mise exec -- go version 失败）：${detail}。对拍需要额外安装 Go 工具链。`)
  }
}

function buildCollector(options) {
  assertGoCollectorSources()
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-parity-gocache-'))
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-parity-bin-'))
  const binary = path.join(binDir, 'collector')
  // 沙箱与 CI 共用约定：GOCACHE 用 mktemp，避免写入用户级 Go 缓存。
  const result = spawnSync('mise', ['exec', '--', 'go', 'build', '-o', binary, './cmd/collector'], {
    cwd: REPO_ROOT,
    env: { ...process.env, GOCACHE: cacheDir },
    encoding: 'utf8',
    timeout: options.timeoutMs
  })
  if (result.error) {
    throw new Error(`无法执行 mise/go build：${result.error.message}`)
  }
  if (result.status !== 0) {
    const detail = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim()
    throw new Error(`go build 失败（exit ${result.status}）：\n${detail}`)
  }
  if (!fs.existsSync(binary)) {
    throw new Error(`go build 未产出二进制：${binary}`)
  }
  return { binary, binDir, cacheDir }
}

function startCollector(binary, dataDir, options) {
  const socketPath = path.join(dataDir, 'collector.sock')
  const databasePath = path.join(dataDir, 'collector.db')
  const env = { ...process.env }
  delete env.NESTWATCH_COLLECTOR_TCP_ADDR
  delete env.NESTWATCH_PROMETHEUS_URL
  delete env.NESTWATCH_LOKI_URL
  env.NESTWATCH_REPO_ROOT = FIXTURE_ROOT
  env.NESTWATCH_DATA_DIR = dataDir
  env.NESTWATCH_COLLECTOR_SOCKET = socketPath
  env.NESTWATCH_DISABLE_SCHEDULER = '1'
  env.NESTWATCH_CHECK_TIMEOUT = '30s'

  const child = spawn(binary, [], { cwd: FIXTURE_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] })
  const logs = []
  const capture = (stream, prefix) => {
    stream.setEncoding('utf8')
    stream.on('data', (chunk) => {
      logs.push(`${prefix}${chunk}`)
      if (logs.length > 400) {
        logs.shift()
      }
    })
  }
  capture(child.stdout, '')
  capture(child.stderr, '')

  const exited = new Promise((resolve) => {
    child.on('exit', (code, signal) => resolve({ code, signal }))
  })
  return { child, socketPath, databasePath, logs, exited }
}

async function stopCollector(instance) {
  if (!instance || instance.child.exitCode !== null) {
    return
  }
  instance.child.kill('SIGTERM')
  const finished = await Promise.race([instance.exited, sleep(10_000).then(() => null)])
  if (finished === null && instance.child.exitCode === null) {
    instance.child.kill('SIGKILL')
    await instance.exited
  }
}

async function createRun(socketPath, options) {
  const body = options.module ? { module: options.module } : {}
  const response = await unixRequest(socketPath, '/v1/runs', { method: 'POST', body })
  if (response.status !== 202 || !response.body || typeof response.body.id !== 'number') {
    throw new Error(`POST /v1/runs 失败（${response.status}）：${JSON.stringify(response.body)}`)
  }
  return response.body
}

async function waitForRun(socketPath, runId, deadline) {
  let last = null
  while (Date.now() < deadline) {
    const response = await unixRequest(socketPath, `/v1/runs/${runId}`, { timeoutMs: 5000 })
    if (response.status !== 200 || !response.body || typeof response.body.status !== 'string') {
      throw new Error(`GET /v1/runs/${runId} 失败（${response.status}）：${JSON.stringify(response.body)}`)
    }
    last = response.body
    if (last.status === 'finished' || last.status === 'failed') {
      return last
    }
    await sleep(50)
  }
  throw new Error(`等待 run ${runId} 终态超时，最后状态：${last ? last.status : 'unknown'}`)
}

// ---------------------------------------------------------------------------
// 端点采集
// ---------------------------------------------------------------------------

async function collectEndpoints(socketPath, runId, options) {
  const endpoints = {}
  const record = async (key, requestPath, settings) => {
    const response = await unixRequest(socketPath, requestPath, settings)
    endpoints[key] = { status: response.status, body: response.body }
    return response
  }

  await record('health', '/v1/health')
  const inventory = await record('inventory', '/v1/inventory')
  if (inventory.status !== 200) {
    throw new Error(`/v1/inventory 失败：${inventory.status}`)
  }
  const inventoryBody = inventory.body
  await record('overview', '/v1/overview')
  await record('graph', '/v1/graph')

  const nodes = Array.isArray(inventoryBody.nodes) ? inventoryBody.nodes : []
  for (const node of nodes) {
    await record(`node:${node.id}`, `/v1/nodes/${encodeURIComponent(node.id)}`)
  }

  await record('history', '/v1/history')
  const checks = Array.isArray(inventoryBody.checks) ? inventoryBody.checks : []
  for (const binding of checks) {
    await record(`history?module=${binding.module}`, `/v1/history?module=${encodeURIComponent(binding.module)}`)
    for (const target of binding.targets ?? []) {
      await record(
        `history?module=${binding.module}&target=${target}`,
        `/v1/history?module=${encodeURIComponent(binding.module)}&target=${encodeURIComponent(target)}`
      )
    }
  }

  await record(`run:${runId}`, `/v1/runs/${runId}`)
  await record(`projection:${runId}`, `/v1/projections/${runId}`)

  if (options.includeObservability) {
    for (const node of nodes) {
      await record(
        `observability/context?target=${node.id}`,
        `/v1/observability/context?target=${encodeURIComponent(node.id)}`
      )
    }
  }
  if (options.includeStorage) {
    await record('storage', '/v1/storage')
  }
  if (options.includeProtection) {
    await record('protection?window=24h&refresh=false', '/v1/protection?window=24h&refresh=false')
  }
  return endpoints
}

// ---------------------------------------------------------------------------
// SQLite 行导出
// ---------------------------------------------------------------------------

function exportRows(databasePath) {
  const database = new DatabaseSync(databasePath, { readOnly: true })
  try {
    const runs = database
      .prepare(
        `SELECT id, source, requested_module, requested_target, status, queued_at, config_version,
                started_at, finished_at, error, valid
         FROM runs ORDER BY id`
      )
      .all()
      .map((row) => ({
        id: row.id,
        source: row.source,
        requestedModule: row.requested_module,
        requestedTarget: row.requested_target,
        status: row.status,
        queuedAt: row.queued_at,
        configVersion: row.config_version,
        startedAt: row.started_at,
        finishedAt: row.finished_at,
        error: row.error,
        valid: row.valid === 1
      }))

    const moduleResults = database
      .prepare(
        `SELECT run_id, module, status, error, exit_code, observed_at, raw_output, valid
         FROM module_results ORDER BY run_id, module`
      )
      .all()
      .map((row) => ({
        runId: row.run_id,
        module: row.module,
        status: row.status,
        error: row.error,
        exitCode: row.exit_code,
        observedAt: row.observed_at,
        rawOutput: row.raw_output,
        valid: row.valid === 1
      }))

    const targetResults = database
      .prepare(
        `SELECT run_id, module, target, status, error, observed_at
         FROM target_results ORDER BY run_id, module, target`
      )
      .all()
      .map((row) => ({
        runId: row.run_id,
        module: row.module,
        target: row.target,
        status: row.status,
        error: row.error,
        observedAt: row.observed_at
      }))

    const checkResults = database
      .prepare(
        `SELECT run_id, module, target, check_id, status, label, message
         FROM check_results ORDER BY run_id, module, target, check_id`
      )
      .all()
      .map((row) => ({
        runId: row.run_id,
        module: row.module,
        target: row.target,
        checkId: row.check_id,
        status: row.status,
        label: row.label,
        message: row.message
      }))

    const anomalyOccurrences = database
      .prepare(
        `SELECT id, module, target, check_id, opened_at, closed_at, last_status, last_run_id,
                acknowledged_at, ack_expires_at, ack_note
         FROM anomaly_occurrences ORDER BY id`
      )
      .all()
      .map((row) => ({
        id: row.id,
        module: row.module,
        target: row.target,
        checkId: row.check_id,
        openedAt: row.opened_at,
        closedAt: row.closed_at,
        lastStatus: row.last_status,
        lastRunId: row.last_run_id,
        acknowledgedAt: row.acknowledged_at,
        ackExpiresAt: row.ack_expires_at,
        ackNote: row.ack_note
      }))

    return { runs, moduleResults, targetResults, checkResults, anomalyOccurrences }
  } finally {
    database.close()
  }
}

// ---------------------------------------------------------------------------
// 夹具摘要与快照组装
// ---------------------------------------------------------------------------

function fixtureDigest() {
  // 只覆盖会影响采集结果的输入（inventory + checks + marker 适配器），
  // README/golden 等文档与产物不参与摘要。
  const hash = crypto.createHash('sha256')
  const files = [path.join(FIXTURE_ROOT, 'inventory.yaml')]
  const walk = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const filename = path.join(directory, entry.name)
      if (entry.isDirectory()) {
        walk(filename)
      } else if (entry.isFile()) {
        files.push(filename)
      }
    }
  }
  walk(path.join(FIXTURE_ROOT, 'checks'))
  walk(path.join(FIXTURE_ROOT, 'lib'))
  for (const filename of files.sort()) {
    hash.update(path.relative(FIXTURE_ROOT, filename))
    hash.update('\0')
    hash.update(fs.readFileSync(filename))
    hash.update('\0')
  }
  return `sha256:${hash.digest('hex')}`
}

function splitSnapshot(snapshot) {
  return {
    meta: {
      schemaVersion: GOLDEN_SCHEMA_VERSION,
      generatedAt: snapshot.generatedAt,
      fixtureDigest: snapshot.fixtureDigest,
      inventoryVersion: snapshot.inventoryVersion,
      runId: snapshot.runId,
      modules: snapshot.modules,
      endpointKeys: Object.keys(snapshot.endpoints).sort(),
      rowCounts: Object.fromEntries(
        Object.entries(snapshot.rows).map(([key, value]) => [key, Array.isArray(value) ? value.length : 0])
      )
    },
    endpoints: {
      schemaVersion: GOLDEN_SCHEMA_VERSION,
      runId: snapshot.runId,
      endpoints: snapshot.endpoints
    },
    rows: {
      schemaVersion: GOLDEN_SCHEMA_VERSION,
      rows: snapshot.rows
    }
  }
}

export function loadGolden(goldenDir = GOLDEN_DIR) {
  const endpointsFile = path.join(goldenDir, 'endpoints.json')
  const rowsFile = path.join(goldenDir, 'rows.json')
  if (!fs.existsSync(endpointsFile) || !fs.existsSync(rowsFile)) {
    return null
  }
  return {
    meta: fs.existsSync(path.join(goldenDir, 'meta.json')) ? readJsonFile(path.join(goldenDir, 'meta.json')) : null,
    endpoints: readJsonFile(endpointsFile),
    rows: readJsonFile(rowsFile)
  }
}

export function comparable(snapshot, options) {
  return {
    endpoints: normalizeEndpointKeys(snapshot.endpoints, options),
    rows: normalizeSnapshot(snapshot.rows, options)
  }
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

async function runOracle(options) {
  if (!fs.existsSync(path.join(FIXTURE_ROOT, 'inventory.yaml'))) {
    throw new Error(`夹具仓库不存在：${FIXTURE_ROOT}`)
  }
  const deadline = Date.now() + options.timeoutMs
  const buildDirs = []

  const autoDataDir = !options.dataDir
  const dataDir = options.dataDir ? path.resolve(options.dataDir) : fs.mkdtempSync(path.join(os.tmpdir(), 'nw-parity-data-'))
  fs.mkdirSync(dataDir, { recursive: true })
  const databasePath = path.join(dataDir, 'collector.db')
  if (fs.existsSync(databasePath)) {
    throw new Error(`数据目录已包含 collector.db，请使用空目录：${dataDir}`)
  }

  log(`[oracle] 构建 Go Collector（GOCACHE 临时目录）...`)
  const build = buildCollector(options)
  buildDirs.push(build.binDir, build.cacheDir)

  log(`[oracle] 启动 Collector：repo=${path.relative(REPO_ROOT, FIXTURE_ROOT)} data=${dataDir}`)
  const collector = startCollector(build.binary, dataDir, options)
  let endpoints
  let enqueued
  try {
    await waitForHealth(collector, Math.min(deadline, Date.now() + 30_000))
    enqueued = await createRun(collector.socketPath, options)
    log(`[oracle] run ${enqueued.id} 已入队（configVersion=${enqueued.configVersion}）`)
    const run = await waitForRun(collector.socketPath, enqueued.id, deadline)
    if (run.status !== 'finished') {
      throw new Error(`run ${enqueued.id} 未成功结束：${run.status} ${run.error ?? ''}`)
    }
    debug(options, `run ${enqueued.id} 结束，开始采集端点`)
    endpoints = await collectEndpoints(collector.socketPath, enqueued.id, options)
  } finally {
    await stopCollector(collector)
    if (options.verbose && collector.logs.length > 0) {
      process.stderr.write(`[oracle] Collector 日志：\n${collector.logs.join('')}`)
    }
  }

  // Collector 已退出（store.Close 会 checkpoint WAL），此时再只读打开同一个 DB
  // 导出确定性行，避免与正在写入的连接并发。
  const inventoryBody = endpoints.inventory.body
  const snapshot = {
    schemaVersion: GOLDEN_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    fixtureDigest: fixtureDigest(),
    inventoryVersion: inventoryBody?.config?.version ?? null,
    runId: enqueued.id,
    modules: (inventoryBody?.checks ?? []).map((binding) => binding.module),
    endpoints,
    rows: exportRows(databasePath)
  }

  const split = splitSnapshot(snapshot)
  const autoOutDir = !options.update && !options.outDir
  const outDir = options.update
    ? GOLDEN_DIR
    : options.outDir
      ? path.resolve(options.outDir)
      : fs.mkdtempSync(path.join(os.tmpdir(), 'nw-parity-out-'))
  fs.mkdirSync(outDir, { recursive: true })
  writeJsonFile(path.join(outDir, 'meta.json'), split.meta)
  writeJsonFile(path.join(outDir, 'endpoints.json'), split.endpoints)
  writeJsonFile(path.join(outDir, 'rows.json'), split.rows)
  log(`[oracle] 已写出：${outDir}`)

  let differences = 0
  if (!options.update) {
    const golden = loadGolden(GOLDEN_DIR)
    if (!golden) {
      throw new Error(`golden 不存在：${GOLDEN_DIR}，请先运行 node scripts/collector-oracle.js --update`)
    }
    if (golden.meta && golden.meta.fixtureDigest && golden.meta.fixtureDigest !== split.meta.fixtureDigest) {
      throw new Error(
        `golden 与夹具不一致（fixtureDigest ${golden.meta.fixtureDigest} != ${split.meta.fixtureDigest}），请运行 --update`
      )
    }
    const expected = comparable({ endpoints: golden.endpoints.endpoints, rows: golden.rows.rows }, options)
    const actual = comparable({ endpoints: split.endpoints.endpoints, rows: split.rows.rows }, options)
    const diffs = diffSnapshots(expected, actual)
    differences = diffs.length
    if (diffs.length > 0) {
      log(`[oracle] 与 golden 存在 ${diffs.length} 处差异：`)
      log(formatDiffs(diffs))
      throw new Error('oracle 结果与 golden 不一致')
    }
    log('[oracle] 与 golden 一致')
  }

  const summary = {
    ok: true,
    update: options.update,
    dataDir,
    outDir,
    runId: snapshot.runId,
    modules: split.meta.modules,
    endpointCount: split.meta.endpointKeys.length,
    rowCounts: split.meta.rowCounts,
    differences
  }
  if (autoDataDir) {
    // 调用方未显式提供数据目录时，除非 --keep，否则运行结束后清理。
    if (options.keep) {
      log(`[oracle] 保留数据目录：${dataDir}`)
    } else {
      fs.rmSync(dataDir, { recursive: true, force: true })
    }
  }
  if (autoOutDir && !options.keep) {
    fs.rmSync(outDir, { recursive: true, force: true })
  }
  for (const directory of buildDirs) {
    fs.rmSync(directory, { recursive: true, force: true })
  }
  if (options.json) {
    log(JSON.stringify(summary))
  }
  return summary
}

async function main() {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`${error.message}\n`)
    return 2
  }
  try {
    await runOracle(options)
    return 0
  } catch (error) {
    process.stderr.write(`[oracle] 失败：${error.message}\n`)
    return 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().then((code) => {
    process.exitCode = code
  })
}
