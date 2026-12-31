/**
 * Protection 来源与刷新编排测试（task-8）。
 *
 * 覆盖：
 * - 计划时间（时区/多时刻/间隔/无效时区）与 Go `clockPattern` 的既有边界；
 * - Proxmox/PBS：ok/warn/fail/unknown、对象级失败、缺失对象覆盖缺口、父任务日志、
 *   配置漂移、配置缺失、解码失败、任务日志读取失败；
 * - Argo CD：Synced/Healthy 为 ok、OutOfSync 为 warn、Degraded 为 fail、空列表 unknown；
 * - Reflector：元数据 Accept 协商、分页、注解过滤、拒绝全量回退、假 Unix Socket proxy
 *   生命周期；真实 kubectl 集成测试在不可用时 skip；
 * - Scrutiny：collectorDate/设备状态/RPO、缺失对象、未配置客户端；
 * - Collector：落库、失败显式上报、超时继续、并发拒绝、快照去重（A→B→A）、
 *   恢复验证 never_verified 保留。
 *
 * 所有断言只证明测试覆盖的行为；没有连接 Homelab PVE/Kubernetes/Scrutiny 真机，
 * 真机结论不在本文件范围内。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { createCollectorHost } from '../../scripts/fixtures/collector-host.js'
import { Store } from '../../lib/collector/store.js'
import { ProtectionCollector, ProtectionRefreshError, ProtectionRefreshInProgressError } from '../../lib/collector/sources/protection.js'
import { createCommandRunner } from '../../lib/collector/sources/protection-command.js'
import { buildProtectionOverview } from '../../lib/collector/projection/protection.js'
import { nextAt, previousAt } from '../../lib/collector/sources/protection-time.js'
import { scheduleTimes } from '../../lib/collector/projection/schedule.js'
import { ProxmoxSource } from '../../lib/collector/sources/proxmox-pbs.js'
import { ArgoCDSource } from '../../lib/collector/sources/argocd.js'
import { ReflectorSource, createUnixHttpClient, fetchReflectorMetadata, readReflectorMetadata } from '../../lib/collector/sources/reflector.js'
import { ScrutinySource } from '../../lib/collector/sources/scrutiny-telemetry.js'

const ctx = await createCollectorHost()
test.after(() => ctx.fiber.dispose())

const NOW = new Date('2026-08-28T04:00:00Z')
const METADATA_ACCEPT = 'application/json;as=PartialObjectMetadataList;g=meta.k8s.io;v=v1'

// ---- 夹具与工具 ----

/** 与 Store 落库一致的时间字符串（UTC ISO，整秒不带小数）。 */
function stamp(date) {
  const iso = date.toISOString()
  return iso.endsWith('.000Z') ? `${iso.slice(0, -5)}Z` : iso.replace(/0+Z$/, 'Z')
}

function seconds(date) {
  return Math.trunc(date.getTime() / 1000)
}

function memoryStore(t) {
  const store = Store.open(':memory:')
  t.after(() => store.close())
  return store
}

/** 构造一份完整的 protection job 声明；默认 UTC/02:00。 */
function job(overrides = {}) {
  return {
    jobId: 'job',
    provider: 'test',
    category: 'backup',
    name: '测试任务',
    source: 'home',
    target: 'pbs',
    timezone: 'UTC',
    schedule: '02:00',
    included: [],
    excluded: [],
    ...overrides
  }
}

function inventory(...jobs) {
  return { protectionJobs: jobs }
}

/** 假 SSH/pvesh runner：按命令路径返回夹具；记录所有调用。 */
function pveRunner(fixtures, calls = []) {
  return async (name, args) => {
    calls.push({ name, args })
    if (name !== 'ssh') throw new Error(`unexpected command: ${name}`)
    const joined = args.join(' ')
    if (joined.includes('/log')) {
      if (fixtures.logError != null) throw fixtures.logError
      return typeof fixtures.log === 'string' ? fixtures.log : JSON.stringify(fixtures.log)
    }
    if (joined.includes('/cluster/backup')) {
      return typeof fixtures.config === 'string' ? fixtures.config : JSON.stringify(fixtures.config)
    }
    if (joined.includes('/cluster/tasks')) {
      return typeof fixtures.tasks === 'string' ? fixtures.tasks : JSON.stringify(fixtures.tasks)
    }
    throw new Error(`unexpected command: ${joined}`)
  }
}

function pveTask(upid, id, start, finish, exitStatus = 'OK', status = 'stopped') {
  return {
    upid,
    type: 'vzdump',
    id,
    status,
    exitstatus: exitStatus,
    starttime: seconds(start),
    endtime: seconds(finish)
  }
}

/** 假 kubectl runner：始终返回给定 JSON 列表。 */
function argoRunner(list, calls = []) {
  return async (name, args) => {
    calls.push({ name, args })
    if (name !== 'kubectl') throw new Error(`unexpected command: ${name}`)
    return typeof list === 'string' ? list : JSON.stringify(list)
  }
}

async function startUnixServer(t, handler) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-protection-meta-'))
  const socketPath = path.join(directory, 'proxy.sock')
  const server = http.createServer(handler)
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(socketPath, resolve)
  })
  t.after(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    fs.rmSync(directory, { recursive: true, force: true })
  })
  return socketPath
}

async function startTcpServer(t, handler) {
  const server = http.createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  t.after(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  })
  return `http://127.0.0.1:${address.port}`
}

function snapshotExecution(jobDefinition, now, { version = 'v1', status = 'warn', condition = 'observed' } = {}) {
  const observedAt = stamp(now)
  return {
    executionId: `${jobDefinition.jobId}-${now.getTime()}`,
    jobId: jobDefinition.jobId,
    scheduledAt: null,
    startedAt: null,
    finishedAt: null,
    nextAt: null,
    status,
    condition,
    durationSeconds: null,
    items: [
      {
        objectId: 'ns/a',
        objectType: 'configmap',
        name: 'a',
        status: 'warn',
        startedAt: null,
        finishedAt: null,
        durationSeconds: null,
        error: null,
        runId: version,
        observedAt,
        evidence: [
          { kind: 'kubernetes-object', ref: 'kube://a', runId: version, observedAt, summary: 'observed' }
        ]
      }
    ],
    error: null,
    runId: version,
    observedAt,
    evidence: [
      {
        kind: 'kubectl-reflector-object-list',
        ref: 'kube://list',
        runId: version,
        observedAt,
        summary: 'list'
      }
    ]
  }
}

function snapshotObservation(jobDefinition, now, version) {
  return {
    jobId: jobDefinition.jobId,
    configObserved: true,
    schedule: jobDefinition.schedule,
    target: jobDefinition.target,
    retention: jobDefinition.retention ?? null,
    execution: snapshotExecution(jobDefinition, now, { version }),
    error: null,
    observedAt: stamp(now)
  }
}

// ---------------------------------------------------------------------------
// 计划时间
// ---------------------------------------------------------------------------

test('计划时间：时钟、多时刻、间隔、单数字小时与无效时区', () => {
  // 2026-08-28T04:00Z = 12:00 Asia/Shanghai
  const after = new Date('2026-08-28T04:00:00Z')
  assert.equal(nextAt('daily 02:00', 'Asia/Shanghai', after).toISOString(), '2026-08-28T18:00:00.000Z')
  assert.equal(previousAt('02:30,22:30', 'Asia/Shanghai', after).toISOString(), '2026-08-27T18:30:00.000Z')
  assert.equal(nextAt('1800s + Webhook', 'Asia/Shanghai', after).toISOString(), '2026-08-28T04:30:00.000Z')
  assert.equal(nextAt('15m', 'Asia/Shanghai', after).toISOString(), '2026-08-28T04:15:00.000Z')
  assert.equal(nextAt('manual / 无计划', 'Asia/Shanghai', after), null)
  assert.equal(nextAt('event-driven', 'Asia/Shanghai', after), null)
  assert.equal(
    nextAt('daily 2:05', 'UTC', new Date('2026-08-28T00:00:00Z')).toISOString(),
    '2026-08-28T02:05:00.000Z'
  )
  assert.equal(nextAt('02:00', 'Not/AZone', after), null)
})

test('计划时间：PVE 共用分钟与逗号分隔时刻均覆盖早晚两次执行', () => {
  assert.deepEqual(scheduleTimes('02:30,22:30'), [[2, 30], [22, 30]])
  assert.deepEqual(scheduleTimes('2,22:30'), [[2, 30], [22, 30]])
  assert.equal(previousAt('02:30,22:30', 'Asia/Shanghai', new Date('2026-12-19T14:30:10Z')).toISOString(), '2026-12-19T14:30:00.000Z')
  assert.deepEqual(scheduleTimes('02:30, 22:30'), [
    [2, 30],
    [22, 30]
  ])
  const after = new Date('2026-08-28T04:00:00Z')
  assert.equal(nextAt('02:30,22:30', 'Asia/Shanghai', after).toISOString(), '2026-08-28T14:30:00.000Z')
})

// ---------------------------------------------------------------------------
// Proxmox / PBS
// ---------------------------------------------------------------------------

test('DSH 执行保护来源命令，保留参数边界，拒绝截断输出且不回显 stderr', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-protection-runner-'))
  const originalPath = process.env.PATH
  t.after(() => {
    process.env.PATH = originalPath
    fs.rmSync(dir, { recursive: true, force: true })
  })
  fs.writeFileSync(path.join(dir, 'kubectl'), `#!/bin/sh
case "$1" in
  fail) echo "private diagnostic" >&2; exit 3 ;;
  large) /usr/bin/head -c 16777217 /dev/zero ;;
  *) printf '%s\\n' "$@" ;;
esac
`, { mode: 0o755 })
  // ssh 自身失败统一以 255 退出，其它非零码来自远端脚本；两者的提示不同，且都不回显 stderr。
  fs.writeFileSync(path.join(dir, 'ssh'), `#!/bin/sh
echo "private diagnostic" >&2
case "$*" in
  *unreachable*) exit 255 ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 })
  process.env.PATH = dir
  const run = createCommandRunner(ctx)
  assert.equal(await run('kubectl', ['get', 'two words']), 'get\ntwo words\n')
  await assert.rejects(run('kubectl', ['fail']), { message: 'kubectl 退出：3' })
  await assert.rejects(run('kubectl', ['large']), /输出超过 16 MiB/)
  await assert.rejects(run('ssh', ['unreachable']), { message: 'SSH 无法连接或认证失败（退出码 255）' })
  await assert.rejects(run('ssh', ['lab-router', 'script']), { message: '远端命令退出：1' })
})

test('PVE：完整成功执行投影为 ok/on_time，并保留任务身份与只读命令', async () => {
  const start = new Date('2026-08-28T02:00:00Z')
  const definition = job({
    jobId: 'pve-edge-pbs',
    provider: 'proxmox-pbs',
    source: 'edge-pve',
    target: 'pbs-edge',
    included: [
      { id: '501', kind: 'vm', name: 'VM 501' },
      { id: '502', kind: 'vm', name: 'VM 502' }
    ]
  })
  const calls = []
  const run = pveRunner(
    {
      config: [{ id: 'nightly', storage: 'pbs-edge', schedule: '02:00', vmid: [501, 502] }],
      tasks: [
        pveTask('UPID:edge:501', 501, start, new Date(start.getTime() + 60_000)),
        pveTask('UPID:edge:502', 502, start, new Date(start.getTime() + 120_000))
      ]
    },
    calls
  )
  const observation = await new ProxmoxSource(run).collect(definition, NOW)
  assert.equal(observation.configObserved, true)
  assert.equal(observation.schedule, '02:00')
  assert.equal(observation.target, 'pbs-edge')
  assert.equal(observation.retention, null)
  assert.equal(observation.error, null)
  const execution = observation.execution
  assert.equal(execution.executionId, 'pve-edge-pbs:UPID:edge:501')
  assert.equal(execution.status, 'ok')
  assert.equal(execution.condition, 'on_time')
  assert.equal(execution.items.length, 2)
  assert.equal(execution.scheduledAt, '2026-08-28T02:00:00Z')
  assert.equal(execution.finishedAt, '2026-08-28T02:02:00Z')
  assert.equal(execution.durationSeconds, 120)
  assert.equal(execution.nextAt, '2026-08-29T02:00:00Z')
  assert.deepEqual(
    execution.items.map((item) => [item.objectId, item.status, item.runId]),
    [
      ['501', 'ok', 'UPID:edge:501'],
      ['502', 'ok', 'UPID:edge:502']
    ]
  )
  // 只读 SSH：非交互、强制主机密钥校验、pvesh get。
  assert.equal(calls.length, 2)
  for (const call of calls) {
    assert.equal(call.name, 'ssh')
    assert.ok(call.args.includes('BatchMode=yes'))
    assert.ok(call.args.includes('StrictHostKeyChecking=yes'))
    assert.ok(call.args.includes('ControlPath=none'))
    assert.ok(call.args.includes('pvesh'))
    assert.ok(call.args.includes('get'))
    assert.ok(!call.args.includes('set'))
    assert.ok(!call.args.includes('delete'))
  }
})

test('PVE：部分失败与缺失对象 → fail/partial，覆盖缺口为 unknown，excluded 不当作失败', async () => {
  const started100 = new Date('2026-08-28T02:00:04+08:00')
  const started101 = new Date('2026-08-28T02:01:00+08:00')
  const started102 = new Date('2026-08-28T02:02:00+08:00')
  const definition = job({
    jobId: 'pve-main-pbs',
    provider: 'proxmox-pbs',
    source: 'lab-pve',
    target: 'pbs',
    timezone: 'Asia/Shanghai',
    included: [
      { id: '100', kind: 'ct', name: 'CT 100' },
      { id: '101', kind: 'vm', name: 'VM 101' },
      { id: '102', kind: 'vm', name: 'VM 102' },
      { id: '103', kind: 'vm', name: 'VM 103' }
    ],
    excluded: [
      { id: 'dsm-101-passthrough', kind: 'passthrough-disk', name: 'VM 101 DSM 直通盘', reason: '快照不覆盖' }
    ]
  })
  const run = pveRunner({
    config: [
      {
        id: 'daily-main',
        storage: 'pbs',
        schedule: 'daily 02:00',
        vmid: '100,101,102',
        'prune-backups': { 'keep-last': 2, 'keep-daily': 1, 'keep-weekly': 1 }
      }
    ],
    tasks: [
      pveTask('UPID:main:100', 100, started100, new Date(started100.getTime() + 120_000)),
      pveTask(
        'UPID:main:101',
        101,
        started101,
        new Date(started101.getTime() + 180_000),
        'ERROR',
        'stopped'
      ),
      pveTask('UPID:main:102', 102, started102, new Date(started102.getTime() + 120_000))
    ]
  })
  const observation = await new ProxmoxSource(run).collect(definition, NOW)
  assert.equal(observation.schedule, 'daily 02:00')
  assert.deepEqual(observation.retention, {
    keepLast: 2,
    daily: 1,
    weekly: 1,
    monthly: 0,
    yearly: 0
  })
  const execution = observation.execution
  assert.equal(execution.status, 'fail')
  assert.equal(execution.condition, 'partial')
  assert.equal(execution.scheduledAt, '2026-08-27T18:00:00Z')
  assert.equal(execution.nextAt, '2026-08-28T18:00:00Z')
  const items = new Map(execution.items.map((item) => [item.objectId, item]))
  assert.equal(items.get('100').status, 'ok')
  assert.equal(items.get('101').status, 'fail')
  assert.match(items.get('101').error, /ERROR/)
  assert.equal(items.get('102').status, 'ok')
  assert.equal(items.get('103').status, 'unknown')
  assert.equal(items.get('103').error, 'no task result for object in latest execution')
  assert.equal(items.has('dsm-101-passthrough'), false)
  assert.match(execution.rawEvidence, /UPID:main:101/)
  assert.equal(execution.error, null)
})

test('PVE：父任务日志解析对象级开始/完成时间，执行身份使用来源任务 ID', async () => {
  const jobStarted = new Date('2026-08-28T02:00:04+08:00')
  const jobFinished = new Date('2026-08-28T02:04:15+08:00')
  const upid = 'UPID:pve:job:vzdump::root@pam:'
  const definition = job({
    jobId: 'pve-job',
    provider: 'proxmox-pbs',
    source: 'lab-pve',
    target: 'pbs',
    timezone: 'Asia/Shanghai',
    included: [
      { id: '100', kind: 'vm', name: 'VM 100' },
      { id: '101', kind: 'vm', name: 'VM 101' }
    ]
  })
  const run = pveRunner({
    config: [{ id: 'backup-job', storage: 'pbs', schedule: '02:00', vmid: '100,101', enabled: 1 }],
    tasks: [
      {
        upid,
        node: 'pve',
        type: 'vzdump',
        id: '',
        status: 'OK',
        starttime: seconds(jobStarted),
        endtime: seconds(jobFinished)
      }
    ],
    log: [
      { n: 1, t: 'INFO: Starting Backup of VM 100 (lxc)' },
      { n: 2, t: 'INFO: Backup started at 2026-08-28 02:00:04' },
      { n: 3, t: 'INFO: Backup finished at 2026-08-28 02:00:41' },
      { n: 4, t: 'INFO: Starting Backup of VM 101 (qemu)' },
      { n: 5, t: 'INFO: Backup started at 2026-08-28 02:00:41' },
      { n: 6, t: 'INFO: Backup finished at 2026-08-28 02:04:10' },
      { n: 7, t: 'TASK OK' }
    ]
  })
  const observation = await new ProxmoxSource(run).collect(definition, NOW)
  const execution = observation.execution
  assert.equal(execution.executionId, `pve-job:${upid}`)
  assert.equal(execution.status, 'ok')
  assert.equal(execution.condition, 'on_time')
  assert.equal(execution.items.length, 2)
  for (const item of execution.items) {
    assert.equal(item.status, 'ok')
    assert.equal(item.runId, upid)
    assert.equal(item.evidence.length, 1)
  }
  assert.equal(execution.scheduledAt, '2026-08-27T18:00:00Z')
  assert.equal(execution.finishedAt, '2026-08-27T18:04:15Z')
  assert.equal(execution.items[1].finishedAt, '2026-08-27T18:04:10Z')
  assert.match(execution.rawEvidence, /TASK OK/)
})

test('PVE：配置漂移时记录来源配置，nextAt 仍按 inventory 计划', async () => {
  const start = new Date('2026-08-28T02:00:00+08:00')
  const definition = job({
    jobId: 'pve-main-pbs',
    provider: 'proxmox-pbs',
    source: 'lab-pve',
    target: 'pbs',
    timezone: 'Asia/Shanghai',
    included: [{ id: '100', kind: 'ct', name: 'CT 100' }]
  })
  const run = pveRunner({
    config: [
      {
        id: 'pve-main-pbs',
        storage: 'pbs-drifted',
        schedule: '03:00',
        vmid: [100],
        'prune-backups': { 'keep-daily': 2 }
      }
    ],
    tasks: [pveTask('UPID:main:100', 100, start, new Date(start.getTime() + 60_000))]
  })
  const observation = await new ProxmoxSource(run).collect(definition, NOW)
  assert.equal(observation.schedule, '03:00')
  assert.equal(observation.target, 'pbs-drifted')
  assert.deepEqual(observation.retention, {
    keepLast: 0,
    daily: 2,
    weekly: 0,
    monthly: 0,
    yearly: 0
  })
  // now = 12:00 Asia/Shanghai；inventory 计划 02:00 → 次日 02:00。
  assert.equal(observation.execution.nextAt, '2026-08-28T18:00:00Z')
})

test('PVE：找不到唯一配置时显式失败，不猜测', async () => {
  const definition = job({ jobId: 'missing', target: 'nope', schedule: '09:00' })
  const multiple = pveRunner({
    config: [
      { id: 'a', storage: 'x', schedule: '03:00' },
      { id: 'b', storage: 'y', schedule: '04:00' }
    ],
    tasks: []
  })
  await assert.rejects(
    new ProxmoxSource(multiple).collect(definition, NOW),
    /PVE backup job missing was not found/
  )
  const disabled = pveRunner({
    config: [{ id: 'pve-main-pbs', storage: 'pbs', schedule: '02:00', enabled: 0 }],
    tasks: []
  })
  await assert.rejects(
    new ProxmoxSource(disabled).collect(
      job({ jobId: 'pve-main-pbs', target: 'pbs', schedule: '02:00' }),
      NOW
    ),
    /PVE backup job pve-main-pbs was not found/
  )
})

test('PVE：配置/任务解码失败与任务日志读取失败都显式上报', async () => {
  const definition = job({ jobId: 'pve-main-pbs', target: 'pbs', schedule: '02:00' })
  await assert.rejects(
    new ProxmoxSource(pveRunner({ config: '{bad json', tasks: [] })).collect(definition, NOW),
    /decode PVE backup config/
  )
  await assert.rejects(
    new ProxmoxSource(
      pveRunner({ config: [{ id: 'pve-main-pbs', storage: 'pbs', schedule: '02:00' }], tasks: 'not-json' })
    ).collect(definition, NOW),
    /decode PVE backup tasks/
  )
  const parent = {
    upid: 'UPID:pve:job',
    node: 'pve',
    type: 'vzdump',
    id: '',
    status: 'OK',
    starttime: seconds(new Date('2026-08-28T02:00:00Z')),
    endtime: seconds(new Date('2026-08-28T02:05:00Z'))
  }
  const observation = await new ProxmoxSource(
    pveRunner({
      config: [{ id: 'pve-main-pbs', storage: 'pbs', schedule: '02:00', vmid: [100] }],
      tasks: [parent],
      logError: new Error('ssh: connection closed')
    })
  ).collect(
    job({
      jobId: 'pve-main-pbs',
      target: 'pbs',
      included: [{ id: '100', kind: 'vm', name: 'VM 100' }]
    }),
    NOW
  )
  assert.equal(observation.execution.status, 'unknown')
  assert.equal(observation.execution.condition, 'unknown')
  assert.equal(observation.execution.error, 'read PVE task log: ssh: connection closed')
  assert.ok(observation.execution.evidence.some((item) => item.kind === 'pve-task-log'))
  assert.ok(observation.execution.rawEvidence != null)
})

test('PVE：无任务结果与任务日志无对象结果都保持 unknown', async () => {
  const noTasks = await new ProxmoxSource(
    pveRunner({ config: [{ id: 'pve-main-pbs', storage: 'pbs', schedule: '02:00' }], tasks: [] })
  ).collect(job({ jobId: 'pve-main-pbs', target: 'pbs' }), NOW)
  assert.equal(noTasks.configObserved, true)
  assert.equal(noTasks.execution.status, 'unknown')
  assert.equal(noTasks.execution.error, 'no matching vzdump task result')
  assert.deepEqual(
    noTasks.execution.evidence.map((item) => item.kind),
    ['pve-cluster-backup-config', 'pve-task-list']
  )
  assert.ok(noTasks.execution.rawEvidence != null)

  const parent = {
    upid: 'UPID:pve:job',
    node: 'pve',
    type: 'vzdump',
    id: '',
    status: 'OK',
    starttime: seconds(new Date('2026-08-28T02:00:00Z')),
    endtime: seconds(new Date('2026-08-28T02:05:00Z'))
  }
  const emptyLog = await new ProxmoxSource(
    pveRunner({
      config: [{ id: 'pve-main-pbs', storage: 'pbs', schedule: '02:00', vmid: [100] }],
      tasks: [parent],
      log: [{ n: 1, t: 'TASK OK' }]
    })
  ).collect(
    job({
      jobId: 'pve-main-pbs',
      target: 'pbs',
      included: [{ id: '100', kind: 'vm', name: 'VM 100' }]
    }),
    NOW
  )
  assert.equal(emptyLog.execution.status, 'unknown')
  assert.equal(emptyLog.execution.error, 'PVE task log contained no object-level backup results')
})

// ---------------------------------------------------------------------------
// Argo CD
// ---------------------------------------------------------------------------

test('Argo CD：Synced/Healthy 为 ok，OutOfSync 为 warn，Degraded 为 fail，且不伪造完成时间', async () => {
  const definition = job({
    jobId: 'argocd-gitops',
    provider: 'argocd',
    category: 'sync',
    source: 'k3s',
    target: 'k3s',
    schedule: '1800s + Webhook'
  })
  const calls = []
  const run = argoRunner(
    {
      metadata: { resourceVersion: 'rv-42' },
      items: [
        {
          metadata: { name: 'api', namespace: 'apps', resourceVersion: 'a1' },
          status: { sync: { status: 'Synced' }, health: { status: 'Healthy' } }
        },
        {
          metadata: { name: 'worker', namespace: 'apps', resourceVersion: 'a2' },
          status: { sync: { status: 'OutOfSync' }, health: { status: 'Degraded' } }
        },
        {
          metadata: { name: 'web', namespace: 'apps', resourceVersion: 'a3' },
          status: { sync: { status: 'OutOfSync' }, health: { status: 'Healthy' } }
        }
      ]
    },
    calls
  )
  const observation = await new ArgoCDSource(run).collect(definition, NOW)
  const execution = observation.execution
  assert.equal(execution.status, 'fail')
  assert.equal(execution.condition, 'failed')
  assert.equal(execution.finishedAt, null)
  const items = new Map(execution.items.map((item) => [item.objectId, item]))
  assert.equal(items.get('apps/api').status, 'ok')
  assert.equal(items.get('apps/api').evidence[0].summary, 'Synced / Healthy')
  assert.equal(items.get('apps/api').finishedAt, null)
  assert.equal(items.get('apps/web').status, 'warn')
  assert.equal(items.get('apps/web').error, null)
  assert.equal(items.get('apps/worker').status, 'fail')
  assert.equal(execution.evidence[0].runId, 'rv-42')
  assert.equal(execution.runId, null)
  assert.deepEqual(calls[0].args, [
    '--context',
    'k3s',
    '-n',
    'argocd',
    'get',
    'applications.argoproj.io',
    '-o',
    'json'
  ])
})

test('Argo CD：空列表与命令失败都显式表达，不返回正常', async () => {
  const definition = job({
    jobId: 'argocd-gitops',
    provider: 'argocd',
    category: 'sync',
    source: 'k3s'
  })
  const empty = await new ArgoCDSource(argoRunner({ metadata: { resourceVersion: 'rv-1' }, items: [] })).collect(
    definition,
    NOW
  )
  assert.equal(empty.configObserved, true)
  assert.equal(empty.execution.status, 'unknown')
  assert.equal(empty.execution.condition, 'unknown')
  assert.equal(empty.execution.error, 'Argo CD returned no Application objects')
  await assert.rejects(
    new ArgoCDSource(async () => {
      throw new Error('kubectl: command not found')
    }).collect(definition, NOW),
    /read Argo CD applications: kubectl: command not found/
  )
  await assert.rejects(
    new ArgoCDSource(argoRunner('{bad json')).collect(definition, NOW),
    /decode Argo CD applications/
  )
})

// ---------------------------------------------------------------------------
// Reflector 收集
// ---------------------------------------------------------------------------

test('Reflector：受管对象保留证据缺口为 warn/partial，不写入无关注解', async () => {
  const definition = job({
    jobId: 'reflector-sync',
    provider: 'reflector',
    category: 'sync',
    source: 'k3s',
    target: '跨命名空间',
    schedule: 'event-driven'
  })
  const metadata = async (context) => {
    assert.equal(context, 'k3s')
    return {
      kind: 'PartialObjectMetadataList',
      metadata: { resourceVersion: 'rv-2410' },
      items: [
        {
          metadata: {
            name: 'token',
            namespace: 'app',
            resourceVersion: 's1',
            annotations: { 'reflector.v1.k8s.emberstack.com/reflected-version': 'v3' }
          },
          status: { sync: { status: '' }, health: { status: '' } }
        },
        {
          metadata: {
            name: 'config',
            namespace: 'app',
            resourceVersion: 'c1',
            annotations: { 'reflector.v1.k8s.emberstack.com/reflects': 'source/ns/config' }
          },
          status: { sync: { status: '' }, health: { status: '' } }
        },
        {
          metadata: {
            name: 'unmanaged',
            namespace: 'app',
            resourceVersion: 'u1',
            annotations: {}
          },
          status: { sync: { status: '' }, health: { status: '' } }
        }
      ]
    }
  }
  const observation = await new ReflectorSource(metadata).collect(definition, NOW)
  const execution = observation.execution
  assert.equal(execution.status, 'warn')
  assert.equal(execution.condition, 'partial')
  assert.equal(execution.error, null)
  assert.equal(execution.items.length, 2)
  assert.equal(execution.evidence[0].runId, 'rv-2410')
  assert.equal(execution.nextAt, null)
  for (const item of execution.items) {
    assert.equal(item.status, 'warn')
    assert.equal(item.error, null)
  }
  assert.match(
    execution.items.find((item) => item.objectId === 'app/token').evidence[0].summary,
    /reflected-version=v3/
  )
})

test('Reflector：没有受管对象时为 unknown', async () => {
  const definition = job({
    jobId: 'reflector-sync',
    provider: 'reflector',
    category: 'sync',
    source: 'k3s',
    schedule: 'event-driven'
  })
  const observation = await new ReflectorSource(async () => ({
    kind: 'PartialObjectMetadataList',
    metadata: { resourceVersion: 'rv-1' },
    items: []
  })).collect(definition, NOW)
  assert.equal(observation.execution.status, 'unknown')
  assert.equal(observation.execution.condition, 'unknown')
  assert.equal(observation.execution.error, 'no Reflector-managed object was observed')
})

// ---------------------------------------------------------------------------
// Reflector 元数据（假 kubectl proxy：node:http on 临时 Unix Socket）
// ---------------------------------------------------------------------------

test('Reflector 元数据：Accept 协商、分页与注解过滤', async (t) => {
  const calls = []
  const socketPath = await startUnixServer(t, (request, response) => {
    calls.push({ path: request.url, accept: request.headers.accept })
    response.setHeader('content-type', 'application/json')
    if (request.url.startsWith('/api/v1/secrets') && !request.url.includes('continue=')) {
      response.end(
        JSON.stringify({
          kind: 'PartialObjectMetadataList',
          metadata: { continue: 'page2' },
          items: [
            {
              metadata: {
                name: 'secret',
                namespace: 'app',
                resourceVersion: 'v1',
                annotations: {
                  'reflector.v1.k8s.emberstack.com/reflected-version': 'v1',
                  'kubectl.kubernetes.io/last-applied-configuration': 'annotation-secret'
                }
              }
            }
          ]
        })
      )
      return
    }
    if (request.url.startsWith('/api/v1/configmaps')) {
      response.end(
        JSON.stringify({
          kind: 'PartialObjectMetadataList',
          items: [
            {
              metadata: {
                name: 'config',
                namespace: 'app',
                resourceVersion: 'c1',
                annotations: { 'reflector.v1.k8s.emberstack.com/reflects': 'source/config' }
              }
            }
          ]
        })
      )
      return
    }
    response.end(JSON.stringify({ kind: 'PartialObjectMetadataList', items: [] }))
  })
  const list = await fetchReflectorMetadata(createUnixHttpClient(socketPath))
  assert.equal(list.kind, 'PartialObjectMetadataList')
  assert.equal(list.items.length, 2)
  assert.deepEqual(
    calls.map((call) => call.path),
    [
      '/api/v1/secrets?limit=100',
      '/api/v1/secrets?limit=100&continue=page2',
      '/api/v1/configmaps?limit=100'
    ]
  )
  for (const call of calls) assert.equal(call.accept, METADATA_ACCEPT)
  const encoded = JSON.stringify(list)
  assert.ok(!encoded.includes('annotation-secret'))
  assert.ok(!encoded.includes('last-applied-configuration'))
  assert.deepEqual(Object.keys(list.items[0].metadata.annotations), [
    'reflector.v1.k8s.emberstack.com/reflected-version'
  ])
})

test('Reflector 元数据：非 200 与全量对象响应都失败，不回退不重试且不泄露响应体', async (t) => {
  for (const mode of ['406', 'full-object']) {
    let calls = 0
    const socketPath = await startUnixServer(t, (request, response) => {
      calls += 1
      response.setHeader('content-type', 'application/json')
      if (mode === '406') {
        response.statusCode = 406
        response.end(JSON.stringify({ kind: 'Status', message: 'sensitive-body' }))
        return
      }
      response.end(
        JSON.stringify({ kind: 'SecretList', items: [{ data: { token: 'sensitive-body' } }] })
      )
    })
    await assert.rejects(fetchReflectorMetadata(createUnixHttpClient(socketPath)), (error) => {
      assert.ok(!error.message.includes('sensitive-body'))
      if (mode === '406') {
        assert.match(error.message, /HTTP 406 \(full-object fallback disabled\)/)
      } else {
        assert.match(error.message, /invalid secrets metadata-only response/)
      }
      return true
    })
    assert.equal(calls, 1)
  }
})

test('Reflector 元数据：分页不前进时显式报错', async (t) => {
  const socketPath = await startUnixServer(t, (request, response) => {
    response.setHeader('content-type', 'application/json')
    response.end(
      JSON.stringify({
        kind: 'PartialObjectMetadataList',
        metadata: { continue: 'same-token' },
        items: []
      })
    )
  })
  await assert.rejects(
    fetchReflectorMetadata(createUnixHttpClient(socketPath)),
    /metadata pagination did not advance/
  )
})

test('Reflector 元数据：短生命周期私有 proxy 的启动参数、读取与退出清理', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-fake-kubectl-'))
  const scriptPath = path.join(directory, 'fake-kubectl')
  const markerPath = path.join(directory, 'marker.json')
  const script = `#!${process.execPath}
const fs = require('node:fs')
const http = require('node:http')
const args = process.argv.slice(2)
const socketPath = args[args.indexOf('--unix-socket') + 1]
fs.writeFileSync(${JSON.stringify(markerPath)}, JSON.stringify({ pid: process.pid, args }))
const server = http.createServer((request, response) => {
  response.setHeader('content-type', 'application/json')
  response.end(JSON.stringify({ kind: 'PartialObjectMetadataList', metadata: {}, items: [] }))
})
server.listen(socketPath)
`
  fs.writeFileSync(scriptPath, script, { mode: 0o755 })
  t.after(() => {
    fs.rmSync(directory, { recursive: true, force: true })
  })
  const list = await readReflectorMetadata(ctx, 'fake-context', {
    command: scriptPath,
    startupTimeoutMs: 5000
  })
  assert.equal(list.kind, 'PartialObjectMetadataList')
  assert.equal(list.items.length, 0)
  assert.ok(fs.existsSync(markerPath))
  const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'))
  assert.ok(marker.args.includes('proxy'))
  assert.equal(marker.args[marker.args.indexOf('--context') + 1], 'fake-context')
  assert.ok(marker.args.includes('--unix-socket'))
  assert.ok(marker.args.includes('--accept-paths=^/api/v1/(secrets|configmaps)$'))
  assert.ok(
    marker.args.includes('--reject-methods=^(POST|PUT|PATCH|DELETE|CONNECT|OPTIONS|HEAD|TRACE)$')
  )
  const deadline = Date.now() + 3000
  let alive = true
  while (alive && Date.now() < deadline) {
    try {
      process.kill(marker.pid, 0)
      await new Promise((resolve) => setTimeout(resolve, 20))
    } catch {
      alive = false
    }
  }
  assert.equal(alive, false, 'proxy 进程应在读取完成后被终止')
})

test('Reflector 元数据：真实 kubectl proxy 到本地 API fixture（kubectl 不可用时 skip）', async (t) => {
  const probe = spawnSync('kubectl', ['version', '--client'], { stdio: 'ignore' })
  if (probe.error != null) {
    t.skip('kubectl 未安装：跳过真实 kubectl proxy 链路验证')
    return
  }
  const requests = []
  const serverUrl = await startTcpServer(t, (request, response) => {
    requests.push({ path: request.url, accept: request.headers.accept })
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({ kind: 'PartialObjectMetadataList', metadata: {}, items: [] }))
  })
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-kubeconfig-'))
  const kubeconfig = path.join(directory, 'kubeconfig')
  fs.writeFileSync(
    kubeconfig,
    `apiVersion: v1
kind: Config
clusters:
- name: fixture
  cluster:
    server: ${serverUrl}
contexts:
- name: metadata
  context:
    cluster: fixture
    user: fixture
users:
- name: fixture
  user: {}
current-context: metadata
`,
    { mode: 0o600 }
  )
  const previousKubeconfig = process.env.KUBECONFIG
  process.env.KUBECONFIG = kubeconfig
  t.after(() => {
    if (previousKubeconfig === undefined) delete process.env.KUBECONFIG
    else process.env.KUBECONFIG = previousKubeconfig
    fs.rmSync(directory, { recursive: true, force: true })
  })
  let list
  try {
    list = await readReflectorMetadata(ctx, 'metadata', { startupTimeoutMs: 10_000 })
  } catch (error) {
    if (/unknown flag|unknown shorthand|invalid argument/i.test(error.message)) {
      t.skip(`当前 kubectl 不支持 --unix-socket/--accept-paths：${error.message}`)
      return
    }
    throw error
  }
  assert.equal(list.items.length, 0)
  assert.equal(requests.length, 2)
  for (const request of requests) assert.equal(request.accept, METADATA_ACCEPT)
  assert.deepEqual(
    requests.map((request) => request.path),
    ['/api/v1/secrets?limit=100', '/api/v1/configmaps?limit=100']
  )
})

// ---------------------------------------------------------------------------
// Scrutiny
// ---------------------------------------------------------------------------

function scrutinyClient(disks) {
  return {
    async overview(duration) {
      assert.equal(duration, 'week')
      return { generatedAt: stamp(NOW), duration, disks }
    }
  }
}

/** Scrutiny 遥测任务：source 是上传主机，target 是 Scrutiny 服务；覆盖对象必须显式登记。 */
function scrutinyJob(included, overrides = {}) {
  return job({
    jobId: 'nas-scrutiny',
    provider: 'scrutiny',
    category: 'telemetry',
    source: 'lab-nas',
    target: 'smart',
    schedule: '15m',
    included,
    ...overrides
  })
}

test('Scrutiny：collectorDate、设备状态与 RPO 判定', async () => {
  const definition = scrutinyJob(
    [
      { id: 'disk-1', kind: 'disk', name: 'nvme0' },
      { id: 'disk-2', kind: 'disk', name: 'sda' }
    ],
    { rpoSeconds: 1800 }
  )
  const client = scrutinyClient([
    {
      id: 'disk-1',
      source: 'smart',
      hostId: 'fnOS',
      deviceName: 'nvme0',
      label: 'fnOS / nvme0',
      deviceStatus: 0,
      collectedAt: '2026-08-28T03:45:00Z'
    },
    {
      id: 'disk-2',
      source: 'smart',
      hostId: 'fnOS',
      deviceName: 'sda',
      deviceStatus: 1,
      collectedAt: null
    }
  ])
  const observation = await new ScrutinySource(client).collect(definition, NOW)
  const execution = observation.execution
  assert.equal(execution.status, 'fail')
  assert.equal(execution.condition, 'failed')
  assert.equal(execution.error, 'device status 1')
  assert.equal(execution.finishedAt, '2026-08-28T03:45:00Z')
  assert.equal(execution.durationSeconds, 0)
  // 按硬盘 id 登记的对象被结果直接覆盖，不追加缺口项。
  assert.equal(execution.items.length, 2)
  const items = new Map(execution.items.map((item) => [item.objectId, item]))
  assert.equal(items.get('disk-1').status, 'ok')
  assert.equal(items.get('disk-1').finishedAt, '2026-08-28T03:45:00Z')
  assert.equal(items.get('disk-1').runId, '2026-08-28T03:45:00Z')
  assert.equal(items.get('disk-2').status, 'fail')
  assert.equal(items.get('disk-2').finishedAt, null)
  assert.match(execution.rawEvidence, /disk-1/)
})

test('Scrutiny：超过 RPO 为 fail，缺失 collectorDate 为 unknown', async () => {
  const definition = scrutinyJob([{ id: 'host:fnOS', kind: 'host', name: 'fnOS 主机硬盘' }], { rpoSeconds: 1800 })
  const client = scrutinyClient([
    {
      id: 'stale-disk',
      source: 'smart',
      hostId: 'fnOS',
      deviceName: 'nvme0',
      deviceStatus: 0,
      collectedAt: '2026-08-28T02:00:00Z'
    },
    {
      id: 'no-date',
      source: 'smart',
      hostId: 'fnOS',
      deviceName: 'sdb',
      deviceStatus: 0,
      collectedAt: null
    }
  ])
  const observation = await new ScrutinySource(client).collect(definition, NOW)
  const execution = observation.execution
  assert.equal(execution.items.length, 2)
  const items = new Map(execution.items.map((item) => [item.objectId, item]))
  assert.equal(items.get('stale-disk').status, 'fail')
  assert.equal(items.get('stale-disk').error, 'Scrutiny collector data is beyond the RPO')
  assert.equal(items.get('no-date').status, 'unknown')
  assert.equal(items.get('no-date').error, 'Scrutiny has no collector timestamp')
  assert.equal(execution.status, 'fail')
  assert.equal(execution.condition, 'failed')
})

test('Scrutiny：登记对象未返回是覆盖缺口（unknown），没有匹配对象时整体 unknown', async () => {
  const definition = scrutinyJob([{ id: 'registered-disk', kind: 'disk', name: '登记磁盘' }])
  const missing = await new ScrutinySource(scrutinyClient([])).collect(definition, NOW)
  assert.equal(missing.execution.status, 'warn')
  assert.equal(missing.execution.condition, 'partial')
  assert.equal(missing.execution.items.length, 1)
  assert.equal(missing.execution.items[0].objectId, 'registered-disk')
  assert.equal(missing.execution.items[0].status, 'unknown')
  assert.equal(
    missing.execution.items[0].error,
    'Scrutiny did not return this registered object'
  )
  // warn/partial 的覆盖缺口保留在对象项上；execution.error 只由 fail/unknown 聚合填充。
  assert.equal(missing.execution.error, null)

  const empty = await new ScrutinySource(scrutinyClient([])).collect(scrutinyJob([]), NOW)
  assert.equal(empty.execution.status, 'unknown')
  assert.equal(empty.execution.condition, 'unknown')
  assert.equal(empty.execution.error, 'Scrutiny returned no registered objects')
})

test('Scrutiny：只匹配显式登记的硬盘 id 或 host:<id>，不按主机名猜测', async () => {
  const disks = [
    { id: 'nas-nvme0', source: 'smart', hostId: 'fnOS', deviceName: 'nvme0', deviceStatus: 0, collectedAt: '2026-08-28T03:45:00Z' },
    { id: 'nas-sda', source: 'smart', hostId: 'lab-fnos-2', deviceName: 'sda', deviceStatus: 0, collectedAt: '2026-08-28T03:45:00Z' },
    { id: 'dsm-sata1', source: 'smart', hostId: 'lab-dsm', deviceName: 'sata1', deviceStatus: 0, collectedAt: '2026-08-28T03:45:00Z' }
  ]
  // 没有登记对象时，主机名含 fnos 的硬盘也不会被当成覆盖对象。
  const unregistered = await new ScrutinySource(scrutinyClient(disks)).collect(scrutinyJob([]), NOW)
  assert.deepEqual(unregistered.execution.items, [])
  assert.equal(unregistered.execution.status, 'unknown')
  assert.equal(unregistered.execution.error, 'Scrutiny returned no registered objects')

  // host:<host_id> 只选中该主机（大小写不敏感），其它主机的硬盘即使名称相近也不进入结果。
  const byHost = await new ScrutinySource(scrutinyClient(disks)).collect(
    scrutinyJob([{ id: 'host:LAB-DSM', kind: 'host', name: 'DSM 主机硬盘' }]),
    NOW
  )
  assert.deepEqual(byHost.execution.items.map((item) => item.objectId), ['dsm-sata1'])
  assert.equal(byHost.execution.status, 'ok')

  // 硬盘 id 只选中该硬盘；同主机的其它硬盘不会被顺带覆盖。
  const byDisk = await new ScrutinySource(scrutinyClient(disks)).collect(
    scrutinyJob([{ id: 'nas-sda', kind: 'disk', name: 'sda' }]),
    NOW
  )
  assert.deepEqual(byDisk.execution.items.map((item) => item.objectId), ['nas-sda'])
  assert.equal(byDisk.execution.status, 'ok')
})

test('Scrutiny：host: 映射匹配与未配置/上游失败都显式上报', async () => {
  const definition = scrutinyJob([{ id: 'host:fnos-a', kind: 'host', name: 'fnOS A' }])
  const diskA = {
    id: 'disk-x',
    source: 'smart',
    hostId: 'FNOS-A',
    deviceName: 'nvme0',
    deviceStatus: 0,
    collectedAt: '2026-08-28T03:45:00Z'
  }
  const matched = await new ScrutinySource(scrutinyClient([diskA])).collect(definition, NOW)
  // host: 对象匹配到至少一块硬盘即算覆盖，只输出硬盘项，不再追加 host: 缺口项。
  assert.deepEqual(matched.execution.items.map((item) => item.objectId), ['disk-x'])
  assert.equal(matched.execution.items[0].status, 'ok')
  assert.equal(matched.execution.status, 'ok')
  assert.equal(matched.execution.condition, 'observed')
  assert.equal(matched.execution.error, null)

  // 反例：没有匹配到任何硬盘的 host: 对象仍是 unknown 覆盖缺口。
  const partial = await new ScrutinySource(scrutinyClient([diskA])).collect(
    scrutinyJob([
      { id: 'host:fnos-a', kind: 'host', name: 'fnOS A' },
      { id: 'host:fnos-b', kind: 'host', name: 'fnOS B' }
    ]),
    NOW
  )
  const partialItems = new Map(partial.execution.items.map((item) => [item.objectId, item]))
  assert.deepEqual([...partialItems.keys()], ['disk-x', 'host:fnos-b'])
  assert.equal(partialItems.get('disk-x').status, 'ok')
  assert.equal(partialItems.get('host:fnos-b').status, 'unknown')
  assert.equal(partialItems.get('host:fnos-b').objectType, 'host')
  assert.equal(partialItems.get('host:fnos-b').error, 'Scrutiny did not return this registered object')
  assert.equal(partial.execution.status, 'warn')
  assert.equal(partial.execution.condition, 'partial')

  // 只有一个未匹配的 host: 对象时，缺口项是唯一结果，整体为 warn/partial 而不是 ok。
  const unmatched = await new ScrutinySource(scrutinyClient([diskA])).collect(
    scrutinyJob([{ id: 'host:fnos-b', kind: 'host', name: 'fnOS B' }]),
    NOW
  )
  assert.deepEqual(unmatched.execution.items.map((item) => [item.objectId, item.status]), [['host:fnos-b', 'unknown']])
  assert.equal(unmatched.execution.status, 'warn')

  await assert.rejects(
    new ScrutinySource(null).collect(definition, NOW),
    /Scrutiny client is not configured/
  )
  await assert.rejects(
    new ScrutinySource({
      async overview() {
        throw new Error('HTTP 503')
      }
    }).collect(definition, NOW),
    /read Scrutiny overview: HTTP 503/
  )
})

// ---------------------------------------------------------------------------
// Collector 编排
// ---------------------------------------------------------------------------

test('Collector：Argo 快照落库为当前状态，不填完成时间，投影按状态快照判断', async (t) => {
  const store = memoryStore(t)
  const definition = job({
    jobId: 'argocd-gitops',
    provider: 'argocd',
    category: 'sync',
    source: 'k3s',
    target: 'k3s',
    schedule: '1800s + Webhook'
  })
  const run = argoRunner({
    metadata: { resourceVersion: 'rv-1' },
    items: [
      {
        metadata: { name: 'api', namespace: 'apps', resourceVersion: 'a1' },
        status: { sync: { status: 'Synced' }, health: { status: 'Healthy' } }
      }
    ]
  })
  const collector = new ProtectionCollector(
    store,
    inventory(definition),
    { argocd: new ArgoCDSource(run) },
    () => NOW
  )
  await collector.refresh()
  const state = store.protectionJobStates().get('argocd-gitops')
  assert.equal(state.configObserved, true)
  assert.equal(state.schedule, '1800s + Webhook')
  assert.equal(state.target, 'k3s')
  const execution = store.latestProtectionExecution('argocd-gitops')
  assert.equal(execution.status, 'ok')
  assert.equal(execution.condition, 'observed')
  assert.equal(execution.items[0].status, 'ok')
  assert.equal(execution.finishedAt, null)
  assert.equal(execution.evidence[0].runId, 'rv-1')
  // 状态快照没有完成时间，投影不计算 RPO，也不把它降级为证据不足。
  const [projected] = buildProtectionOverview(store, inventory(definition), NOW, '24h').jobs
  assert.equal(projected.evidenceLevel, 'state')
  assert.equal(projected.status, 'ok')
  assert.equal(projected.reason, 'current')
  assert.equal(projected.lastSuccess, null)
})

test('Collector：PVE 覆盖缺口落库为 unknown 对象项，excluded 不进入执行项', async (t) => {
  const store = memoryStore(t)
  const start = new Date('2026-08-28T02:00:00Z')
  const definition = job({
    jobId: 'pve-edge-pbs',
    provider: 'proxmox-pbs',
    source: 'edge-pve',
    target: 'pbs-edge',
    included: [
      { id: '501', kind: 'vm', name: 'VM 501' },
      { id: '502', kind: 'vm', name: 'VM 502' }
    ],
    excluded: [{ id: 'edge-passthrough', kind: 'passthrough-disk', name: '直通盘', reason: '快照不覆盖' }]
  })
  const run = pveRunner({
    config: [{ id: 'nightly', storage: 'pbs-edge', schedule: '02:00', vmid: [501, 502] }],
    tasks: [pveTask('UPID:edge:501', 501, start, new Date(start.getTime() + 60_000))]
  })
  const collector = new ProtectionCollector(
    store,
    inventory(definition),
    { 'proxmox-pbs': new ProxmoxSource(run) },
    () => NOW
  )
  await collector.refresh()
  const execution = store.latestProtectionExecution('pve-edge-pbs')
  const items = new Map(execution.items.map((item) => [item.objectId, item]))
  assert.equal(execution.status, 'warn')
  assert.equal(execution.condition, 'partial')
  assert.equal(items.get('501').status, 'ok')
  assert.equal(items.get('502').status, 'unknown')
  assert.equal(items.has('edge-passthrough'), false)
})

test('Collector：PVE 父任务日志包含清单外对象时保留原始证据，后续任务仍能落库', async (t) => {
  const store = memoryStore(t)
  const definition = job({
    jobId: 'pve-main-pbs',
    provider: 'proxmox-pbs',
    included: [
      { id: 'ct/100', kind: 'ct', name: 'CT 100' },
      { id: '101', kind: 'vm', name: 'VM 101' }
    ]
  })
  const other = job({
    jobId: 'pve-edge-pbs',
    provider: 'proxmox-pbs',
    included: [{ id: '501', kind: 'vm', name: 'VM 501' }]
  })
  const start = new Date('2026-08-28T02:00:00Z')
  const run = pveRunner({
    config: [{ id: 'nightly', storage: 'pbs', schedule: '02:00' }],
    tasks: [{ ...pveTask('UPID:pve:job', '', start, NOW, 'OK', 'OK'), node: 'pve' }],
    log: [
      { n: 1, t: 'INFO: Starting Backup of CT 100 (lxc)' },
      { n: 2, t: 'INFO: Backup finished at 2026-08-28 02:01:00' },
      { n: 3, t: 'INFO: Starting Backup of VM 109 (qemu)' },
      { n: 4, t: 'INFO: Backup finished at 2026-08-28 02:02:00' }
    ]
  })
  const collector = new ProtectionCollector(
    store,
    inventory(definition, other),
    { 'proxmox-pbs': new ProxmoxSource(run) },
    () => NOW
  )
  await collector.refresh()
  const execution = store.latestProtectionExecution(definition.jobId)
  assert.equal(execution.status, 'warn')
  assert.deepEqual(
    new Map(execution.items.map((item) => [item.objectId, item.status])),
    new Map([['ct/100', 'ok'], ['101', 'unknown']])
  )
  assert.match(execution.evidence.find((item) => item.kind === 'pve-task-log').summary, /skipped 1 object/)
  assert.match(execution.rawEvidence, /Starting Backup of VM 109/)
  const unmatched = store.latestProtectionExecution(other.jobId)
  assert.equal(unmatched.status, 'unknown')
  assert.equal(unmatched.condition, 'unknown')
  assert.deepEqual(unmatched.items, [])
  assert.match(unmatched.error, /no matching object-level backup results/)
})

test('Collector：来源失败写 unknown 观测并聚合上报', async (t) => {
  const store = memoryStore(t)
  const definition = job({ jobId: 'pve-main-pbs', provider: 'proxmox-pbs', source: 'lab-pve' })
  const collector = new ProtectionCollector(
    store,
    inventory(definition),
    {
      'proxmox-pbs': {
        async collect() {
          throw new Error('ssh: host unreachable')
        }
      }
    },
    () => NOW
  )
  await assert.rejects(collector.refresh(), (error) => {
    assert.ok(error instanceof ProtectionRefreshError)
    assert.deepEqual(error.failures, ['pve-main-pbs: ssh: host unreachable'])
    return true
  })
  const state = store.protectionJobStates().get('pve-main-pbs')
  assert.equal(state.configObserved, false)
  assert.equal(state.error, 'ssh: host unreachable')
  const execution = store.latestProtectionExecution('pve-main-pbs')
  assert.equal(execution.status, 'unknown')
  assert.equal(execution.condition, 'unknown')
  assert.equal(execution.error, 'ssh: host unreachable')
  assert.equal(execution.evidence[0].kind, 'collector-source-error')
})

test('Collector：未配置 provider 显式上报，不静默跳过', async (t) => {
  const store = memoryStore(t)
  const definition = job({ jobId: 'nas-system-image', provider: 'documented-manual' })
  const collector = new ProtectionCollector(store, inventory(definition), {}, () => NOW)
  await assert.rejects(collector.refresh(), (error) => {
    assert.ok(error instanceof ProtectionRefreshError)
    assert.match(error.message, /protection provider documented-manual is not configured/)
    return true
  })
  const state = store.protectionJobStates().get('nas-system-image')
  assert.equal(state.configObserved, false)
  assert.equal(state.error, 'protection provider documented-manual is not configured')
  assert.equal(store.latestProtectionExecution('nas-system-image').status, 'unknown')
})

test('Collector：单个来源超时写 unknown 并继续后续任务', async (t) => {
  const store = memoryStore(t)
  const slow = job({ jobId: 'slow', provider: 'slow' })
  const fast = job({ jobId: 'fast', provider: 'fast' })
  const collector = new ProtectionCollector(
    store,
    inventory(slow, fast),
    {
      slow: {
        collect(_definition, _now, signal) {
          return new Promise((_resolve, reject) => {
            const onAbort = () => reject(signal.reason)
            if (signal.aborted) onAbort()
            else signal.addEventListener('abort', onAbort, { once: true })
          })
        }
      },
      fast: {
        async collect(definition, now) {
          return {
            jobId: definition.jobId,
            configObserved: true,
            schedule: definition.schedule,
            target: definition.target,
            retention: null,
            execution: null,
            error: null,
            observedAt: stamp(now)
          }
        }
      }
    },
    () => NOW
  )
  collector.sourceTimeoutMs = 5
  await assert.rejects(collector.refresh(), (error) => {
    assert.ok(error instanceof ProtectionRefreshError)
    assert.match(error.message, /slow: context deadline exceeded/)
    return true
  })
  const states = store.protectionJobStates()
  assert.equal(states.get('slow').configObserved, false)
  assert.equal(states.get('slow').error, 'context deadline exceeded')
  assert.equal(states.get('fast').configObserved, true)
})

test('Collector：并发刷新拒绝，完成后可再次刷新', async (t) => {
  const store = memoryStore(t)
  const definition = job({ jobId: 'reflector', provider: 'reflector', schedule: 'event-driven' })
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  let entered = false
  const collector = new ProtectionCollector(
    store,
    inventory(definition),
    {
      reflector: {
        async collect(def, now) {
          entered = true
          await gate
          return snapshotObservation(def, now, 'v1')
        }
      }
    },
    () => NOW
  )
  const first = collector.refresh()
  while (!entered) await new Promise((resolve) => setTimeout(resolve, 1))
  await assert.rejects(collector.refresh(), ProtectionRefreshInProgressError)
  release()
  await first
  await collector.refresh()
  assert.equal(store.protectionExecutions('reflector', new Date(0), 10).length, 1)
})

test('Collector：来源声明的列表证据 runId 变化不开新执行记录', async (t) => {
  const definition = job({ jobId: 'reflector', provider: 'reflector', schedule: 'event-driven' })
  const run = async (listEvidenceKinds) => {
    const store = memoryStore(t)
    let listVersion = 'list-1'
    let now = new Date('2026-09-07T00:00:00Z')
    const collector = new ProtectionCollector(
      store,
      inventory(definition),
      {
        reflector: {
          listEvidenceKinds,
          async collect(def, at) {
            const observation = snapshotObservation(def, at, 'v1')
            observation.execution.evidence[0].runId = listVersion
            return observation
          }
        }
      },
      () => now
    )
    for (const version of ['list-1', 'list-2']) {
      listVersion = version
      await collector.refresh()
      now = new Date(now.getTime() + 15 * 60_000)
    }
    return store.protectionExecutions('reflector', new Date(0), 10).length
  }
  assert.equal(await run(['kubectl-reflector-object-list']), 1)
  assert.equal(await run(undefined), 2)
})

test('Collector：连续相同快照复用执行记录，A→B→A 保留三段', async (t) => {
  const store = memoryStore(t)
  const definition = job({ jobId: 'reflector', provider: 'reflector', schedule: 'event-driven' })
  let version = 'v1'
  let now = new Date('2026-09-07T00:00:00Z')
  const collector = new ProtectionCollector(
    store,
    inventory(definition),
    {
      reflector: {
        async collect(def, at) {
          return snapshotObservation(def, at, version)
        }
      }
    },
    () => now
  )
  for (let index = 0; index < 3; index += 1) {
    await collector.refresh()
    now = new Date(now.getTime() + 15 * 60_000)
  }
  let rows = store.protectionExecutions('reflector', new Date(0), 10)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].observedAt, '2026-09-07T00:30:00Z')
  for (const nextVersion of ['v2', 'v1']) {
    version = nextVersion
    await collector.refresh()
    now = new Date(now.getTime() + 15 * 60_000)
  }
  rows = store.protectionExecutions('reflector', new Date(0), 10)
  assert.equal(rows.length, 3)
  assert.deepEqual(
    rows.map((row) => row.items[0].runId),
    ['v1', 'v2', 'v1']
  )
})

test('Collector：恢复验证 never_verified 不被刷新覆盖，未验证时不伪造记录', async (t) => {
  const store = memoryStore(t)
  const definition = job({ jobId: 'pve-main-pbs', provider: 'proxmox-pbs' })
  store.persistRecoveryVerification({
    verificationId: 'verify-1',
    jobId: 'pve-main-pbs',
    objectId: '100',
    status: 'unknown',
    condition: 'never_verified',
    verifiedAt: null,
    method: 'restore drill',
    evidence: [{ kind: 'manual-record', ref: 'ticket/verify-1', observedAt: stamp(NOW) }],
    error: null,
    observedAt: stamp(NOW)
  })
  const collector = new ProtectionCollector(
    store,
    inventory(definition),
    {
      'proxmox-pbs': {
        async collect(def, at) {
          return {
            jobId: def.jobId,
            configObserved: true,
            schedule: def.schedule,
            target: def.target,
            retention: null,
            execution: null,
            error: null,
            observedAt: stamp(at)
          }
        }
      }
    },
    () => NOW
  )
  await collector.refresh()
  const verifications = store.protectionRecoveryVerifications('pve-main-pbs', new Date(0), 10)
  assert.equal(verifications.length, 1)
  assert.equal(verifications[0].verificationId, 'verify-1')
  assert.equal(verifications[0].condition, 'never_verified')
  assert.equal(verifications[0].verifiedAt, null)
  assert.equal(store.protectionRecoveryVerifications(null, new Date(0), 10).length, 1)

  const cleanStore = memoryStore(t)
  const cleanCollector = new ProtectionCollector(
    cleanStore,
    inventory(job({ jobId: 'other-job', provider: 'proxmox-pbs' })),
    {
      'proxmox-pbs': {
        async collect(def, at) {
          return {
            jobId: def.jobId,
            configObserved: true,
            schedule: def.schedule,
            target: def.target,
            retention: null,
            execution: null,
            error: null,
            observedAt: stamp(at)
          }
        }
      }
    },
    () => NOW
  )
  await cleanCollector.refresh()
  assert.equal(cleanStore.protectionRecoveryVerifications(null, new Date(0), 10).length, 0)
})

test('Collector：落库失败立即中止并保留显式错误', async (t) => {
  const store = memoryStore(t)
  const definition = job({ jobId: 'reflector', provider: 'reflector' })
  const collector = new ProtectionCollector(
    store,
    inventory(definition),
    {
      reflector: {
        async collect(def, now) {
          const observation = snapshotObservation(def, now, 'v1')
          observation.execution.jobId = 'other-job'
          return observation
        }
      }
    },
    () => NOW
  )
  await assert.rejects(collector.refresh(), /persist protection reflector: .*identity does not match/)
})

test('Collector：没有 protectionJobs 时刷新为空操作', async (t) => {
  const store = memoryStore(t)
  const collector = new ProtectionCollector(store, { protectionJobs: [] }, {}, () => NOW)
  await collector.refresh()
  assert.equal(store.protectionJobStates().size, 0)
})
