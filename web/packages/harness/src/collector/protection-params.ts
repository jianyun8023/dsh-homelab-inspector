/**
 * 备份来源的站点参数校验。
 *
 * 远端脚本固定在 `sources/backups.ts`；任务 ID、路径、云盘名等站点差异只能经
 * `protectionJobs[].params` 与 `included[].id` 提供，并且只接受下表登记的字段和格式。
 * 这些值随后以位置参数传给远端脚本，不会拼进脚本正文。inventory 加载/保存与每次采集
 * 都走同一套校验，格式不符时直接拒绝，不尝试修正。
 */
import type { ProtectionParams } from './model.js'
import { scheduleTimes, scheduleWeekday } from './projection/schedule.js'

/** SSH alias 与 kubectl context：不能以 `-` 开头，避免被当作命令行选项。 */
export const SOURCE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/

const DIGITS = /^[0-9]{1,12}$/
const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const NAME = /^[\p{L}\p{N}][\p{L}\p{N} ._()-]{0,63}$/u
const PATH = /^\/[A-Za-z0-9@._/-]{0,254}$/
const DEVICE = /^[a-z][a-z0-9]{0,15}$/
const PARTITION = /^[a-z0-9]{1,8}$/
const REMOTE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}:[A-Za-z0-9._/-]{0,255}$/
const K8S_NAME = /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/
const LOCATION = /^[A-Za-z0-9._-]{1,64}$/

type Check = (value: unknown) => boolean

function text(pattern: RegExp): Check {
  return (value) => typeof value === 'string' && pattern.test(value)
}

function absolutePath(value: unknown): boolean {
  return typeof value === 'string' && PATH.test(value) && !value.split('/').includes('..')
}

const CHECKS = {
  name: text(NAME),
  token: text(TOKEN),
  path: absolutePath,
  device: text(DEVICE),
  remote: text(REMOTE),
  namespace: text(K8S_NAME),
  paths: (value: unknown) => Array.isArray(value) && value.length > 0 && value.length <= 32 && value.every(absolutePath),
  positive: (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0
} satisfies Record<string, Check>

interface Rule {
  params: Partial<Record<keyof ProtectionParams, Check>>
  /** 覆盖对象 id 的格式；`single` 表示来源只证明一个对象。 */
  objects: RegExp
  single?: boolean
  schedule?: (schedule: string) => string | null
}

function dailyOnce(schedule: string): string | null {
  return scheduleWeekday(schedule) === null && scheduleTimes(schedule).length === 1 ? null : 'schedule 必须是每日单一时刻，例如 01:00'
}

function weeklyOnce(schedule: string): string | null {
  const weekday = scheduleWeekday(schedule)
  if (weekday === null || scheduleTimes(schedule).length !== 1) return 'schedule 必须是每周单一时刻，例如 每周三 03:01'
  // 飞牛任务库用 day_nos 记录星期；只核实过周一到周六的编码。
  return weekday === 0 ? 'fnOS 周日计划的任务编码尚未核实' : null
}

const RULES: Record<string, Rule> = {
  'fnos-remote': { params: { storageName: CHECKS.name, taskName: CHECKS.name }, objects: DIGITS, single: true, schedule: weeklyOnce },
  'fnos-image': { params: { directory: CHECKS.path, prefix: CHECKS.token, device: CHECKS.device }, objects: PARTITION },
  'dsm-hyper': { params: { targetDir: CHECKS.token, folders: CHECKS.paths, scheduleTask: CHECKS.positive }, objects: DIGITS, single: true },
  'dsm-rsync': { params: { taskName: CHECKS.name }, objects: DIGITS, single: true },
  'dsm-cloud': { params: { database: CHECKS.path }, objects: DIGITS },
  'openwrt-rclone': { params: { remote: CHECKS.remote, script: CHECKS.path, rcloneConfig: CHECKS.path }, objects: TOKEN, single: true, schedule: dailyOnce },
  'scrutiny-backup': { params: { namespace: CHECKS.namespace }, objects: K8S_NAME, single: true },
  'ha-backups': { params: {}, objects: LOCATION },
  'k3s-etcd': { params: {}, objects: TOKEN }
}

/** 由插件内固定脚本采集的备份 provider。 */
export const BACKUP_PROVIDERS = Object.keys(RULES)

/** 校验通过后各 provider 登记的字段都存在。 */
export type BackupParams = Required<ProtectionParams>

/**
 * 校验并返回备份来源参数。非备份 provider 不接受 params。
 * 错误消息不回显参数值，避免把配置内容带进日志。
 */
export interface BackupJob {
  provider: string
  source: string
  schedule: string
  included: Array<{ id: string }>
  params?: ProtectionParams | null
}

export function backupParams(job: BackupJob): BackupParams {
  const rule = RULES[job.provider]
  const params = (job.params ?? {}) as Record<string, unknown>
  if (rule === undefined) {
    if (Object.keys(params).length > 0) throw new Error(`provider ${job.provider} 不接受 params`)
    return params as BackupParams
  }
  if (!SOURCE_PATTERN.test(job.source)) throw new Error('source 必须是已登记的 SSH alias 或 kubectl context 名')
  for (const key of Object.keys(params)) {
    if (!(key in rule.params)) throw new Error(`provider ${job.provider} 不接受参数 ${key}`)
  }
  for (const [key, check] of Object.entries(rule.params)) {
    if (!check(params[key])) throw new Error(`params.${key} 缺失或格式无效`)
  }
  if (job.included.length === 0) throw new Error('缺少备份对象')
  if (rule.single && job.included.length !== 1) throw new Error(`provider ${job.provider} 只能登记一个覆盖对象`)
  for (const object of job.included) {
    if (!rule.objects.test(object.id)) throw new Error(`覆盖对象 ${object.id} 的 id 格式不符合 ${job.provider}`)
  }
  const scheduleError = rule.schedule?.(job.schedule)
  if (scheduleError) throw new Error(scheduleError)
  return params as BackupParams
}
