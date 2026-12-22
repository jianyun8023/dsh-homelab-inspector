/**
 * 保护任务的 provider 规则校验。
 *
 * 规则来自组件注册表（`registry/runtime.ts`）：provider 必须已登记，`params` 只接受该
 * provider 声明的字段并逐项校验格式，覆盖对象 id、数量与计划写法也按声明检查。远端
 * 脚本固定在插件内，站点差异只经这些已校验的值以位置参数传入，不拼进脚本正文。
 * inventory 加载/保存与每次采集都走同一套校验，格式不符时直接拒绝，不尝试修正。
 */
import type { ProtectionParams } from './model.js'
import { providerRule, SOURCE_PATTERN } from '../registry/runtime.js'

export { SOURCE_PATTERN }

/** 校验通过后，provider 声明的字段都存在。 */
export type ProviderParams = Required<ProtectionParams>

export interface ProviderJob {
  provider: string
  source: string
  schedule: string
  included: Array<{ id: string }>
  params?: ProtectionParams | null
}

/** 校验并返回 provider 参数。错误消息不回显参数值，避免把配置内容带进日志。 */
export function providerParams(job: ProviderJob): ProviderParams {
  const rule = providerRule(job.provider)
  if (rule === null) throw new Error(`provider ${job.provider} 未登记`)
  if (!SOURCE_PATTERN.test(job.source)) throw new Error('source 必须是已登记的 SSH alias 或 kubectl context 名')
  const params = (job.params ?? {}) as Record<string, unknown>
  for (const key of Object.keys(params)) {
    if (!Object.hasOwn(rule.params, key)) throw new Error(`provider ${job.provider} 不接受参数 ${key}`)
  }
  for (const [key, check] of Object.entries(rule.params)) {
    if (!check?.(params[key])) throw new Error(`params.${key} 缺失或格式无效`)
  }
  const { pattern, min, max } = rule.objects
  if (job.included.length < min) throw new Error('缺少覆盖对象')
  if (max !== undefined && job.included.length > max) throw new Error(`provider ${job.provider} 只能登记 ${max} 个覆盖对象`)
  for (const object of job.included) {
    if (pattern !== undefined && !pattern.test(object.id)) throw new Error(`覆盖对象 ${object.id} 的 id 格式不符合 ${job.provider}`)
  }
  const scheduleError = rule.schedule?.(job.schedule)
  if (scheduleError) throw new Error(scheduleError)
  return params as ProviderParams
}
