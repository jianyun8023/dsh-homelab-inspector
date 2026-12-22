#!/usr/bin/env node
// collector-parity.js - Go Collector 与 TS 采集引擎的逐字段对拍
//
// 工作方式：
//   1. 先确认 TS 引擎入口可用（默认 import ../lib/collector/engine.js 的导出）；
//   2. 运行 scripts/collector-oracle.js（临时数据目录）生成同一份 Go 基线；
//   3. 把同一个 dataDir / collector.db 交给 TS 引擎，让它输出同样的端点 JSON 与
//      runs/module_results/target_results/check_results/anomaly_occurrences 行；
//   4. 归一化 generatedAt、lastRun、时间相关字段后与 golden 逐字段比较，
//      打印差异路径；0 = 一致，1 = 有差异或执行失败，2 = TS 引擎未就绪。
//
// TS 引擎入口契约（Phase 1 接线点）：
//   ../lib/collector/engine.js 需要导出以下之一：
//
//   A) export async function collectParitySnapshot(settings): Promise<{ endpoints, rows }>
//      settings = {
//        repoRoot, dataDir, databasePath, inventoryPath,
//        runId, modules, endpointKeys
//      }
//      endpoints: { [key]: { status, body } }，key 必须与 oracle 的 golden 一致；
//      rows: { runs, moduleResults, targetResults, checkResults, anomalyOccurrences }，
//            字段使用 camelCase（与 golden/rows.json 一致），valid 用 boolean。
//
//   B) export async function createParityEngine(settings): Promise<{
//        endpoints(): Promise<Record<string, {status, body}>> | Record<string, {status, body}>,
//        rows(): Promise<rows> | rows,
//        close?(): Promise<void> | void
//      }>
//
//   也可以通过 --engine-cmd 注入外部命令：命令从 stdin 读取 settings JSON，
//   向 stdout 输出 { endpoints, rows }。
//
// 用法：
//   node scripts/collector-parity.js
//   node scripts/collector-parity.js --engine-cmd 'node ./my-ts-engine.js'
//   node scripts/collector-parity.js --golden test/fixtures/collector-parity/golden
//   node scripts/collector-parity.js --data-dir /tmp/parity-data   # 复用已生成的 DB
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  FIXTURE_ROOT,
  GOLDEN_DIR,
  comparable,
  diffSnapshots,
  formatDiffs,
  loadGolden,
  normalizeEndpointKeys,
  normalizeSnapshot
} from './collector-oracle.js'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const PACKAGE_ROOT = path.resolve(SCRIPT_DIR, '..')
const ORACLE_SCRIPT = path.join(SCRIPT_DIR, 'collector-oracle.js')
const DEFAULT_ENGINE_PATH = path.join(PACKAGE_ROOT, 'lib', 'collector', 'engine.js')

const NOT_READY_EXIT = 2
const FAIL_EXIT = 1

function parseArgs(argv) {
  const options = {
    goldenDir: GOLDEN_DIR,
    enginePath: DEFAULT_ENGINE_PATH,
    engineCmd: '',
    dataDir: '',
    includeStorage: false,
    includeProtection: false,
    includeObservability: true,
    normalizeRunIds: false,
    keep: false,
    json: false,
    verbose: false,
    timeoutMs: 180_000
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    switch (arg) {
      case '--golden':
        options.goldenDir = path.resolve(requireValue(argv, ++index, '--golden'))
        break
      case '--engine':
        options.enginePath = path.resolve(requireValue(argv, ++index, '--engine'))
        break
      case '--engine-cmd':
        options.engineCmd = requireValue(argv, ++index, '--engine-cmd')
        break
      case '--data-dir':
        options.dataDir = path.resolve(requireValue(argv, ++index, '--data-dir'))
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
      case '--timeout':
        options.timeoutMs = Number(requireValue(argv, ++index, '--timeout')) * 1000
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
  console.log(`用法：node scripts/collector-parity.js [选项]

选项：
  --golden <dir>         golden 目录（默认 test/fixtures/collector-parity/golden）
  --engine <file>        TS 引擎入口（默认 ../lib/collector/engine.js）
  --engine-cmd <cmd>     用外部命令替代默认引擎入口
  --data-dir <dir>       复用已有数据目录（不再运行 oracle）
  --include-storage      比较 /v1/storage
  --include-protection   比较 /v1/protection
  --no-observability     跳过 /v1/observability/context
  --normalize-run-id     比较时把 runId 归一化为 <runId>
  --keep                 保留临时目录
  --json                 输出机器可读摘要
  --verbose              打印 oracle / 引擎输出
  --timeout <seconds>    等待 oracle 完成的总超时，默认 180
`)
}

function log(message) {
  process.stdout.write(`${message}\n`)
}

function fail(message) {
  process.stderr.write(`[parity] ${message}\n`)
}

function notReady(message) {
  process.stderr.write(`[parity] TS 引擎未就绪：${message}\n`)
  process.exitCode = NOT_READY_EXIT
}

// ---------------------------------------------------------------------------
// TS 引擎入口
// ---------------------------------------------------------------------------

async function resolveEngine(options) {
  if (options.engineCmd) {
    return { kind: 'command', command: options.engineCmd }
  }
  if (!fs.existsSync(options.enginePath)) {
    throw new NotReadyError(`${options.enginePath} 不存在（Phase 1 待接入）`)
  }
  let module
  try {
    module = await import(pathToFileURL(options.enginePath).href)
  } catch (error) {
    throw new NotReadyError(`无法 import ${options.enginePath}：${error.message}`)
  }
  if (typeof module.collectParitySnapshot === 'function') {
    return { kind: 'snapshot', module }
  }
  if (typeof module.createParityEngine === 'function') {
    return { kind: 'engine', module }
  }
  throw new NotReadyError(
    `${options.enginePath} 未导出 collectParitySnapshot 或 createParityEngine（对拍入口待接入）`
  )
}

class NotReadyError extends Error {}

function engineSettings(options, dataDir, golden) {
  return {
    repoRoot: FIXTURE_ROOT,
    dataDir,
    databasePath: path.join(dataDir, 'collector.db'),
    inventoryPath: path.join(FIXTURE_ROOT, 'inventory.yaml'),
    runId: golden?.meta?.runId ?? null,
    modules: golden?.meta?.modules ?? [],
    endpointKeys: golden?.meta?.endpointKeys ?? [],
    includeStorage: options.includeStorage,
    includeProtection: options.includeProtection,
    includeObservability: options.includeObservability
  }
}

async function collectFromEngine(engine, settings) {
  if (engine.kind === 'command') {
    const output = await runEngineCommand(engine.command, settings)
    return normalizeEngineOutput(output)
  }
  if (engine.kind === 'snapshot') {
    const value = await engine.module.collectParitySnapshot(settings)
    return normalizeEngineOutput(value)
  }
  const instance = await engine.module.createParityEngine(settings)
  try {
    const endpoints = typeof instance.endpoints === 'function' ? await instance.endpoints() : instance.endpoints
    const rows = typeof instance.rows === 'function' ? await instance.rows() : instance.rows
    return normalizeEngineOutput({ endpoints, rows })
  } finally {
    if (instance && typeof instance.close === 'function') {
      await instance.close()
    }
  }
}

function runEngineCommand(command, settings) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, {
      shell: true,
      cwd: PACKAGE_ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`--engine-cmd 退出码 ${code}：\n${stderr || stdout}`))
        return
      }
      try {
        resolve(JSON.parse(stdout))
      } catch (error) {
        reject(new Error(`--engine-cmd 输出不是 JSON：${error.message}\n${stdout}`))
      }
    })
    child.stdin.end(JSON.stringify(settings))
  })
}

function normalizeEngineOutput(value) {
  if (!value || typeof value !== 'object') {
    throw new Error('TS 引擎没有返回 { endpoints, rows } 对象')
  }
  const endpoints = value.endpoints
  const rows = value.rows
  if (!endpoints || typeof endpoints !== 'object') {
    throw new Error('TS 引擎输出缺少 endpoints')
  }
  if (!rows || typeof rows !== 'object') {
    throw new Error('TS 引擎输出缺少 rows')
  }
  const normalizedEndpoints = {}
  for (const [key, entry] of Object.entries(endpoints)) {
    if (entry && typeof entry === 'object' && 'status' in entry && 'body' in entry) {
      normalizedEndpoints[key] = { status: entry.status, body: entry.body }
    } else {
      normalizedEndpoints[key] = { status: 200, body: entry }
    }
  }
  for (const key of ['runs', 'moduleResults', 'targetResults', 'checkResults', 'anomalyOccurrences']) {
    if (!Array.isArray(rows[key])) {
      throw new Error(`TS 引擎 rows 缺少数组 ${key}`)
    }
  }
  return { endpoints: normalizedEndpoints, rows }
}

// ---------------------------------------------------------------------------
// oracle 调用
// ---------------------------------------------------------------------------

function runOracle(options, dataDir, outDir) {
  const args = [
    ORACLE_SCRIPT,
    '--data-dir',
    dataDir,
    '--out',
    outDir,
    '--json',
    '--timeout',
    String(Math.round(options.timeoutMs / 1000))
  ]
  if (options.includeStorage) args.push('--include-storage')
  if (options.includeProtection) args.push('--include-protection')
  if (!options.includeObservability) args.push('--no-observability')
  if (options.normalizeRunIds) args.push('--normalize-run-id')
  if (options.verbose) args.push('--verbose')

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: PACKAGE_ROOT,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += chunk
      if (options.verbose) process.stdout.write(chunk)
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
      if (options.verbose) process.stderr.write(chunk)
    })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`oracle 失败（exit ${code}）：\n${stderr}${stdout}`))
        return
      }
      const summary = parseOracleSummary(stdout)
      if (!summary) {
        reject(new Error(`oracle 没有输出可解析的 --json 摘要：\n${stdout}`))
        return
      }
      resolve(summary)
    })
  })
}

function parseOracleSummary(stdout) {
  const lines = stdout.trim().split('\n')
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].trim()
    if (!line.startsWith('{')) {
      continue
    }
    try {
      const value = JSON.parse(line)
      if (value && value.ok === true && typeof value.dataDir === 'string') {
        return value
      }
    } catch {
      // 继续向前找
    }
  }
  return null
}

// ---------------------------------------------------------------------------
// 比较
// ---------------------------------------------------------------------------

function compareWithGolden(options, golden, actual) {
  const expected = comparable(
    { endpoints: golden.endpoints.endpoints, rows: golden.rows.rows },
    options
  )
  const normalizedActual = {
    endpoints: normalizeEndpointKeys(actual.endpoints, options),
    rows: normalizeSnapshot(actual.rows, options)
  }
  const diffs = diffSnapshots(expected, normalizedActual)
  if (diffs.length > 0) {
    log(`[parity] 与 golden 存在 ${diffs.length} 处差异：`)
    log(formatDiffs(diffs))
    return diffs
  }
  log('[parity] 端点与 SQLite 行与 golden 完全一致')
  return []
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

async function main() {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    fail(error.message)
    return 2
  }

  const golden = loadGolden(options.goldenDir)
  if (!golden) {
    fail(`golden 不存在：${options.goldenDir}，请先运行 node scripts/collector-oracle.js --update`)
    return FAIL_EXIT
  }

  let engine
  try {
    engine = await resolveEngine(options)
  } catch (error) {
    if (error instanceof NotReadyError) {
      notReady(error.message)
      return NOT_READY_EXIT
    }
    throw error
  }

  const temporary = []
  let dataDir = options.dataDir
  let oracleSummary = null
  try {
    if (!dataDir) {
      dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-parity-shared-'))
      temporary.push(dataDir)
      const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-parity-go-'))
      temporary.push(outDir)
      log('[parity] 运行 Go oracle 生成同一份 DB 基线...')
      oracleSummary = await runOracle(options, dataDir, outDir)
      log(`[parity] oracle 完成：run=${oracleSummary.runId} endpoints=${oracleSummary.endpointCount}`)
    } else {
      log(`[parity] 复用数据目录：${dataDir}`)
    }

    const settings = engineSettings(options, dataDir, golden)
    if (oracleSummary && oracleSummary.runId !== settings.runId && settings.runId !== null) {
      settings.runId = oracleSummary.runId
    }

    log('[parity] 调用 TS 引擎读取同一 DB...')
    let actual
    try {
      actual = await collectFromEngine(engine, settings)
    } catch (error) {
      if (/not_ready|未就绪|尚未接线|EngineUnavailable|engine_not_ready/.test(String(error.message))) {
        notReady(String(error.message))
        return NOT_READY_EXIT
      }
      throw error
    }

    const diffs = compareWithGolden(options, golden, actual)
    const summary = {
      ok: diffs.length === 0,
      dataDir,
      runId: settings.runId,
      goldenDir: options.goldenDir,
      engine: options.engineCmd || options.enginePath,
      differences: diffs.length
    }
    if (options.json) {
      log(JSON.stringify(summary))
    }
    return diffs.length === 0 ? 0 : FAIL_EXIT
  } catch (error) {
    fail(error.message)
    return FAIL_EXIT
  } finally {
    if (!options.keep) {
      for (const directory of temporary) {
        fs.rmSync(directory, { recursive: true, force: true })
      }
    } else if (temporary.length > 0) {
      log(`[parity] 保留临时目录：${temporary.join(', ')}`)
    }
  }
}

main()
  .then((code) => {
    process.exitCode = code
  })
  .catch((error) => {
    fail(error.stack || error.message)
    process.exitCode = FAIL_EXIT
  })
