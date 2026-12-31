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
// 飞牛任务行：任务名、目标存储名、方向、来源、最新操作、星期编码、计划秒数（每周三 03:01）。
const fnosTask = ['相册备份', '云盘', 0, 0, 100001, '3,', 10860]
// OpenWrt 远端脚本先报告 crontab 与脚本核对结果，再列出远端文件。
const openwrtFacts = '@cron=1\n@script=1\n'
// Hyper Backup 远端脚本先报告配置与计划任务事实，再给出最近结果。
const hyperFacts = (folders = '["/photo","/docker","/homes"]', schedule = 'enabled') =>
  `@conf=[repo_1]\ttarget_dir="lab-dsm.hbk"\n@conf=[task_2]\tbackup_folders=${folders}\n@conf=[task_3]\tbackup_folders=["/other"]\n@schedule=${schedule}\n`

test('飞牛只读取登记的相册任务，核对忽略数和字节数，保留失败记录且周计划不退成日计划', async t => {
  const store = Store.open(':memory:')
  t.after(() => store.close())
  const definition = job('nas-photos')
  const ok = [100001, ago(85), ago(68), 3, 0, 12, 10, 2, 1024, 1024]
  const fail = [99999, ago(260), ago(259), 4, 123, 0, 0, 0, 0, 0]
  const raw = JSON.stringify({ task: fnosTask, operations: [ok, fail] })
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
  assert.equal(latest.evidenceLevel, 'execution')
  ok[9] = 700
  assert.equal((await read(definition, JSON.stringify({ task: fnosTask, operations: [ok] }))).execution.status, 'warn')
  ok[2] = null
  assert.equal((await read(definition, JSON.stringify({ task: fnosTask, operations: [ok] }))).execution.status, 'unknown')
})

test('飞牛任务的名称、目标存储、方向与每周计划在宿主端核对，不符时给出具体原因', async () => {
  const operations = [[100001, ago(85), ago(68), 3, 0, 1, 1, 0, 1, 1]]
  const raw = (task) => JSON.stringify({ task, operations })
  const photos = job('nas-photos')
  await assert.rejects(read({ ...photos, schedule: '每周四 03:01' }, raw(fnosTask)), /每周计划与登记不符/)
  await assert.rejects(read({ ...photos, schedule: '每周三 04:01' }, raw(fnosTask)), /每周计划与登记不符/)
  await assert.rejects(read(photos, raw(null)), /没有登记编号的备份任务/)
  await assert.rejects(read(photos, raw(['其它任务', ...fnosTask.slice(1)])), /任务名与登记不符/)
  await assert.rejects(read(photos, raw([fnosTask[0], '其它存储', ...fnosTask.slice(2)])), /目标存储与登记不符/)
  await assert.rejects(read(photos, raw([...fnosTask.slice(0, 2), 1, ...fnosTask.slice(3)])), /不是本机上传到远端的备份任务/)
  await assert.rejects(read(photos, JSON.stringify({ task: [...fnosTask.slice(0, 4), 99, ...fnosTask.slice(5)], operations })), /最新操作与任务记录不一致/)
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
  assert.equal(result.jobs[0].evidenceLevel, 'artifact')
})

test('HA 所有登记位置都有副本且在保护时限内时为 ok，证据等级单独标为副本', async t => {
  const store = Store.open(':memory:')
  t.after(() => store.close())
  const definition = job('hass-edge')
  store.persistProtectionObservation(await read(definition, JSON.stringify([['0123abcd', '2026-12-19T05:08:00+08:00', 'full', 2, {
    '.local': { size_bytes: 2097152, protected: true }, nas_edge: { size_bytes: 2097152, protected: true }
  }]])))
  const [projected] = buildProtectionOverview(store, { protectionJobs: [definition] }, now, '24h').jobs
  assert.equal(projected.status, 'ok')
  assert.equal(projected.reason, 'current')
  assert.equal(projected.evidenceLevel, 'artifact')
  assert.equal(projected.coverage.status, 'complete')
  assert.equal(projected.latest.finishedAt, null)
  // 副本超过 26 小时保护时限后为超期。
  const late = new Date(now.getTime() + 20 * 3600 * 1000)
  assert.equal(buildProtectionOverview(store, { protectionJobs: [definition] }, late, '24h').jobs[0].reason, 'rpo_exceeded')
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
    if (error) throw new Error('SSH 无法连接或认证失败（退出码 255）')
    return openwrtFacts + '1234;2026-12-18 01:00:56;backup-OpenWrt-2026-12-18-010000.tar.gz\n4321;2026-12-17 01:00:56;backup-OpenWrt-2026-12-17-010000.tar.gz'
  })
  const config = () => ({ protectionJobs: [current] })
  const collector = new ProtectionCollector(store, config, sources, () => clock)
  const latest = () => buildProtectionOverview(store, config(), clock, '24h').jobs[0]
  await collector.refresh()
  assert.equal(latest().condition, 'missed')
  assert.equal(latest().latest.finishedAt, null)
  error = true
  clock = new Date(+now + 60000)
  await assert.rejects(collector.refresh(), /SSH 无法连接/)
  assert.equal(latest().status, 'unknown')
  assert.equal(latest().reason, 'source_error')
  error = false
  clock = new Date(+now + 120000)
  await collector.refresh()
  assert.equal(latest().status, 'fail')
  assert.equal(latest().reason, 'rpo_exceeded')
  assert.equal(latest().latest.runId, '2026-12-18-010000')
  current = job('router-main')
  await collector.refresh()
  assert.equal(latest().condition, 'missed')
  await assert.rejects(read('router-main', openwrtFacts), /未找到/)
  await assert.rejects(read('router-main', openwrtFacts + 'wrong'), /格式错误/)
  // 配置核对不符时给出具体原因，而不是只有退出码。
  await assert.rejects(read('router-main', '@cron=0\n@script=1\n'), /crontab 中没有按登记计划调用备份脚本的行/)
  await assert.rejects(read('router-main', '@cron=1\n@script=0\n'), /备份脚本中没有登记的远端目录/)
  await assert.rejects(read('router-main', '@cron=1\n@script=missing\n'), /登记的备份脚本不存在/)
})

test('OpenWrt 副本时间按登记时区解释，不固定为 +08:00', async () => {
  const line = openwrtFacts + '1234;2026-12-18 01:00:56;backup-OpenWrt-2026-12-18-010000.tar.gz'
  const at = async timezone => (await read({ ...job('router-main'), timezone }, line)).execution.evidence[0].artifactAt
  assert.equal(await at('Asia/Shanghai'), '2026-12-17T17:00:56.000Z')
  assert.equal(await at('UTC'), '2026-12-18T01:00:56.000Z')
  assert.equal(await at('America/New_York'), '2026-12-18T06:00:56.000Z')
})

test('站点参数只以位置参数传入固定脚本，脚本正文不含任何参数值', async () => {
  const cases = {
    'nas-photos': ['100001'],
    'nas-system-image': ['/vol1/1000/backups', 'lab-nas-nvme0', 'nvme0n1', 'p1', 'p2', 'p3'],
    'dsm-hyper': ['8', '2'],
    'dsm-docker': ['7'],
    'dsm-cloud': ['/volume1/@cloudsync/db/config.sqlite'],
    'router-main': ['0 1 * * *', '/etc/config/backups.sh', 'webdav:openwrt-main', '/etc/config/rclone.conf']
  }
  // 任务名、存储名、目标目录与已选目录在宿主端核对，根本不发送到设备。
  const hostOnly = { 'nas-photos': ['相册备份', '云盘'], 'dsm-hyper': ['lab-dsm.hbk', '/photo', '/homes'], 'dsm-docker': ['bak docker'] }
  for (const [id, values] of Object.entries(hostOnly)) {
    const command = await remoteCommand(job(id))
    for (const value of values) assert.ok(!command.includes(value), `${id} 的远端命令不应包含 ${value}`)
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
  await assert.rejects(collect({ ...photos, included: [{ id: '-other', kind: 'album', name: 'x' }] }), /id 格式不符合/)
  await assert.rejects(collect({ ...photos, params: { ...photos.params, taskId: 0 } }), /params.taskId/)
  await assert.rejects(collect({ ...photos, params: { ...photos.params, taskId: '100001' } }), /params.taskId/)
  await assert.rejects(collect({ ...photos, included: [...photos.included, { id: '2', kind: 'album', name: 'y' }] }), /只能登记 1 个覆盖对象/)
  await assert.rejects(collect({ ...photos, params: { ...photos.params, extra: 'x' } }), /不接受参数 extra/)
  await assert.rejects(collect({ ...photos, params: { ...photos.params, storageName: "云盘'; rm -rf /" } }), /params.storageName/)
  await assert.rejects(collect({ ...photos, schedule: '每周日 03:01' }), /周日/)
  await assert.rejects(collect({ ...job('dsm-cloud'), params: { database: '/volume1/../etc/shadow' } }), /params.database/)
  await assert.rejects(collect({ ...job('dsm-cloud'), params: { database: 'relative.sqlite' } }), /params.database/)
  await assert.rejects(collect({ ...job('router-main'), params: { ...job('router-main').params, remote: 'webdav:$(id)' } }), /params.remote/)
  await assert.rejects(collect({ ...job('router-main'), schedule: '01:00,13:00' }), /每日单一时刻/)
  // 已选目录是覆盖对象，不再是参数；目录 id 必须是不含 `..` 段的绝对路径。
  await assert.rejects(collect({ ...job('dsm-hyper'), params: { ...job('dsm-hyper').params, folders: ['/photo'] } }), /不接受参数 folders/)
  await assert.rejects(collect({ ...job('dsm-hyper'), included: [{ id: '/photo/../etc', kind: 'folder', name: 'x' }] }), /id 格式不符合/)
  await assert.rejects(collect({ ...job('dsm-hyper'), included: [{ id: 'photo', kind: 'folder', name: 'x' }] }), /id 格式不符合/)
  await assert.rejects(collect({ ...job('scrutiny-backup'), params: { ...job('scrutiny-backup').params, namespace: 'Scrutiny_NS' } }), /params.namespace/)
  await assert.rejects(collect({ ...job('scrutiny-backup'), params: { namespace: 'scrutiny' } }), /params.cronJob/)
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
  assert.throws(() => parseInventoryText(withJob('dsm-docker', { params: { taskId: 7, taskName: 'bak\ndocker' } }), repoRoot), /protection job dsm-docker params.taskName/)
  assert.throws(() => parseInventoryText(withJob('dsm-docker', { params: { taskName: 'bak docker' } }), repoRoot), /protection job dsm-docker params.taskId/)
  assert.throws(() => parseInventoryText(withJob('pve-main-pbs', { params: { taskName: 'x' } }), repoRoot), /provider proxmox-pbs 不接受参数 taskName/)
  assert.throws(() => parseInventoryText(withJob('dsm-docker', { params: { unknown: 'x' } }), repoRoot), /含未知字段 "unknown"/)
  assert.equal(providerParams(job('dsm-docker')).taskName, 'bak docker')
})

test('DSM 区分成功版本、执行失败、脚本退出与仅有同步状态', async () => {
  const fields = 'end_time=' + ago(3) + '\nlast_backup_success_time=' + ago(4) + '\nlast_backup_success_version=693\nresult="done"\nerror_code=0'
  const success = await read('dsm-hyper', hyperFacts() + fields)
  assert.equal(success.execution.runId, '693')
  assert.equal(success.execution.status, 'ok')
  assert.deepEqual(success.execution.items.map(item => [item.objectId, item.status]), [['/photo', 'ok'], ['/docker', 'ok'], ['/homes', 'ok']])
  // 已选目录的顺序与写法不影响核对；按任务小节取值，不混用其它任务的目录。
  const reordered = await read('dsm-hyper', hyperFacts('["/homes","/photo","/docker","/extra"]') + fields)
  assert.equal(reordered.execution.status, 'ok')
  // 最近一次失败时保留上一次成功版本作为恢复点。
  const failed = await read('dsm-hyper', hyperFacts() + fields.replace('done', 'failed'))
  assert.equal(failed.execution.status, 'fail')
  assert.match(failed.execution.error, /最近一次未成功/)
  assert.deepEqual(failed.history.map(entry => [entry.runId, entry.status]), [['693', 'ok']])
  const neverSucceeded = await read('dsm-hyper', hyperFacts() + fields.replace('done', 'failed').replace('version=693', 'version=0'))
  assert.equal(neverSucceeded.execution.status, 'fail')
  assert.equal(neverSucceeded.history.length, 0)
  // 登记目录不在任务中是覆盖失败，而不是整个来源读取失败。
  const missing = await read('dsm-hyper', hyperFacts('["/photo","/docker"]') + fields)
  assert.equal(missing.execution.status, 'fail')
  assert.equal(missing.execution.items.find(item => item.objectId === '/homes').error, '不在 Hyper Backup 任务的已选目录中')
  await assert.rejects(read('dsm-hyper', hyperFacts(undefined, 'disabled') + fields), /计划任务未启用/)
  await assert.rejects(read('dsm-hyper', hyperFacts(undefined, 'missing') + fields), /计划任务不存在/)
  await assert.rejects(read('dsm-hyper', hyperFacts().replace('lab-dsm.hbk', 'other.hbk') + fields), /没有登记的目标目录/)
  const rsyncFacts = '@state=enabled\n@name=bak docker\n'
  assert.equal((await read('dsm-docker', rsyncFacts + [ago(4), ago(3), 7].join('|'))).execution.status, 'fail')
  assert.equal((await read('dsm-docker', rsyncFacts + [ago(4), ago(3), 3].join('|'))).execution.status, 'ok')
  await assert.rejects(read('dsm-docker', '@state=enabled\n@name=other\n' + [ago(4), ago(3), 3].join('|')), /任务名与登记不符/)
  await assert.rejects(read('dsm-docker', '@state=disabled\n@name=bak docker\n'), /计划任务未启用/)
  await assert.rejects(read('dsm-docker', '@state=missing\n'), /计划任务不存在/)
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
  const facts = result => result.stdout.split('\n').filter(line => line.startsWith('@'))
  const ok = run(`0  1 * * *   ${script} >/dev/null 2>&1`)
  assert.equal(ok.status, 0, ok.stderr)
  assert.deepEqual(facts(ok), ['@cron=1', '@script=1'])
  assert.match(ok.stdout, /backup-OpenWrt-2026-12-18-010000/)
  const args = fs.readFileSync(path.join(dir, 'args'), 'utf8').split('\n')
  assert.deepEqual(args.slice(0, 3), ['--config=/etc/config/rclone.conf', 'lsf', 'webdav:openwrt-main'])
  // 核对不符时脚本仍正常结束并报告事实，由宿主端给出具体原因；crontab 与脚本内容不回传。
  for (const [crontab, expected] of [[`30 1 * * * ${script}`, ['@cron=0', '@script=1']], [`0 1 * * * ${script}.bak`, ['@cron=0', '@script=1']]]) {
    const result = run(crontab)
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(facts(result), expected)
    assert.doesNotMatch(result.stdout, /rclone copy|\* \* \*/)
  }
  fs.writeFileSync(script, 'rclone copy /tmp/x webdav:other\n')
  assert.deepEqual(facts(run(`0 1 * * * ${script}`)), ['@cron=1', '@script=0'])
  fs.rmSync(script)
  assert.deepEqual(facts(run(`0 1 * * * ${script}`)), ['@cron=1', '@script=missing'])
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
  // 新一次 Job 仍在运行（尚无结果）时按上一次成功判断，不变成 unknown。
  const running = 'scrutiny-backup-250|scrutiny-backup|2026-12-19T09:15:00Z||'
  store.persistProtectionObservation(await read(definition, ok + '\n' + running))
  const [awaiting] = buildProtectionOverview(store, inventory, now, '24h').jobs
  assert.equal(awaiting.latest.runId, 'scrutiny-backup-250')
  assert.equal(awaiting.status, 'ok')
  assert.equal(awaiting.reason, 'awaiting_result')
  assert.equal(awaiting.lastSuccess.runId, 'scrutiny-backup-200')
  assert.equal(awaiting.coverage.status, 'complete')
  // 新一次失败时即使更早有成功，也显示失败。
  const newer = 'scrutiny-backup-300|scrutiny-backup|2026-12-19T10:15:00Z||Failed'
  store.persistProtectionObservation(await read(definition, ok + '\n' + newer))
  assert.equal(store.latestProtectionExecution(definition.jobId).runId, 'scrutiny-backup-300')
  const [failedJob] = buildProtectionOverview(store, inventory, now, '24h').jobs
  assert.equal(failedJob.status, 'fail')
  assert.equal(failedJob.reason, 'latest_failed')
  assert.equal(failedJob.lastSuccess.runId, 'scrutiny-backup-200')
})

test('定时刷新只读取到期任务，回填的历史与库内相同时不重写', async t => {
  const store = Store.open(':memory:')
  t.after(() => store.close())
  // dsm-docker 每日 02:43（Asia/Shanghai，即 18:43Z）；dsm-cloud 是状态快照，每次都读。
  const docker = job('dsm-docker')
  const cloud = job('dsm-cloud')
  const calls = []
  let failDocker = false
  const sources = backupSources(async (_name, args) => {
    if (args.at(-1).includes('sched_status')) {
      calls.push('docker')
      if (failDocker) throw new Error('SSH 无法连接或认证失败（退出码 255）')
      return `@state=enabled\n@name=bak docker\n${ago(5)}|${ago(4)}|3\n${ago(29)}|${ago(28)}|3`
    }
    calls.push('cloud')
    return '1|1|0|1|0|0\n2|1|0|1|0|0'
  })
  let clock = now
  const collector = new ProtectionCollector(store, { protectionJobs: [docker, cloud] }, sources, () => clock)
  const at = iso => { clock = new Date(iso); calls.length = 0 }
  const due = () => collector.refresh(undefined, { onlyDue: true })
  const older = () => store.protectionExecution(`dsm-docker/${ago(29)}`)

  await collector.refresh()
  assert.deepEqual(calls, ['docker', 'cloud'])
  const firstSeen = older().observedAt
  at('2026-12-19T15:15:00Z')
  await due()
  assert.deepEqual(calls, ['cloud'])
  at('2026-12-19T16:01:00Z')
  await due()
  assert.deepEqual(calls, ['docker', 'cloud'])
  // 历史记录内容未变，不重写观测时间；当前执行更新观测时间。
  assert.equal(older().observedAt, firstSeen)
  assert.equal(Date.parse(store.latestProtectionExecution('dsm-docker').observedAt), Date.parse('2026-12-19T16:01:00Z'))
  at('2026-12-19T18:00:00Z')
  await due()
  assert.deepEqual(calls, ['docker', 'cloud'])
  // 登记计划时间已过，即使距上次读取不到 1 小时也读取。
  at('2026-12-19T18:44:00Z')
  await due()
  assert.deepEqual(calls, ['docker', 'cloud'])
  at('2026-12-19T18:50:00Z')
  await due()
  assert.deepEqual(calls, ['cloud'])
  // 手动刷新读取全部任务；上次读取失败的任务下一轮仍会读取。
  failDocker = true
  at('2026-12-19T18:55:00Z')
  await assert.rejects(collector.refresh(), ProtectionRefreshError)
  assert.deepEqual(calls, ['docker', 'cloud'])
  failDocker = false
  at('2026-12-19T19:00:00Z')
  await due()
  assert.deepEqual(calls, ['docker', 'cloud'])
})

test('Cloud Sync 只统计登记会话，范围外失败不能改变任务状态或补齐缺失对象', async () => {
  const other = '999|1|1|1|0|0'
  const raw = ['1|1|0|1|0|0', '2|1|0|1|0|0', other].join('\n')
  const { execution } = await read('dsm-cloud', raw)
  assert.equal(execution.status, 'ok')
  assert.match(execution.evidence[0].summary, /^2\/2 个登记同步会话/)
  assert.deepEqual(execution.items.map(item => item.status), ['ok', 'ok'])
  assert.equal((await read('dsm-cloud', other)).execution.status, 'unknown')
  assert.equal((await read('dsm-cloud', raw.replace('2|1|0', '2|1|1'))).execution.status, 'fail')
  // 暂停的会话与缺失的登记会话需要关注。
  assert.equal((await read('dsm-cloud', raw.replace('2|1|0|1|0|0', '2|1|0|1|0|1'))).execution.status, 'warn')
  assert.equal((await read('dsm-cloud', '1|1|0|1|0|0')).execution.status, 'warn')
})
