/**
 * 组件注册表的服务端声明：每个组件的巡检设置与保护 provider 规则。
 *
 * 执行器、目标清单生成器、inventory 校验和保护来源都从这里派生，不再各自维护按系统
 * 硬编码的表。这里只有声明性数据和纯校验函数，不导入采集实现，inventory 校验可以直接
 * 使用而不牵连子进程或网络代码。采集实现与 provider 的绑定见 `sources.ts`。
 */
import { COMPONENTS } from './components.js'
import { scheduleTimes, scheduleWeekday } from '../collector/projection/schedule.js'
import type { ProtectionParams } from '../collector/model.js'

/** 目标清单格式，与生成器的 renderer 白名单一一对应。 */
export type Renderer = 'ssh_hosts_v1' | 'kubectl_context_v1' | 'scrutiny_instances_v1' | 'tplink_hosts_v1'

export interface InspectionRuntime {
  renderer: Renderer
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
  params: Readonly<Partial<Record<keyof ProtectionParams, Check>>>
  objects: ObjectRule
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

const SSH_INSPECTION = (env: readonly string[] = []): InspectionRuntime => ({
  renderer: 'ssh_hosts_v1', env, credentials: [], helpers: {}
})

const RUNTIMES: Readonly<Record<string, ComponentRuntime>> = {
  openwrt: {
    inspection: SSH_INSPECTION([
      'OVERLAY_WARN_PCT=', 'OVERLAY_FAIL_PCT=', 'CONNTRACK_WARN_PCT=', 'CONNTRACK_FAIL_PCT=',
      'WG_STALE_S=', 'NET_ERR_WARN=', 'NET_ERR_FAIL='
    ]),
    providers: {
      'openwrt-rclone': {
        params: { remote: CHECKS.remote, script: CHECKS.path, rcloneConfig: CHECKS.path },
        objects: { pattern: TOKEN, min: 1, max: 1 },
        schedule: dailyOnce
      }
    }
  },
  'proxmox-ve': {
    inspection: SSH_INSPECTION(['STORAGE_WARN_PCT=', 'STORAGE_FAIL_PCT=']),
    providers: {
      // PVE 的覆盖对象是 vmid；任务配置与日志按 vmid 核对。
      'proxmox-pbs': { params: {}, objects: { pattern: /^[0-9]{1,9}$/, min: 0 } }
    }
  },
  dsm: {
    inspection: SSH_INSPECTION(),
    providers: {
      'dsm-hyper': {
        params: { targetDir: CHECKS.token, folders: CHECKS.paths, scheduleTask: CHECKS.positive },
        objects: { pattern: DIGITS, min: 1, max: 1 }
      },
      'dsm-rsync': { params: { taskName: CHECKS.name }, objects: { pattern: DIGITS, min: 1, max: 1 } },
      'dsm-cloud': { params: { database: CHECKS.path }, objects: { pattern: DIGITS, min: 1 } }
    }
  },
  fnos: {
    inspection: SSH_INSPECTION(),
    providers: {
      'fnos-image': {
        params: { directory: CHECKS.path, prefix: CHECKS.token, device: CHECKS.device },
        objects: { pattern: PARTITION, min: 1 }
      },
      'fnos-remote': {
        params: { storageName: CHECKS.name, taskName: CHECKS.name },
        objects: { pattern: DIGITS, min: 1, max: 1 },
        schedule: weeklyOnce
      }
    }
  },
  kubernetes: {
    inspection: { renderer: 'kubectl_context_v1', env: ['KUBE_TIMEOUT=', 'EVENT_WARN_COUNT='], credentials: [], helpers: {} },
    providers: { 'k3s-etcd': { params: {}, objects: { pattern: TOKEN, min: 1 } } }
  },
  tplink: {
    inspection: {
      renderer: 'tplink_hosts_v1',
      env: ['NESTWATCH_TPLINK_TIMEOUT='],
      credentials: ['NESTWATCH_TPLINK_PASSWORD'],
      helpers: { NESTWATCH_TPLINK_COLLECTOR: 'scripts/tplink-collector.js' }
    },
    providers: {}
  },
  'adguard-home': { inspection: SSH_INSPECTION(), providers: {} },
  nginx: { inspection: SSH_INSPECTION(), providers: {} },
  'home-assistant': {
    inspection: SSH_INSPECTION(),
    providers: { 'ha-backups': { params: {}, objects: { pattern: LOCATION, min: 1 } } }
  },
  nut: {
    inspection: SSH_INSPECTION([
      'CHARGE_WARN_PCT=', 'CHARGE_FAIL_PCT=', 'RUNTIME_WARN_S=', 'RUNTIME_FAIL_S=', 'LOAD_WARN_PCT=', 'LOAD_FAIL_PCT='
    ]),
    providers: {}
  },
  scrutiny: {
    inspection: {
      renderer: 'scrutiny_instances_v1',
      env: [
        'SCRUTINY_CA_CERT=', 'SCRUTINY_URL=', 'CURL_TIMEOUT=', 'STALE_WARN_DAYS=',
        'CURL_CA_BUNDLE=', 'SSL_CERT_FILE=', 'SSL_CERT_DIR='
      ],
      credentials: [],
      helpers: {}
    },
    providers: {
      scrutiny: { params: {}, objects: { min: 0 } },
      'scrutiny-backup': { params: { namespace: CHECKS.namespace }, objects: { pattern: K8S_NAME, min: 1, max: 1 } }
    }
  },
  argocd: { inspection: null, providers: { argocd: { params: {}, objects: { min: 0 } } } },
  reflector: { inspection: null, providers: { reflector: { params: {}, objects: { min: 0 } } } }
}

const providerOwners = new Map<string, string>()
for (const { id } of COMPONENTS) {
  const runtime = RUNTIMES[id]
  if (runtime === undefined) throw new Error(`组件 ${id} 缺少运行时声明`)
  for (const provider of Object.keys(runtime.providers)) {
    const owner = providerOwners.get(provider)
    if (owner !== undefined) throw new Error(`provider ${provider} 同时登记在 ${owner} 与 ${id}`)
    providerOwners.set(provider, id)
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

export function providerRule(provider: string): ProviderRule | null {
  const owner = providerOwners.get(provider)
  return owner === undefined ? null : RUNTIMES[owner].providers[provider]
}
