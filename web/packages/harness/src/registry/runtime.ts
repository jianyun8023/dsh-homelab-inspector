/**
 * 组件注册表的服务端声明：每个组件的巡检设置与保护 provider 规则。
 *
 * 执行器、目标清单生成器、inventory 校验和保护来源都从这里派生，不再各自维护按系统
 * 硬编码的表。这里只有声明性数据和纯校验函数，不导入采集实现，inventory 校验可以直接
 * 使用而不牵连子进程或网络代码。采集实现与 provider 的绑定见 `sources.ts`。
 */
import type { ProviderForm } from '../types.js'
import { COMPONENTS } from './components.js'
import { scheduleTimes, scheduleWeekday } from '../collector/projection/schedule.js'
import type { ProtectionParams } from '../collector/model.js'

/** 目标清单格式，与生成器的 renderer 白名单一一对应。 */
export type Renderer = 'ssh_hosts_v1' | 'kubectl_context_v1' | 'scrutiny_instances_v1' | 'tplink_hosts_v1'

export interface InspectionRuntime {
  renderer: Renderer
  /** 生成的目标清单文件名，位于 `checks/<组件 id>/`；巡检脚本按此文件名读取。 */
  conf: string
  /** 除通用白名单外，本组件脚本可读取的环境变量（`KEY=` 前缀）。 */
  env: readonly string[]
  /** 每次执行时从 DSH 凭据服务解析、只注入本组件脚本的凭据名。 */
  credentials: readonly string[]
  /** 注入给脚本的辅助程序：环境变量名 → 相对插件包根目录的路径。 */
  helpers: Readonly<Record<string, string>>
}

type Check = (value: unknown) => boolean

export interface ObjectRule {
  /** 覆盖对象 id 的格式；未声明时不限制。 */
  pattern?: RegExp
  min: number
  /** 来源只能证明的对象数上限；单一任务的退出状态不能复制给其它对象。 */
  max?: number
}

export interface ProviderRule {
  label: string
  category: ProviderForm['category']
  params: Readonly<Partial<Record<keyof ProtectionParams, Check>>>
  objects: ObjectRule
  /**
   * source 必须是声明了该组件的节点；未写时为 provider 所属组件，`null` 表示任意节点。
   * source 同时用作 SSH alias 或 kubectl context。
   */
  sourceComponent?: string | null
  /** target 必须是声明了该组件的服务；未写时 target 只是展示文本。 */
  targetComponent?: string
  /** 返回错误消息，`null` 表示计划写法可用。 */
  schedule?: (schedule: string) => string | null
}

export interface ComponentRuntime {
  inspection: InspectionRuntime | null
  providers: Readonly<Record<string, ProviderRule>>
}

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
const SCRUTINY_OBJECT = /^(?:host:[\p{L}\p{N}][\p{L}\p{N} ._-]{0,63}|[A-Za-z0-9][A-Za-z0-9._:-]{0,127})$/u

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

function dailyOnce(schedule: string): string | null {
  return scheduleWeekday(schedule) === null && scheduleTimes(schedule).length === 1 ? null : 'schedule 必须是每日单一时刻，例如 01:00'
}

function weeklyOnce(schedule: string): string | null {
  const weekday = scheduleWeekday(schedule)
  if (weekday === null || scheduleTimes(schedule).length !== 1) return 'schedule 必须是每周单一时刻，例如 每周三 03:01'
  // 飞牛任务库用 day_nos 记录星期；只核实过周一到周六的编码。
  return weekday === 0 ? 'fnOS 周日计划的任务编码尚未核实' : null
}

const SSH_INSPECTION = (conf: string, env: readonly string[] = []): InspectionRuntime => ({
  renderer: 'ssh_hosts_v1', conf, env, credentials: [], helpers: {}
})

const RUNTIMES: Readonly<Record<string, ComponentRuntime>> = {
  openwrt: {
    inspection: SSH_INSPECTION('hosts.conf', [
      'OVERLAY_WARN_PCT=', 'OVERLAY_FAIL_PCT=', 'CONNTRACK_WARN_PCT=', 'CONNTRACK_FAIL_PCT=',
      'WG_STALE_S=', 'NET_ERR_WARN=', 'NET_ERR_FAIL='
    ]),
    providers: {
      'openwrt-rclone': {
        label: 'OpenWrt · rclone', category: 'backup',
        params: { remote: CHECKS.remote, script: CHECKS.path, rcloneConfig: CHECKS.path },
        objects: { pattern: TOKEN, min: 1, max: 1 },
        schedule: dailyOnce
      }
    }
  },
  'proxmox-ve': {
    inspection: SSH_INSPECTION('hosts.conf', ['STORAGE_WARN_PCT=', 'STORAGE_FAIL_PCT=']),
    providers: {
      // PVE 的覆盖对象是 vmid；任务配置与日志按 vmid 核对。
      'proxmox-pbs': { label: 'Proxmox Backup Server', category: 'backup',
        params: {}, objects: { pattern: /^[0-9]{1,9}$/, min: 0 } }
    }
  },
  dsm: {
    inspection: SSH_INSPECTION('hosts.conf'),
    providers: {
      'dsm-hyper': {
        label: 'Hyper Backup', category: 'backup',
        params: { targetDir: CHECKS.token, folders: CHECKS.paths, scheduleTask: CHECKS.positive },
        objects: { pattern: DIGITS, min: 1, max: 1 }
      },
      'dsm-rsync': { label: 'DSM · rsync', category: 'backup',
        params: { taskName: CHECKS.name }, objects: { pattern: DIGITS, min: 1, max: 1 } },
      'dsm-cloud': { label: 'Cloud Sync', category: 'sync',
        params: { database: CHECKS.path }, objects: { pattern: DIGITS, min: 1 } }
    }
  },
  fnos: {
    inspection: SSH_INSPECTION('hosts.conf'),
    providers: {
      'fnos-image': {
        label: 'fnOS 系统镜像', category: 'backup',
        params: { directory: CHECKS.path, prefix: CHECKS.token, device: CHECKS.device },
        objects: { pattern: PARTITION, min: 1 }
      },
      'fnos-remote': {
        label: 'fnOS 远端备份', category: 'backup',
        params: { storageName: CHECKS.name, taskName: CHECKS.name },
        objects: { pattern: DIGITS, min: 1, max: 1 },
        schedule: weeklyOnce
      }
    }
  },
  kubernetes: {
    inspection: { renderer: 'kubectl_context_v1', conf: 'clusters.conf', env: ['KUBE_TIMEOUT=', 'EVENT_WARN_COUNT='], credentials: [], helpers: {} },
    providers: { 'k3s-etcd': { label: 'K3s · etcd', category: 'backup',
        params: {}, objects: { pattern: TOKEN, min: 1 } } }
  },
  tplink: {
    inspection: {
      renderer: 'tplink_hosts_v1',
      conf: 'hosts.conf',
      env: ['NESTWATCH_TPLINK_TIMEOUT='],
      credentials: ['NESTWATCH_TPLINK_PASSWORD'],
      helpers: { NESTWATCH_TPLINK_COLLECTOR: 'scripts/tplink-collector.js' }
    },
    providers: {}
  },
  'adguard-home': { inspection: SSH_INSPECTION('servers.conf'), providers: {} },
  nginx: { inspection: SSH_INSPECTION('hosts.conf'), providers: {} },
  'home-assistant': {
    inspection: SSH_INSPECTION('hosts.conf'),
    providers: { 'ha-backups': { label: 'Home Assistant 备份', category: 'backup',
        params: {}, objects: { pattern: LOCATION, min: 1 } } }
  },
  nut: {
    inspection: SSH_INSPECTION('ups.conf', [
      'CHARGE_WARN_PCT=', 'CHARGE_FAIL_PCT=', 'RUNTIME_WARN_S=', 'RUNTIME_FAIL_S=', 'LOAD_WARN_PCT=', 'LOAD_FAIL_PCT='
    ]),
    providers: {}
  },
  scrutiny: {
    inspection: {
      renderer: 'scrutiny_instances_v1',
      conf: 'instances.conf',
      env: [
        'SCRUTINY_CA_CERT=', 'SCRUTINY_URL=', 'CURL_TIMEOUT=', 'STALE_WARN_DAYS=',
        'CURL_CA_BUNDLE=', 'SSL_CERT_FILE=', 'SSL_CERT_DIR='
      ],
      credentials: [],
      helpers: {}
    },
    providers: {
      // 遥测：source 是上传 SMART 数据的主机，target 是汇总数据的 Scrutiny 服务；覆盖对象必须显式登记，
      // 用 `host:<host_id>` 选中该主机的全部硬盘，或直接写硬盘 id。
      scrutiny: { label: 'Scrutiny 硬盘遥测', category: 'telemetry',
        params: {}, objects: { pattern: SCRUTINY_OBJECT, min: 1 }, sourceComponent: null, targetComponent: 'scrutiny' },
      // 备份是集群中的 CronJob，经 kubectl 读取，source 是集群的 kubectl context。
      'scrutiny-backup': {
        label: 'Scrutiny 数据库备份', category: 'backup',
        params: { namespace: CHECKS.namespace }, objects: { pattern: K8S_NAME, min: 1, max: 1 }, sourceComponent: 'kubernetes'
      }
    }
  },
  argocd: { inspection: null, providers: { argocd: { label: 'Argo CD', category: 'sync',
        params: {}, objects: { min: 0 } } } },
  reflector: { inspection: null, providers: { reflector: { label: 'Reflector', category: 'sync',
        params: {}, objects: { min: 0 } } } }
}

const providerOwners = new Map<string, string>()
for (const { id } of COMPONENTS) {
  const runtime = RUNTIMES[id]
  if (runtime === undefined) throw new Error(`组件 ${id} 缺少运行时声明`)
  for (const [provider, rule] of Object.entries(runtime.providers)) {
    const owner = providerOwners.get(provider)
    if (owner !== undefined) throw new Error(`provider ${provider} 同时登记在 ${owner} 与 ${id}`)
    providerOwners.set(provider, id)
    for (const reference of [rule.sourceComponent, rule.targetComponent]) {
      if (typeof reference === 'string' && !COMPONENTS.some((entry) => entry.id === reference)) {
        throw new Error(`provider ${provider} 引用了未登记的组件 ${reference}`)
      }
    }
  }
}
for (const id of Object.keys(RUNTIMES)) {
  if (!COMPONENTS.some((entry) => entry.id === id)) throw new Error(`运行时声明 ${id} 没有对应的组件清单`)
}

/** 全部已登记的保护 provider。 */
export const PROVIDERS: readonly string[] = Object.freeze([...providerOwners.keys()])

/** 可执行巡检的组件 id，按注册表顺序。 */
export const INSPECTION_COMPONENTS: readonly string[] = Object.freeze(
  COMPONENTS.map((entry) => entry.id).filter((id) => RUNTIMES[id].inspection !== null)
)

export function componentRuntime(id: string): ComponentRuntime | null {
  return Object.hasOwn(RUNTIMES, id) ? RUNTIMES[id] : null
}

export function inspectionRuntime(component: string): InspectionRuntime | null {
  return componentRuntime(component)?.inspection ?? null
}

export function providerOwner(provider: string): string | null {
  return providerOwners.get(provider) ?? null
}

/** source 必须声明的组件；`null` 表示任意节点。 */
export function providerSourceComponent(provider: string): string | null {
  const rule = providerRule(provider)
  if (rule === null) throw new Error(`provider ${provider} 未登记`)
  return rule.sourceComponent === undefined ? providerOwners.get(provider) ?? null : rule.sourceComponent
}

export function providerRule(provider: string): ProviderRule | null {
  const owner = providerOwners.get(provider)
  return owner === undefined ? null : RUNTIMES[owner].providers[provider]
}

// 同一参数在不同来源共用名称，控件类型跟随运行时校验器。校验始终由 providerParams 执行。
const PARAM_LABELS: Record<keyof ProtectionParams, string> = {
  storageName: '存储名称', taskName: '任务名称', directory: '备份目录', prefix: '文件前缀',
  device: '设备名', targetDir: '目标目录', folders: '文件夹路径（逗号分隔）', scheduleTask: '计划任务编号',
  database: '数据库路径', remote: '远端路径', script: '脚本路径', rcloneConfig: 'rclone 配置路径', namespace: '命名空间'
}

const PARAM_HINTS = new Map<Check, string>([
  [CHECKS.name, '1–64 个字符，首字符为字母或数字'],
  [CHECKS.path, '绝对路径，如 /volume1/backup'],
  [CHECKS.paths, '1–32 个绝对路径，逗号分隔'],
  [CHECKS.token, '字母或数字开头，可包含点、下划线、短横线'],
  [CHECKS.device, '小写设备名，如 nvme0n1'],
  [CHECKS.remote, '远端名称与路径，如 archive:backup'],
  [CHECKS.namespace, '小写字母、数字或短横线，如 monitoring'],
  [CHECKS.positive, '正整数']
])

export function providerForms(): ProviderForm[] {
  return PROVIDERS.map(id => {
    const rule = providerRule(id)!
    const keys = Object.keys(rule.params) as (keyof ProtectionParams)[]
    return {
      id,
      label: rule.label,
      category: rule.category,
      scheduleHint: rule.schedule === dailyOnce ? '每天一次，如 01:00' :
        rule.schedule === weeklyOnce ? '每周一次，周一至周六' : null,
      sourceComponent: providerSourceComponent(id),
      targetComponent: rule.targetComponent ?? null,
      minObjects: rule.objects.min,
      maxObjects: rule.objects.max ?? null,
      params: keys.map(key => ({
        key,
        label: PARAM_LABELS[key],
        hint: PARAM_HINTS.get(rule.params[key]!)!,
        kind: rule.params[key] === CHECKS.paths ? 'list' : rule.params[key] === CHECKS.positive ? 'number' : 'text'
      }))
    }
  })
}
