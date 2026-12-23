import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Store } from '../../lib/collector/store.js'
import { QueueError, RunQueue, validateRequest } from '../../lib/collector/runner.js'
import { executeScript as execute } from '../../lib/collector/executor.js'
import { createCollectorHost } from '../../scripts/fixtures/collector-host.js'

const ctx = await createCollectorHost()
test.after(() => ctx.fiber.dispose())
const executeScript = execute.bind(null, ctx)

const OBSERVED_AT = '2026-09-01T00:00:00Z'

// ---- 夹具 ----

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nestwatch-runner-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function openStore(t) {
  const store = Store.open(path.join(tempDir(t), 'collector.db'))
  t.after(() => store.close())
  return store
}

/** 夹具仓库：`checks/<module>/check.sh` 输出确定性 marker-v2 JSONL。 */
function tempRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nestwatch-repo-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

// 队列单测使用各自独立的固定脚本目录。真实快照目录由引擎集成测试覆盖。
const fixtureWorkspace = repo => (_inventory, run) => run(repo)

function inventoryOf(...checks) {
  return {
    schemaVersion: 2,
    sites: [],
    nodes: [],
    edges: [],
    checks: checks.map(({ module, targets }) => ({
      module,
      conf: `checks/${module}/hosts.conf`,
      targets
    }))
  }
}

/** 可变配置快照源，形状与 `config-snapshot.ts` 的 SnapshotManager 一致。 */
function inventorySource() {
  let snapshot = null
  return {
    set(version, inventory, ok = true) {
      snapshot = { version, inventory, ok }
    },
    clear() {
      snapshot = null
    },
    currentInventorySnapshot() {
      return snapshot
    }
  }
}

function jsonlModule(module, targets, options = {}) {
  const { observedAt = OBSERVED_AT, status = 'ok', exitCode = 0, targetError = null, moduleError = null } = options
  const events = [{ schemaVersion: 2, type: 'module_start', module }]
  for (const target of targets) {
    events.push({ schemaVersion: 2, type: 'target_start', module, collectorTarget: target, observedAt })
    events.push({
      schemaVersion: 2,
      type: 'check',
      module,
      collectorTarget: target,
      checkId: `${module}.${target}.ready`,
      label: 'Ready',
      message: 'ok',
      status
    })
    events.push({
      schemaVersion: 2,
      type: 'target_end',
      module,
      collectorTarget: target,
      observedAt,
      status,
      error: targetError
    })
  }
  events.push({ schemaVersion: 2, type: 'module_end', module, status, exitCode, error: moduleError })
  return `${events.map((event) => JSON.stringify(event)).join('\n')}\n`
}

/** 写入一个输出固定 JSONL 的 check.sh；退出码与 module_end.exitCode 保持一致。 */
function writeJsonlCheck(repo, module, targets, options = {}) {
  const dir = path.join(repo, 'checks', module)
  fs.mkdirSync(dir, { recursive: true })
  const fixture = path.join(dir, 'fixture.jsonl')
  fs.writeFileSync(fixture, jsonlModule(module, targets, options))
  const exitCode = options.exitCode ?? 0
  fs.writeFileSync(path.join(dir, 'check.sh'), `#!/bin/sh\ncat '${fixture}'\nexit ${exitCode}\n`, { mode: 0o755 })
}

function writeCheckBody(repo, module, body) {
  const dir = path.join(repo, 'checks', module)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'check.sh'), body, { mode: 0o755 })
}

/** 记录实际执行的模块名，然后交给真实 executor 执行。 */
function recordingExecutor(record) {
  return async (file, args, timeoutMs, signal) => {
    record.push(path.basename(path.dirname(file)))
    return executeScript(file, args, timeoutMs, signal)
  }
}

/** 可阻塞第一次执行的执行器，用于测试队列串行、位置与关闭取消。 */
function createGate() {
  let markStarted
  const started = new Promise((resolve) => {
    markStarted = resolve
  })
  let markReleased
  const released = new Promise((resolve) => {
    markReleased = resolve
  })
  let first = true
  return {
    started,
    release() {
      markReleased()
    },
    async enter(signal) {
      if (!first) return signal?.aborted !== true
      first = false
      markStarted()
      await Promise.race([
        released,
        new Promise((resolve) => {
          if (signal?.aborted) return resolve()
          signal?.addEventListener('abort', () => resolve(), { once: true })
        })
      ])
      return signal?.aborted !== true
    }
  }
}

function gatedExecutor(gate, record) {
  return async (file, args, timeoutMs, signal) => {
    record?.push(path.basename(path.dirname(file)))
    const proceed = await gate.enter(signal)
    if (!proceed) {
      return { stdout: '', stderr: '', exitCode: -1, timedOut: false, canceled: true, startError: null }
    }
    return executeScript(file, args, timeoutMs, signal)
  }
}

async function waitFor(predicate, message, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(message)
}

/** 等 run 离开 queued/running 状态，返回最终落库的 run。 */
async function waitRun(store, id, timeoutMs = 5000) {
  await waitFor(() => {
    const run = store.getRun(id)
    return run !== null && run.status !== 'queued' && run.status !== 'running'
  }, `run ${id} 未结束`, timeoutMs)
  return store.getRun(id)
}

function isQueueError(code) {
  return (error) => error instanceof QueueError && error.code === code
}

// ---- validateRequest ----

test('validateRequest 拒绝未绑定 target、未知 module 与前后空白', () => {
  const inventory = inventoryOf({ module: 'adguard-home', targets: ['lab-dns'] })
  assert.doesNotThrow(() => validateRequest({}, inventory))
  assert.doesNotThrow(() => validateRequest({ module: 'adguard-home' }, inventory))
  assert.doesNotThrow(() => validateRequest({ module: 'adguard-home', target: 'lab-dns' }, inventory))
  assert.throws(() => validateRequest({ target: 'lab-dns' }, inventory), /module/)
  assert.throws(() => validateRequest({ module: 'adguard-home', target: 'other' }, inventory), /未绑定/)
  assert.throws(() => validateRequest({ module: 'unknown' }, inventory), /未知 module/)
  assert.throws(() => validateRequest({ module: ' adguard-home ' }, inventory), /未知 module/)
})

// ---- 队列顺序与落库 ----

test('手动 run 优先于定时 run，并把 module/target 结果落库', async (t) => {
  const repo = tempRepo(t)
  const store = openStore(t)
  writeJsonlCheck(repo, 'scheduled', ['target'])
  writeJsonlCheck(repo, 'manual', ['target'])
  const inventory = inventoryOf(
    { module: 'scheduled', targets: ['target'] },
    { module: 'manual', targets: ['target'] }
  )
  const source = inventorySource()
  source.set('inventory-v2-sha256-abc', inventory)
  const executed = []
  const queue = new RunQueue(store, source, fixtureWorkspace(repo), 5000, recordingExecutor(executed))

  const scheduled = await queue.enqueue({ module: 'scheduled' }, 'scheduled')
  const manual = await queue.enqueue({ module: 'manual' }, 'manual')
  assert.equal(scheduled.position, 1)
  assert.equal(manual.position, 1)
  assert.equal(scheduled.configVersion, 'inventory-v2-sha256-abc')
  assert.equal(manual.configVersion, 'inventory-v2-sha256-abc')
  assert.equal(store.getRun(manual.id).status, 'queued')
  assert.equal(store.queuedRuns().length, 2)

  queue.start()
  const manualRun = await waitRun(store, manual.id)
  const scheduledRun = await waitRun(store, scheduled.id)
  await queue.close()

  assert.deepEqual(executed, ['manual', 'scheduled'])
  assert.equal(manualRun.status, 'finished')
  assert.equal(manualRun.valid, true)
  assert.equal(manualRun.error, null)
  assert.notEqual(manualRun.startedAt, null)
  assert.notEqual(manualRun.finishedAt, null)
  assert.equal(scheduledRun.status, 'finished')
  assert.equal(scheduledRun.valid, true)
  assert.equal(store.runningRun(), null)

  const latest = store.latestTarget('manual', 'target')
  assert.equal(latest.result.status, 'ok')
  assert.equal(latest.result.error, null)
  assert.match(latest.rawOutput, /"type":"module_end"/)
  assert.equal(store.checks(manualRun.id, 'manual', 'target').length, 1)
})

test('配置版本为空时拒绝入队，不用占位版本创建 run', async (t) => {
  const repo = tempRepo(t)
  const store = openStore(t)
  writeJsonlCheck(repo, 'adguard-home', ['lab-dns'])
  const source = inventorySource()
  source.set('', inventoryOf({ module: 'adguard-home', targets: ['lab-dns'] }))
  const queue = new RunQueue(store, source, fixtureWorkspace(repo), 5000, recordingExecutor([]))
  await assert.rejects(queue.enqueue({ module: 'adguard-home' }, 'manual'), /run 缺少配置版本/)
  assert.equal(store.latestRun(), null)
})

test('降级的配置快照拒绝入队且不创建 run', async (t) => {
  const repo = tempRepo(t)
  const store = openStore(t)
  const inventory = inventoryOf({ module: 'adguard-home', targets: ['lab-dns'] })
  const source = inventorySource()
  const queue = new RunQueue(store, source, fixtureWorkspace(repo), 1000, recordingExecutor([]))

  await assert.rejects(queue.enqueue({}, 'manual'), isQueueError('config_degraded'))
  source.set('version-lkg', inventory, false)
  await assert.rejects(queue.enqueue({}, 'manual'), isQueueError('config_degraded'))
  assert.equal(store.queuedRuns().length, 0)
})

test('非法请求以 invalid_run_request 拒绝且不创建 run', async (t) => {
  const repo = tempRepo(t)
  const store = openStore(t)
  const inventory = inventoryOf({ module: 'adguard-home', targets: ['lab-dns'] })
  const source = inventorySource()
  source.set('version-a', inventory)
  const queue = new RunQueue(store, source, fixtureWorkspace(repo), 1000, recordingExecutor([]))
  await assert.rejects(
    queue.enqueue({ module: 'adguard-home', target: 'other' }, 'manual'),
    isQueueError('invalid_run_request')
  )
  await assert.rejects(queue.enqueue({ target: 'lab-dns' }, 'manual'), isQueueError('invalid_run_request'))
  assert.equal(store.queuedRuns().length, 0)
})

// ---- 定时去重 ----

test('定时巡检按配置版本与范围去重，手动入队不受影响', async (t) => {
  const repo = tempRepo(t)
  const store = openStore(t)
  writeJsonlCheck(repo, 'adguard-home', ['lab-dns'])
  const inventory = inventoryOf({ module: 'adguard-home', targets: ['lab-dns'] })
  const source = inventorySource()
  source.set('version-a', inventory)
  const queue = new RunQueue(store, source, fixtureWorkspace(repo), 5000, recordingExecutor([]))

  const first = await queue.enqueue({}, 'scheduled')
  assert.equal(first.position, 1)
  await assert.rejects(queue.enqueue({}, 'scheduled'), isQueueError('scheduled_duplicate'))

  // 不同 module/target 范围不算重复。
  await queue.enqueue({ module: 'adguard-home' }, 'scheduled')
  await queue.enqueue({ module: 'adguard-home', target: 'lab-dns' }, 'scheduled')
  await assert.rejects(queue.enqueue({ module: 'adguard-home' }, 'scheduled'), isQueueError('scheduled_duplicate'))

  // 配置版本变化后允许重新调度。
  source.set('version-b', inventory)
  await queue.enqueue({ module: 'adguard-home' }, 'scheduled')

  // 手动巡检永远允许。
  await queue.enqueue({}, 'manual')
  assert.equal(store.queuedRuns().length, 5)
})

test('运行中的定时 run 参与去重，队列位置包含正在执行的 run', async (t) => {
  const repo = tempRepo(t)
  const store = openStore(t)
  writeJsonlCheck(repo, 'adguard-home', ['lab-dns'])
  const inventory = inventoryOf({ module: 'adguard-home', targets: ['lab-dns'] })
  const source = inventorySource()
  source.set('version-a', inventory)
  const gate = createGate()
  const queue = new RunQueue(store, source, fixtureWorkspace(repo), 5000, gatedExecutor(gate))

  const running = await queue.enqueue({}, 'scheduled')
  queue.start()
  await gate.started
  assert.equal(store.getRun(running.id).status, 'running')
  assert.equal(store.runningRun().id, running.id)
  await assert.rejects(queue.enqueue({}, 'scheduled'), isQueueError('scheduled_duplicate'))

  const manual = await queue.enqueue({ module: 'adguard-home' }, 'manual')
  assert.equal(manual.position, 2)
  const scheduled = await queue.enqueue({ module: 'adguard-home', target: 'lab-dns' }, 'scheduled')
  assert.equal(scheduled.position, 3)

  gate.release()
  assert.equal((await waitRun(store, running.id)).status, 'finished')
  assert.equal((await waitRun(store, manual.id)).status, 'finished')
  assert.equal((await waitRun(store, scheduled.id)).status, 'finished')
  await queue.close()
})

// ---- 配置快照锁定 ----

test('排队中的 run 保持入队时的配置快照', async (t) => {
  const repo = tempRepo(t)
  const store = openStore(t)
  writeJsonlCheck(repo, 'old', ['target'])
  writeJsonlCheck(repo, 'new', ['target'])
  const oldInventory = inventoryOf({ module: 'old', targets: ['target'] })
  const newInventory = inventoryOf({ module: 'new', targets: ['target'] })
  const source = inventorySource()
  source.set('version-old', oldInventory)
  const executed = []
  const queue = new RunQueue(store, source, fixtureWorkspace(repo), 5000, recordingExecutor(executed))

  const oldRun = await queue.enqueue({}, 'scheduled')
  source.set('version-new', newInventory)
  const newRun = await queue.enqueue({}, 'scheduled')
  assert.equal(oldRun.configVersion, 'version-old')
  assert.equal(newRun.configVersion, 'version-new')

  queue.start()
  assert.equal((await waitRun(store, oldRun.id)).status, 'finished')
  assert.equal((await waitRun(store, newRun.id)).status, 'finished')
  await queue.close()

  assert.deepEqual(executed, ['old', 'new'])
  assert.equal(store.getRun(oldRun.id).configVersion, 'version-old')
  assert.equal(store.getRun(newRun.id).configVersion, 'version-new')
})

test('运行中的 run 保持入队时的配置版本', async (t) => {
  const repo = tempRepo(t)
  const store = openStore(t)
  writeJsonlCheck(repo, 'old', ['target'])
  writeJsonlCheck(repo, 'new', ['target'])
  const oldInventory = inventoryOf({ module: 'old', targets: ['target'] })
  const newInventory = inventoryOf({ module: 'new', targets: ['target'] })
  const source = inventorySource()
  source.set('version-old', oldInventory)
  const gate = createGate()
  const executed = []
  const queue = new RunQueue(store, source, fixtureWorkspace(repo), 5000, gatedExecutor(gate, executed))

  const oldRun = await queue.enqueue({}, 'manual')
  queue.start()
  await gate.started
  source.set('version-new', newInventory)
  gate.release()
  const newRun = await queue.enqueue({}, 'scheduled')

  assert.equal((await waitRun(store, oldRun.id)).status, 'finished')
  assert.equal((await waitRun(store, newRun.id)).status, 'finished')
  await queue.close()

  assert.deepEqual(executed, ['old', 'new'])
  assert.equal(store.getRun(oldRun.id).configVersion, 'version-old')
  assert.equal(store.getRun(newRun.id).configVersion, 'version-new')
})

// ---- 关闭语义 ----

test('关闭队列会取消运行中的 run、标记排队 run 并拒绝新任务', async (t) => {
  const repo = tempRepo(t)
  const store = openStore(t)
  writeJsonlCheck(repo, 'adguard-home', ['lab-dns'])
  const inventory = inventoryOf({ module: 'adguard-home', targets: ['lab-dns'] })
  const source = inventorySource()
  source.set('version-a', inventory)
  const gate = createGate()
  const queue = new RunQueue(store, source, fixtureWorkspace(repo), 5000, gatedExecutor(gate))

  const running = await queue.enqueue({}, 'manual')
  const queued = await queue.enqueue({}, 'scheduled')
  queue.start()
  await gate.started
  await queue.close()

  const runningRun = store.getRun(running.id)
  assert.equal(runningRun.status, 'failed')
  assert.equal(runningRun.valid, false)
  assert.match(runningRun.error, /collector_shutdown/)
  const runningTarget = store.latestTarget('adguard-home', 'lab-dns')
  assert.equal(runningTarget.result.status, 'fail')
  assert.equal(runningTarget.result.error, 'collector_shutdown')

  const queuedRun = store.getRun(queued.id)
  assert.equal(queuedRun.status, 'failed')
  assert.equal(queuedRun.error, 'collector_shutdown')
  assert.equal(store.runningRun(), null)
  assert.equal(store.queuedRuns().length, 0)

  await assert.rejects(queue.enqueue({}, 'manual'), isQueueError('queue_closed'))
  await queue.close()
})

// ---- 脚本级失败分类 ----

test('脚本超时写入 timeout 失败分类', async (t) => {
  const repo = tempRepo(t)
  const store = openStore(t)
  writeCheckBody(repo, 'adguard-home', '#!/bin/sh\nsleep 30\n')
  const source = inventorySource()
  source.set('version-a', inventoryOf({ module: 'adguard-home', targets: ['lab-dns'] }))
  const queue = new RunQueue(store, source, fixtureWorkspace(repo), 150, executeScript)

  const enqueued = await queue.enqueue({ module: 'adguard-home' }, 'manual')
  queue.start()
  const run = await waitRun(store, enqueued.id)
  await queue.close()

  assert.equal(run.status, 'failed')
  assert.equal(run.valid, false)
  assert.match(run.error, /^adguard-home:timeout/)
  const target = store.latestTarget('adguard-home', 'lab-dns')
  assert.equal(target.result.status, 'fail')
  assert.equal(target.result.error, 'timeout')
})

test('契约解析失败写入 invalid_output 失败分类', async (t) => {
  const repo = tempRepo(t)
  const store = openStore(t)
  writeCheckBody(repo, 'adguard-home', "#!/bin/sh\necho 'not-jsonl'\nexit 1\n")
  const source = inventorySource()
  source.set('version-a', inventoryOf({ module: 'adguard-home', targets: ['lab-dns'] }))
  const queue = new RunQueue(store, source, fixtureWorkspace(repo), 5000, executeScript)

  const enqueued = await queue.enqueue({ module: 'adguard-home' }, 'manual')
  queue.start()
  const run = await waitRun(store, enqueued.id)
  await queue.close()

  assert.equal(run.status, 'failed')
  assert.match(run.error, /^adguard-home:invalid_output:/)
  const target = store.latestTarget('adguard-home', 'lab-dns')
  assert.equal(target.result.error, 'invalid_output')
  assert.match(target.rawOutput, /not-jsonl/)
})

test('脚本无法启动写入 process_start 失败分类', async (t) => {
  const repo = tempRepo(t)
  const store = openStore(t)
  const source = inventorySource()
  source.set('version-a', inventoryOf({ module: 'adguard-home', targets: ['lab-dns'] }))
  const queue = new RunQueue(store, source, fixtureWorkspace(repo), 5000, executeScript)

  const enqueued = await queue.enqueue({ module: 'adguard-home' }, 'manual')
  queue.start()
  const run = await waitRun(store, enqueued.id)
  await queue.close()

  assert.equal(run.status, 'failed')
  assert.match(run.error, /^adguard-home:process_start/)
  const target = store.latestTarget('adguard-home', 'lab-dns')
  assert.equal(target.result.error, 'process_start')
  assert.match(target.rawOutput, /ENOENT/)
})

test('target 级错误落库后 run 失败，但模块结果保持契约有效', async (t) => {
  const repo = tempRepo(t)
  const store = openStore(t)
  writeJsonlCheck(repo, 'adguard-home', ['lab-dns'], {
    status: 'fail',
    exitCode: 2,
    targetError: 'collector_error',
    moduleError: 'collector_error'
  })
  const source = inventorySource()
  source.set('version-a', inventoryOf({ module: 'adguard-home', targets: ['lab-dns'] }))
  const queue = new RunQueue(store, source, fixtureWorkspace(repo), 5000, executeScript)

  const enqueued = await queue.enqueue({ module: 'adguard-home' }, 'manual')
  queue.start()
  const run = await waitRun(store, enqueued.id)
  await queue.close()

  assert.equal(run.status, 'failed')
  assert.equal(run.error, 'adguard-home:collector_error')
  assert.equal(run.valid, false)
  const target = store.latestTarget('adguard-home', 'lab-dns')
  assert.equal(target.result.status, 'fail')
  assert.equal(target.result.error, 'collector_error')
})

test('检查项失败但契约完整时 run 完成且 valid 为真', async (t) => {
  const repo = tempRepo(t)
  const store = openStore(t)
  writeJsonlCheck(repo, 'adguard-home', ['lab-dns'], { status: 'fail', exitCode: 2 })
  const source = inventorySource()
  source.set('version-a', inventoryOf({ module: 'adguard-home', targets: ['lab-dns'] }))
  const queue = new RunQueue(store, source, fixtureWorkspace(repo), 5000, executeScript)

  const enqueued = await queue.enqueue({ module: 'adguard-home' }, 'manual')
  queue.start()
  const run = await waitRun(store, enqueued.id)
  await queue.close()

  assert.equal(run.status, 'finished')
  assert.equal(run.valid, true)
  assert.equal(run.error, null)
  const target = store.latestTarget('adguard-home', 'lab-dns')
  assert.equal(target.result.status, 'fail')
  assert.equal(target.result.error, null)
})

test('未绑定任何模块的 run 完成且无结果', async (t) => {
  const repo = tempRepo(t)
  const store = openStore(t)
  const source = inventorySource()
  source.set('version-a', inventoryOf())
  const queue = new RunQueue(store, source, fixtureWorkspace(repo), 5000, executeScript)

  const enqueued = await queue.enqueue({}, 'scheduled')
  queue.start()
  const run = await waitRun(store, enqueued.id)
  await queue.close()

  assert.equal(run.status, 'finished')
  assert.equal(run.valid, false)
  assert.equal(run.error, null)
})
