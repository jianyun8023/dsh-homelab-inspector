import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Store } from '../../lib/collector/store.js'
import { parseInventoryText } from '../../lib/collector/inventory.js'
import { providerParams } from '../../lib/collector/protection-params.js'
import { backupSources } from '../../lib/collector/sources/backups.js'
import { ProtectionCollector, ProtectionRefreshError } from '../../lib/collector/sources/protection.js'
import { buildProtectionOverview } from '../../lib/collector/projection/protection.js'
import { nextProtectionAt } from '../../lib/collector/projection/schedule.js'

const repoRoot = fileURLToPath(new URL('../../../../..', import.meta.url))
const exampleText = fs.readFileSync(path.join(repoRoot, 'inventory.example.yaml'), 'utf8')
const { inventory } = parseInventoryText(exampleText, repoRoot)
const job = id => structuredClone(inventory.protectionJobs.find(entry => entry.jobId === id))
const now = new Date('2026-12-19T15:00:00Z')
const ago = hours => now.getTime() / 1000 - hours * 3600
const read = (definition, raw) => {
  const value = typeof definition === 'string' ? job(definition) : definition
  return backupSources(async () => raw)[value.provider].collect(value, now)
}
// 远端命令的第一行是 `set -- '<参数>' ...`，其余是插件内固定脚本。
const remoteCommand = async definition => {
  let command
  await backupSources(async (name, args) => {
    assert.equal(name, 'ssh')
    command = args.at(-1)
    throw new Error('stop')
  })[definition.provider].collect(definition, now).catch(() => {})
  return command
}
const unquote = line => [...line.matchAll(/'((?:[^']|'\\'')*)'/g)].map(match => match[1].replaceAll(`'\\''`, `'`))

test('飞牛只读取登记的相册任务，核对忽略数和字节数，保留失败记录且周计划不退成日计划', async t => {
  const store = Store.open(':memory:')
  t.after(() => store.close())
  const definition = job('nas-photos')
  const ok = [100001, ago(85), ago(68), 3, 0, 12, 10, 2, 1024, 1024, 100001, '3,', 10860]
  const fail = [99999, ago(260), ago(259), 4, 123, 0, 0, 0, 0, 0, 100001, '3,', 10860]
  const raw = JSON.stringify([ok, fail])
  const collector = new ProtectionCollector(store, { protectionJobs: [definition] }, backupSources(async (name, args) => {
    assert.equal(name, 'ssh')
    assert.equal(args.at(-2), 'lab-nas')
    assert.match(args.at(-1), /mode=ro/)
    assert.doesNotMatch(args.at(-1), /password|token|SELECT \*/i)
    return raw
  }), () => now)
  await collector.refresh()
  await collector.refresh()
  const overview = window => buildProtectionOverview(store, { protectionJobs: [definition] }, now, window)
  assert.equal(overview('24h').totalCount, 0)
  assert.equal(overview('7d').totalCount, 1)
  assert.equal(overview('30d').totalCount, 2)
  assert.equal(overview('30d').recentFailures[0].error, '飞牛任务失败 · 错误码 123')
  const [latest] = overview('24h').jobs
  assert.equal(latest.status, 'ok')
  assert.equal(latest.latest.runId, '100001')
  assert.equal(latest.nextAt, '2026-12-22T19:01:00Z')
  assert.equal(nextProtectionAt(definition.schedule, definition.timezone, new Date(latest.nextAt)).toISOString(), '2026-12-29T19:01:00.000Z')
  ok[9] = 700
  assert.equal((await read(definition, JSON.stringify([ok]))).execution.status, 'warn')
  ok[2] = null
  assert.equal((await read(definition, JSON.stringify([ok]))).execution.status, 'unknown')
})

test('飞牛设备上的计划与 inventory 的每周时刻不一致时拒绝采信', async () => {
  const row = [100001, ago(85), ago(68), 3, 0, 1, 1, 0, 1, 1, 100001, '3,', 10860]
  await assert.rejects(read({ ...job('nas-photos'), schedule: '每周四 03:01' }, JSON.stringify([row])), /每周计划与登记不符/)
  await assert.rejects(read({ ...job('nas-photos'), schedule: '每周三 04:01' }, JSON.stringify([row])), /每周计划与登记不符/)
})

test('HA 按同一份备份区分本地与 NAS，无完成时间不冒充执行成功，缺副本单独标记', async t => {
  const store = Store.open(':memory:')
  t.after(() => store.close())
  const definition = job('hass-edge')
  const data = JSON.stringify([['0123abcd', '2026-12-19T05:08:00+08:00', 'partial', 2, {
    '.local': { size_bytes: 2097152, protected: true }, secret: { size_bytes: 1, note: 'not-for-evidence' }
  }]])
  const observation = await read(definition, data)
  assert.doesNotMatch(JSON.stringify(observation), /not-for-evidence|secret/)
  store.persistProtectionObservation(observation)
  const result = buildProtectionOverview(store, { protectionJobs: [definition] }, now, '24h')
  assert.equal(result.timeline[0].artifactAt, '2026-12-18T21:08:00Z')
  assert.equal(result.jobs[0].latest.finishedAt, null)
  assert.equal(result.jobs[0].status, 'warn')
  assert.equal(result.jobs[0].coverage.gaps[0].objectId, 'nas_edge')
  assert.equal(result.jobs[0].coverage.coveredCount, 1)
})

test('OpenWrt 只列登记的远端目录；清单乱序、过期、来源中断与恢复按最新观测处理', async t => {
  const store = Store.open(':memory:')
  t.after(() => store.close())
  let clock = now
  let error = false
  let current = job('router-edge')
  const sources = backupSources(async (name, args) => {
    assert.ok(args.includes('StrictHostKeyChecking=yes'))
    assert.equal(args.at(-2), current.source)
    const [setLine] = args.at(-1).split('\n')
    assert.deepEqual(unquote(setLine), ['0 1 * * *', '/etc/config/backups.sh', current.params.remote, '/etc/config/rclone.conf'])
    if (error) throw new Error('ssh 退出：1')
    return '1234;2026-12-18 01:00:56;backup-OpenWrt-2026-12-18-010000.tar.gz\n4321;2026-12-17 01:00:56;backup-OpenWrt-2026-12-17-010000.tar.gz'
  })
  const config = () => ({ protectionJobs: [current] })
  const collector = new ProtectionCollector(store, config, sources, () => clock)
  const latest = () => buildProtectionOverview(store, config(), clock, '24h').jobs[0]
  await collector.refresh()
  assert.equal(latest().condition, 'missed')
  assert.equal(latest().latest.finishedAt, null)
  error = true
  clock = new Date(+now + 60000)
  await assert.rejects(collector.refresh(), ProtectionRefreshError)
  assert.equal(latest().status, 'unknown')
  error = false
  clock = new Date(+now + 120000)
  await collector.refresh()
  assert.equal(latest().status, 'fail')
  assert.equal(latest().latest.runId, '2026-12-18-010000')
  current = job('router-main')
  await collector.refresh()
  assert.equal(latest().condition, 'missed')
  await assert.rejects(read('router-main', ''), /未找到/)
  await assert.rejects(read('router-main', 'wrong'), /格式错误/)
})

test('站点参数只以位置参数传入固定脚本，脚本正文不含任何参数值', async () => {
  const cases = {
    'nas-photos': ['100001', '云盘', '相册备份'],
    'nas-system-image': ['/vol1/1000/backups', 'lab-nas-nvme0', 'nvme0n1', 'p1', 'p2', 'p3'],
    'dsm-hyper': ['lab-dsm.hbk', '["/photo","/docker","/homes"]', '8', '2'],
    'dsm-docker': ['7', 'bak docker'],
    'dsm-cloud': ['/volume1/@cloudsync/db/config.sqlite'],
    'router-main': ['0 1 * * *', '/etc/config/backups.sh', 'webdav:openwrt-main', '/etc/config/rclone.conf']
  }
  for (const [id, expected] of Object.entries(cases)) {
    const command = await remoteCommand(job(id))
    const [setLine, ...body] = command.split('\n')
    assert.match(setLine, /^set -- '/, id)
    assert.deepEqual(unquote(setLine), expected, id)
    const script = body.join('\n')
    for (const value of expected.filter(value => value.length > 2)) assert.ok(!script.includes(value), `${id} 的脚本正文不应包含 ${value}`)
  }
  assert.doesNotMatch(await remoteCommand(job('hass-main')), /^set -- /)
})

test('参数格式不符、未知参数、来源选项注入或对象不符时不启动子进程', async () => {
  const sources = backupSources(async () => assert.fail('不应启动子进程'))
  const collect = definition => sources[definition.provider].collect(definition, now)
  const photos = job('nas-photos')
  await assert.rejects(collect({ ...photos, source: '-oProxyCommand=example' }), /source 必须是/)
  await assert.rejects(collect({ ...photos, included: [{ id: 'other', kind: 'album', name: 'x' }] }), /id 格式不符合/)
  await assert.rejects(collect({ ...photos, included: [...photos.included, { id: '2', kind: 'album', name: 'y' }] }), /只能登记 1 个覆盖对象/)
  await assert.rejects(collect({ ...photos, params: { ...photos.params, extra: 'x' } }), /不接受参数 extra/)
  await assert.rejects(collect({ ...photos, params: { storageName: "云盘'; rm -rf /", taskName: '相册备份' } }), /params.storageName/)
  await assert.rejects(collect({ ...photos, schedule: '每周日 03:01' }), /周日/)
  await assert.rejects(collect({ ...job('dsm-cloud'), params: { database: '/volume1/../etc/shadow' } }), /params.database/)
  await assert.rejects(collect({ ...job('dsm-cloud'), params: { database: 'relative.sqlite' } }), /params.database/)
  await assert.rejects(collect({ ...job('router-main'), params: { ...job('router-main').params, remote: 'webdav:$(id)' } }), /params.remote/)
  await assert.rejects(collect({ ...job('router-main'), schedule: '01:00,13:00' }), /每日单一时刻/)
  await assert.rejects(collect({ ...job('dsm-hyper'), params: { ...job('dsm-hyper').params, folders: [] } }), /params.folders/)
  await assert.rejects(collect({ ...job('scrutiny-backup'), params: { namespace: 'Scrutiny_NS' } }), /params.namespace/)
  await assert.rejects(read('hass-main', 'token=secret'), { message: '备份来源未返回有效 JSON' })
})

test('inventory 加载时拒绝无效 params，未声明参数的 provider 不接受任何参数', () => {
  const withJob = (jobId, patch) => {
    const document = structuredClone(inventory)
    // checks 是加载时推导的只读字段，不属于文件内容。
    delete document.checks
    const index = document.protectionJobs.findIndex(entry => entry.jobId === jobId)
    document.protectionJobs[index] = { ...document.protectionJobs[index], ...patch }
    return JSON.stringify(document)
  }
  assert.throws(() => parseInventoryText(withJob('dsm-docker', { params: { taskName: 'bak\ndocker' } }), repoRoot), /protection job dsm-docker params.taskName/)
  assert.throws(() => parseInventoryText(withJob('pve-main-pbs', { params: { taskName: 'x' } }), repoRoot), /provider proxmox-pbs 不接受参数 taskName/)
  assert.throws(() => parseInventoryText(withJob('dsm-docker', { params: { unknown: 'x' } }), repoRoot), /含未知字段 "unknown"/)
  assert.equal(providerParams(job('dsm-docker')).taskName, 'bak docker')
})

test('DSM 区分成功版本、执行失败、脚本退出与仅有同步状态', async () => {
  const fields = 'end_time=' + ago(3) + '\nlast_backup_success_time=' + ago(4) + '\nlast_backup_success_version=693\nresult="done"\nerror_code=0'
  const success = await read('dsm-hyper', fields)
  assert.equal(success.execution.runId, '693')
  assert.match(success.execution.evidence[0].summary, /3 个已选目录/)
  const failed = await read('dsm-hyper', fields.replace('done', 'failed'))
  assert.equal(failed.execution.status, 'fail')
  assert.match(failed.execution.error, /来源任务 2/)
  assert.equal((await read('dsm-docker', [ago(4), ago(3), 7].join('|'))).execution.status, 'fail')
  assert.equal((await read('dsm-cloud', '1|1|0|1|0|0')).execution.status, 'warn')
  assert.equal((await read('dsm-cloud', '1|1|1|1|0|0')).execution.status, 'fail')
})

test('系统盘镜像不混用多个日期，K3s 不用手工快照覆盖缺失节点，只匹配目标 CronJob', async () => {
  const image = await read('nas-system-image', 'lab-nas-nvme0-20260818-120000|p1|1787011200|4096\nlab-nas-nvme0-20260822-070902|p2|1787407200|4096')
  assert.deepEqual(image.execution.items.map(x => x.status), ['unknown', 'ok', 'unknown'])
  assert.equal(image.execution.finishedAt, null)
  await assert.rejects(read('nas-system-image', 'other-20260822-070902|p2|1787407200|4096'), /镜像目录格式异常/)
  const etcd = await read('k3s-etcd', 'k3s-node-1|etcd-snapshot-k3s-node-1-1|2026-12-19T04:00:00Z|true|12000\nk3s-node-2|manual|2026-12-19T05:00:00Z|true|10000')
  assert.equal(etcd.execution.items.filter(item => item.status === 'ok').length, 1)
  const jobs = 'scrutiny-backup-123|scrutiny-backup|2026-12-18T19:15:00Z|2026-12-18T19:15:06Z|SuccessCriteriaMet Complete'
  assert.equal((await read('scrutiny-backup', jobs)).execution.durationSeconds, 6)
  await assert.rejects(read('scrutiny-backup', jobs.replace('|scrutiny-backup|', '|other|')), /未找到/)
})

test('OpenWrt 远端脚本在 POSIX sh 中按位置参数核对 crontab 并只列登记目录', async t => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'backups-sh-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  fs.mkdirSync(path.join(dir, 'bin'))
  const script = path.join(dir, 'backups.sh')
  fs.writeFileSync(script, 'rclone copy /tmp/x webdav:openwrt-main\n')
  const stub = (name, body) => fs.writeFileSync(path.join(dir, 'bin', name), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
  stub('rclone', 'printf "%s\\n" "$@" > "$STUB_ARGS"; echo "1;2026-12-18 01:00:56;backup-OpenWrt-2026-12-18-010000.tar.gz"')
  const definition = { ...job('router-main'), params: { ...job('router-main').params, script } }
  const command = await remoteCommand(definition)
  const run = crontab => {
    stub('crontab', `printf '%s\\n' '${crontab}'`)
    return spawnSync('sh', ['-c', command], { encoding: 'utf8', env: { ...process.env, PATH: `${dir}/bin:${process.env.PATH}`, STUB_ARGS: path.join(dir, 'args') } })
  }
  const ok = run(`0  1 * * *   ${script} >/dev/null 2>&1`)
  assert.equal(ok.status, 0, ok.stderr)
  assert.match(ok.stdout, /backup-OpenWrt-2026-12-18-010000/)
  const args = fs.readFileSync(path.join(dir, 'args'), 'utf8').split('\n')
  assert.deepEqual(args.slice(0, 3), ['--config=/etc/config/rclone.conf', 'lsf', 'webdav:openwrt-main'])
  assert.notEqual(run(`30 1 * * * ${script}`).status, 0)
  assert.notEqual(run(`0 1 * * * ${script}.bak`).status, 0)
  fs.writeFileSync(script, 'rclone copy /tmp/x webdav:other\n')
  assert.notEqual(run(`0 1 * * * ${script}`).status, 0)
})

test('同批回填的旧失败无完成时间时，保留历史且不遮住最近成功，窗口以任务时间为准', async t => {
  const store = Store.open(':memory:')
  t.after(() => store.close())
  const definition = job('scrutiny-backup')
  const inventory = { protectionJobs: [definition] }
  const failed = 'scrutiny-backup-100|scrutiny-backup|2026-12-16T19:15:00Z||Failed'
  const ok = 'scrutiny-backup-200|scrutiny-backup|2026-12-19T03:15:00Z|2026-12-19T03:16:00Z|Complete'
  store.persistProtectionObservation(await read(definition, failed + '\n' + ok))
  const today = buildProtectionOverview(store, inventory, now, '24h')
  assert.equal(today.jobs[0].latest.runId, 'scrutiny-backup-200')
  assert.equal(today.jobs[0].status, 'ok')
  assert.equal(today.totalCount, 1)
  assert.equal(today.recentFailures.length, 0)
  assert.equal(buildProtectionOverview(store, inventory, now, '7d').recentFailures.length, 1)
  const newer = 'scrutiny-backup-300|scrutiny-backup|2026-12-19T10:15:00Z||Failed'
  store.persistProtectionObservation(await read(definition, ok + '\n' + newer))
  assert.equal(store.latestProtectionExecution(definition.jobId).runId, 'scrutiny-backup-300')
})

test('Cloud Sync 只统计登记会话，范围外失败不能改变任务状态或补齐缺失对象', async () => {
  const other = '999|1|1|1|0|0'
  const raw = ['1|1|0|1|0|0', '2|1|0|1|0|0', other].join('\n')
  const { execution } = await read('dsm-cloud', raw)
  assert.equal(execution.status, 'warn')
  assert.match(execution.evidence[0].summary, /^2 个同步会话/)
  assert.deepEqual(execution.items.map(item => item.status), ['warn', 'warn'])
  assert.equal((await read('dsm-cloud', other)).execution.status, 'unknown')
  assert.equal((await read('dsm-cloud', raw.replace('2|1|0', '2|1|1'))).execution.status, 'fail')
})
