import type { ProtectionDefinition, ProtectionExecution, ProtectionItem, ProtectionObservation, ProtectionStatus } from '../model.js'
import { providerParams, type ProviderParams } from '../protection-params.js'
import { scheduleTimes, scheduleWeekday } from '../projection/schedule.js'
import type { ProtectionSource } from './protection.js'
import { sshArgs, type CommandRunner } from './protection-command.js'

// 远端脚本固定在插件内。站点参数经 `protection-params.ts` 校验后只通过 `set --` 以位置参数
// 传入，不拼进脚本正文。设备只返回统计字段，不带脚本内容、账户配置或文件列表。
const FNOS = `python3 -IB - "$1" "$2" "$3" <<'FNOS_SQL'
import json, sqlite3, sys
task_id, storage, name = int(sys.argv[1]), sys.argv[2], sys.argv[3]
db = sqlite3.connect("file:/usr/trim/var/backup_service/basic_backup.db3?mode=ro", uri=True)
db.execute("PRAGMA query_only=ON")
rows = db.execute("""
 SELECT o.id,o.start_time,o.finished_time,o.status,o.error_code,o.files_count,
        o.completed_count,o.ignoring_files,o.total_size,o.completed_size,
        t.last_operation_id,t.day_nos,t.action_time
 FROM user_tasks t JOIN operations o ON o.task_id=t.id AND o.uid=t.uid
 JOIN storages s ON t.target_id=s.id
 WHERE t.id=? AND t.direction=0 AND t.source_id=0
   AND s.name=? AND t.name=?
 ORDER BY o.start_time DESC LIMIT 100
""", (task_id, storage, name))
print(json.dumps(list(rows)))
FNOS_SQL`

const IMAGE = `set -eu
root=$1 prefix=$2 device=$3
shift 3
cd "$root"
for dir in "$prefix"-????????-??????; do
  [ -d "$dir" ] || continue
  for part in "$@"; do
    file="$dir/$device$part.img.gz"
    if [ -s "$file" ]; then stat -c "$dir|$part|%Y|%s" "$file"; fi
  done
done`

const HYPER = `set -eu
cd /var/packages/HyperBackup
grep -Fxq "target_dir=\\"$1\\"" etc/synobackup.conf
grep -Fxq "backup_folders=$2" etc/synobackup.conf
grep -Fxq 'state=enabled' "/usr/syno/etc/synoschedule.d/root/$3.task"
awk -F= -v section="[task_$4]" '/^\\[/ {active=($0==section)} active && /^(end_time|last_backup_success_time|last_backup_success_version|result|error_code)=/ {print}' var/last_result/backup.last`

// 任务号只允许数字，可以直接放进只读 SQL。
const RSYNC = `set -eu
task="/usr/syno/etc/synoschedule.d/root/$1.task"
grep -Fxq 'state=enabled' "$task"
grep -Fxq "name=$2" "$task"
sqlite3 -readonly /usr/syno/etc/sched_status.sqlite "SELECT timestamp,stop_time,status_code FROM task_status WHERE app='SYNO.SDS.TaskScheduler.Script' AND task_id=$1 ORDER BY timestamp DESC LIMIT 31"`

const CLOUD = `sqlite3 -readonly "$1" "SELECT s.id,s.status,s.error,c.status,c.error,c.pause FROM session_table s JOIN connection_table c ON c.id=s.conn_id WHERE s.removed_time IS NULL ORDER BY s.id"`

// 位置在宿主端按登记对象筛选，设备只返回各位置的大小与加密标记。
const HA = `set -eu
data=$(ha backups list --raw-json)
printf '%s' "$data" | jq -ce '[.data.backups[] | select(.content.homeassistant == true) |
  [.slug,.date,.type,(.content.addons|length),(.location_attributes|with_entries(.value |= {size_bytes,protected}))]]'`

// crontab 行按空白归一后必须以「计划 脚本」开头；只列登记的远端目录，文件名在宿主端严格校验。
const OPENWRT = `set -eu
crontab -l | awk -v want="$1 $2" '{ $1 = $1 } index($0 " ", want " ") == 1 { found = 1 } END { exit !found }'
grep -Fq -- "$3" "$2"
rclone --config="$4" lsf "$3" --files-only --max-depth 1 --include 'backup-OpenWrt-*.tar.gz' --format stp --retries 1 --low-level-retries 1`

interface Result {
  id: string
  summary: string
  status: ProtectionStatus
  startedAt?: string
  finishedAt?: string
  artifactAt?: string
  objects?: Array<{ id: string; status: ProtectionStatus; summary: string; artifactAt?: string }>
}

function quote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

function withArguments(script: string, args: string[]): string {
  return args.length === 0 ? script : `set -- ${args.map(quote).join(' ')}\n${script}`
}

function instant(value: unknown, now: Date): string {
  const time = typeof value === 'number' ? value * 1000 : typeof value === 'string' ? Date.parse(value) : NaN
  if (!(time > 0 && time <= now.getTime())) throw new Error('来源时间无效或晚于采集时间')
  return new Date(time).toISOString()
}

function size(bytes: number): string {
  return bytes >= 2 ** 30 ? (bytes / 2 ** 30).toFixed(1) + ' GiB' : (bytes / 2 ** 20).toFixed(1) + ' MiB'
}

function rows(raw: string): unknown[][] {
  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch {
    throw new Error('备份来源未返回有效 JSON')
  }
  if (!Array.isArray(data) || !data.every(Array.isArray)) throw new Error('备份列表格式错误')
  return data
}

function count(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('备份统计字段异常')
  return value
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function fnos(raw: string, job: ProtectionDefinition, now: Date): Result[] {
  const [[hour, minute]] = scheduleTimes(job.schedule)
  const days = `${scheduleWeekday(job.schedule)},`
  const seconds = hour * 3600 + minute * 60
  return rows(raw).map(([id, start, end, status, code, total, done, ignored, bytes, copied, last, dayNos, at], i) => {
    if (i === 0 && (id !== last || dayNos !== days || at !== seconds)) throw new Error('飞牛最新操作或每周计划与登记不符')
    const startedAt = instant(count(start), now)
    const finishedAt = end ? instant(count(end), now) : undefined
    const run = String(count(id))
    if (count(code) !== 0 || status === 4) {
      return { id: run, startedAt, finishedAt, status: 'fail', summary: '飞牛任务失败 · 错误码 ' + code }
    }
    if (status !== 3 || !finishedAt) return { id: run, startedAt, status: 'unknown', summary: '飞牛未报告完成' }
    const completed = count(done)
    const completedBytes = count(copied)
    const expectedFiles = count(total)
    const expectedBytes = count(bytes)
    const complete = completed + count(ignored) === expectedFiles && completedBytes === expectedBytes && completed > 0 && completedBytes > 0
    return { id: run, startedAt, finishedAt, status: complete ? 'ok' : 'warn',
      summary: `完成 ${done}/${total} 个文件 · 忽略 ${ignored} · ${size(completedBytes)}${complete ? '' : ' · 数量或字节未对齐'}` }
  })
}

function homeAssistant(raw: string, job: ProtectionDefinition, now: Date): Result[] {
  const entries = rows(raw)
  return entries.map(([slug, date, type, addons, attributes]) => {
    if (typeof slug !== 'string' || !/^[a-f0-9]{8}$/.test(slug) || !attributes || typeof attributes !== 'object') {
      throw new Error('HA 备份元数据无效')
    }
    const artifactAt = instant(date, now)
    const objects = job.included.map(({ id }) => {
      const location = Object.hasOwn(attributes, id) ? (attributes as Record<string, { size_bytes?: number; protected?: boolean }>)[id] : undefined
      if (!location || !count(location.size_bytes)) return { id, status: 'unknown' as const, summary: '此份备份缺少该位置的副本' }
      return { id, status: 'ok' as const, artifactAt, summary: size(count(location.size_bytes)) + (location.protected === true ? ' · 已加密' : '') }
    })
    const present = objects.filter(item => item.status === 'ok').length
    return { id: slug, artifactAt, objects, status: present ? 'warn' : 'unknown',
      summary: `${type === 'full' ? '完整' : '部分'}备份 · 含 HA 和 ${count(addons)} 个加载项 · ${present}/${objects.length} 个位置有副本` }
  })
}

// rclone lsf 的修改时间按设备本地时间输出，登记时区目前只核实过 Asia/Shanghai。
function archives(lines: string[], now: Date): Result[] {
  return lines.map(line => {
    const match = /^(\d+);(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d);backup-OpenWrt-(\d{4}-\d\d-\d\d-\d{6})\.tar\.gz$/.exec(line)
    if (!match) throw new Error('远端备份列表格式错误')
    const bytes = count(Number(match[1]))
    const artifactAt = instant(match[2] + 'T' + match[3] + '+08:00', now)
    return { id: match[4], artifactAt, status: bytes ? 'warn' : 'fail',
      summary: bytes ? `远端 · ${size(bytes)} · 仅核对文件元数据` : '远端备份文件为空' }
  })
}

function image(lines: string[], job: ProtectionDefinition, params: ProviderParams, now: Date): Result[] {
  const newest = lines.sort().at(-1)?.split('|')[0]
  if (!newest) return []
  if (!new RegExp(`^${escapeRegExp(params.prefix)}-\\d{8}-\\d{6}$`).test(newest)) throw new Error('镜像目录格式异常')
  const objects = lines.filter(line => line.startsWith(newest + '|')).map(line => {
    const [, partition, modified, bytes] = line.split('|')
    return { id: partition, status: 'ok' as const, artifactAt: instant(Number(modified), now), summary: size(count(Number(bytes))) }
  })
  return [{ id: newest, objects, status: 'warn', artifactAt: objects.map(item => item.artifactAt).sort().at(-1),
    summary: `本地 ${objects.length}/${job.included.length} 个分区镜像 · 未校验内容及网盘副本` }]
}

function hyper(lines: string[], job: ProtectionDefinition, params: ProviderParams, now: Date): Result[] {
  const data = Object.fromEntries(lines.map(line => line.split('=')))
  const finishedAt = instant(Number(data.end_time), now)
  const ok = data.result === '"done"' && data.error_code === '0'
  if (!ok) return [{ id: finishedAt, finishedAt, status: 'fail', summary: `Hyper Backup 未成功 · 请检查来源任务 ${job.included[0].id}` }]
  const version = count(Number(data.last_backup_success_version))
  const success = instant(Number(data.last_backup_success_time), now)
  if (!version || success > finishedAt) throw new Error('Hyper Backup 最近成功版本与时间不一致')
  return [{ id: String(version), finishedAt: success, status: 'ok', summary: `Hyper Backup · 成功版本 #${version} · ${params.folders.length} 个已选目录` }]
}

function rsync(lines: string[], job: ProtectionDefinition, now: Date): Result[] {
  return lines.map(line => {
    const [start, end, code] = line.split('|')
    const startedAt = instant(Number(start), now)
    const finishedAt = Number(end) > 0 ? instant(Number(end), now) : undefined
    const status = code === '7' ? 'fail' : code === '3' && finishedAt ? 'ok' : 'unknown'
    return { id: start, startedAt, finishedAt, status, summary: `DSM 计划任务 ${job.included[0].id} · 状态码 ${count(Number(code))} · 本地 rsync` }
  })
}

function cloud(lines: string[], job: ProtectionDefinition): Result[] {
  const included = new Set(job.included.map(object => object.id))
  const objects = lines.filter(line => included.has(line.split('|', 1)[0])).map(line => {
    const [id, state, error, connection, connectionError, paused] = line.split('|').map(Number)
    const failed = count(error) !== 0 || count(connectionError) !== 0
    const summary = `会话状态 ${count(state)} · 连接状态 ${count(connection)} · ${paused ? '已暂停' : '未暂停'} · 错误码 ${error}/${connectionError}`
    return { id: String(count(id)), status: failed ? 'fail' as const : 'warn' as const, summary }
  })
  return [{ id: 'sessions', objects, status: objects.some(item => item.status === 'fail') ? 'fail' : 'warn',
    summary: `${objects.length} 个同步会话 · 无文件级完成证据` }]
}

const SCRUTINY_JOBS = 'jsonpath={range .items[*]}{.metadata.name}{"|"}{.metadata.ownerReferences[0].name}{"|"}{.status.startTime}{"|"}{.status.completionTime}{"|"}{.status.conditions[?(@.status=="True")].type}{"\\n"}{end}'
const ETCD_FILES = 'jsonpath={range .items[*]}{.spec.nodeName}{"|"}{.spec.snapshotName}{"|"}{.status.creationTime}{"|"}{.status.readyToUse}{"|"}{.status.size}{"\\n"}{end}'

function scrutiny(lines: string[], job: ProtectionDefinition, now: Date): Result[] {
  const cronJob = job.included[0].id
  const pattern = new RegExp(`^${escapeRegExp(cronJob)}-\\d+$`)
  return lines.flatMap<Result>(line => {
    const [name, owner, start, end, conditions] = line.split('|')
    if (owner !== cronJob || !pattern.test(name)) return []
    const startedAt = start ? instant(start, now) : undefined
    const finishedAt = end ? instant(end, now) : undefined
    const state = conditions.split(' ')
    const status = state.includes('Failed') ? 'fail' : state.includes('Complete') && finishedAt ? 'ok' : 'unknown'
    return [{ id: name, startedAt, finishedAt, status, summary: status === 'ok' ? 'Kubernetes Job 已完成' : status === 'fail' ? 'Kubernetes Job 失败' : 'Job 未报告完成' }]
  })
}

function etcd(lines: string[], job: ProtectionDefinition, now: Date): Result[] {
  const files = lines.map(line => line.split('|'))
  const objects = job.included.map(({ id }) => {
    const latest = files.filter(([node, name]) => node === id && name.startsWith('etcd-snapshot-' + node + '-'))
      .sort((a, b) => b[2].localeCompare(a[2]))[0]
    if (!latest) return { id, status: 'unknown' as const, summary: '没有该节点的定时快照' }
    const [, , date, ready, bytes] = latest
    const artifactAt = instant(date, now)
    const valid = ready === 'true' && count(Number(bytes)) > 0
    const late = job.rpoSeconds && now.getTime() - Date.parse(artifactAt) > job.rpoSeconds * 1000
    return { id, artifactAt, status: !valid || late ? 'fail' as const : 'ok' as const,
      summary: !valid ? '快照未就绪或为空' : late ? '快照已超期' : '已就绪 · ' + size(Number(bytes)) }
  })
  const ready = objects.filter(item => item.status === 'ok').length
  const artifactAt = objects.map(item => item.artifactAt).filter(Boolean).sort()[0]
  if (!artifactAt) return []
  return [{ id: artifactAt, objects, artifactAt, status: objects.some(item => item.status === 'fail') ? 'fail' : 'warn',
    summary: `${ready}/${objects.length} 个节点有近期就绪快照 · 按最早一份计算` }]
}

function execution(job: ProtectionDefinition, result: Result, now: Date): ProtectionExecution {
  const observedAt = now.toISOString()
  const { id, startedAt = null, finishedAt = null, summary, artifactAt } = result
  if (startedAt && finishedAt && startedAt > finishedAt) throw new Error('任务结束早于开始')
  const durationSeconds = startedAt && finishedAt ? Math.round((Date.parse(finishedAt) - Date.parse(startedAt)) / 1000) : null
  const evidence = { kind: job.provider, ref: job.source + '/' + job.provider + '/' + id, runId: id, observedAt, summary, artifactAt }
  const items: ProtectionItem[] = job.included.map(object => {
    const entry = result.objects?.find(item => item.id === object.id)
    const status = result.objects ? entry?.status ?? 'unknown' : result.status === 'warn' && artifactAt ? 'ok' : result.status
    const detail = result.objects ? entry?.summary ?? '未找到登记对象' : summary
    return {
      objectId: object.id, objectType: object.kind, name: object.name, status, startedAt, finishedAt, durationSeconds,
      error: status === 'fail' || status === 'unknown' ? detail : null, runId: id, observedAt,
      evidence: [{ ...evidence, ref: evidence.ref + '/' + object.id, summary: detail, artifactAt: result.objects ? entry?.artifactAt : artifactAt }]
    }
  })
  const status = items.every(item => item.status === 'unknown') ? 'unknown' : result.status
  return {
    jobId: job.jobId, executionId: job.jobId + '/' + id, scheduledAt: null, startedAt, finishedAt, nextAt: null,
    status, condition: status === 'fail' ? 'failed' : status === 'unknown' ? 'unknown' : 'observed',
    durationSeconds, items, error: status === 'fail' || status === 'unknown' ? summary : null, runId: id, observedAt, evidence: [evidence]
  }
}

/** 远端读取方式：固定 SSH 脚本加位置参数，或固定的 kubectl 只读参数。 */
type Remote = { command: 'ssh'; script: string; args: string[] } | { command: 'kubectl'; args: string[] }

interface Output {
  raw: string
  lines: string[]
}

interface BackupCollector {
  remote(job: ProtectionDefinition, params: ProviderParams): Remote
  parse(output: Output, job: ProtectionDefinition, params: ProviderParams, now: Date): Result[]
  /** 来源读取了任务自身的配置（计划、目标），而不只是副本或状态。 */
  configObserved: boolean
  /** 来源只给出当前状态、没有逐次执行记录，执行 id 按观测时间生成。 */
  snapshotOnly?: boolean
}

/** 每个 provider 的远端读取与解析；provider 规则（参数、对象、计划）在组件注册表中声明。 */
const COLLECTORS: Readonly<Record<string, BackupCollector>> = {
  'fnos-remote': {
    remote: (job, params) => ({ command: 'ssh', script: FNOS, args: [job.included[0].id, params.storageName, params.taskName] }),
    parse: ({ raw }, job, _params, now) => fnos(raw, job, now),
    configObserved: true
  },
  'fnos-image': {
    remote: (job, params) => ({
      command: 'ssh', script: IMAGE, args: [params.directory, params.prefix, params.device, ...job.included.map(object => object.id)]
    }),
    parse: ({ lines }, job, params, now) => image(lines, job, params, now),
    configObserved: false
  },
  'dsm-hyper': {
    remote: (job, params) => ({
      command: 'ssh', script: HYPER, args: [params.targetDir, JSON.stringify(params.folders), String(params.scheduleTask), job.included[0].id]
    }),
    parse: ({ lines }, job, params, now) => hyper(lines, job, params, now),
    configObserved: true
  },
  'dsm-rsync': {
    remote: (job, params) => ({ command: 'ssh', script: RSYNC, args: [job.included[0].id, params.taskName] }),
    parse: ({ lines }, job, _params, now) => rsync(lines, job, now),
    configObserved: true
  },
  'dsm-cloud': {
    remote: (_job, params) => ({ command: 'ssh', script: CLOUD, args: [params.database] }),
    parse: ({ lines }, job) => cloud(lines, job),
    configObserved: true,
    snapshotOnly: true
  },
  'ha-backups': {
    remote: () => ({ command: 'ssh', script: HA, args: [] }),
    parse: ({ raw }, job, _params, now) => homeAssistant(raw, job, now),
    configObserved: false
  },
  'openwrt-rclone': {
    remote: (job, params) => {
      const [[hour, minute]] = scheduleTimes(job.schedule)
      return { command: 'ssh', script: OPENWRT, args: [`${minute} ${hour} * * *`, params.script, params.remote, params.rcloneConfig] }
    },
    parse: ({ lines }, _job, _params, now) => archives(lines, now),
    configObserved: true
  },
  'k3s-etcd': {
    remote: () => ({ command: 'kubectl', args: ['get', 'etcdsnapshotfiles.k3s.cattle.io', '-o', ETCD_FILES] }),
    parse: ({ lines }, job, _params, now) => etcd(lines, job, now),
    configObserved: false,
    snapshotOnly: true
  },
  'scrutiny-backup': {
    remote: (_job, params) => ({ command: 'kubectl', args: ['-n', params.namespace, 'get', 'jobs', '-o', SCRUTINY_JOBS] }),
    parse: ({ lines }, job, _params, now) => scrutiny(lines, job, now),
    configObserved: false
  }
}

async function collect(run: CommandRunner, collector: BackupCollector, job: ProtectionDefinition, now: Date, signal?: AbortSignal): Promise<ProtectionObservation> {
  const params = providerParams(job)
  const remote = collector.remote(job, params)
  const raw = remote.command === 'kubectl'
    ? await run('kubectl', ['--context', job.source, ...remote.args], signal)
    : await run('ssh', sshArgs(job.source, [withArguments(remote.script, remote.args)]), signal)
  const lines = raw.trim().split(/\r?\n/).filter(Boolean)
  const results = collector.parse({ raw, lines }, job, params, now)
  const time = (r: Result) => Date.parse(r.startedAt ?? r.finishedAt ?? r.artifactAt ?? '')
  results.sort((a, b) => time(b) - time(a))
  const [latest, ...prior] = results
  if (!latest) throw new Error('未找到匹配的备份证据')
  const current = execution(job, latest, now)
  if (collector.snapshotOnly) current.executionId = job.jobId + '-' + now.getTime()
  const cutoff = now.getTime() - 30 * 86400000
  const history = prior.filter(row => (row.finishedAt ? Date.parse(row.finishedAt) : time(row)) >= cutoff)
    .map(row => execution(job, row, now))
  return {
    jobId: job.jobId, observedAt: now.toISOString(), configObserved: collector.configObserved,
    schedule: null, target: null, retention: null, error: null, execution: current, history
  }
}

/** 按 provider 返回备份来源；绑定到组件注册表的工作在 `registry/sources.ts`。 */
export function backupSources(run: CommandRunner): Record<string, ProtectionSource> {
  return Object.fromEntries(Object.entries(COLLECTORS).map(([provider, collector]) => [
    provider, { collect: (job, now, signal) => collect(run, collector, job, now, signal) } satisfies ProtectionSource
  ]))
}
