/**
 * 组件注册表中保护 provider 与采集实现的绑定。
 *
 * 每个已登记的 provider 必须恰好对应一个实现；缺失或多出都在构造时显式报错，
 * 不会在运行时把任务静默记成“来源未配置”。
 */
import { backupSources } from '../collector/sources/backups.js'
import type { CommandRunner } from '../collector/sources/protection-command.js'
import type { ProtectionSource } from '../collector/sources/protection.js'
import { ProxmoxSource } from '../collector/sources/proxmox-pbs.js'
import { ArgoCDSource } from '../collector/sources/argocd.js'
import { ReflectorSource, type ReflectorMetadataReader } from '../collector/sources/reflector.js'
import { ScrutinySource, type ScrutinyOverviewSource } from '../collector/sources/scrutiny-telemetry.js'
import { PROVIDERS } from './runtime.js'

export interface SourceDependencies {
  run: CommandRunner
  readReflectorMetadata: ReflectorMetadataReader
  scrutiny: ScrutinyOverviewSource | null
}

export function protectionSources(deps: SourceDependencies): Record<string, ProtectionSource> {
  const sources: Record<string, ProtectionSource> = {
    ...backupSources(deps.run),
    'proxmox-pbs': new ProxmoxSource(deps.run),
    argocd: new ArgoCDSource(deps.run),
    reflector: new ReflectorSource(deps.readReflectorMetadata),
    scrutiny: new ScrutinySource(deps.scrutiny)
  }
  const missing = PROVIDERS.filter((provider) => !Object.hasOwn(sources, provider))
  const extra = Object.keys(sources).filter((provider) => !PROVIDERS.includes(provider))
  if (missing.length > 0 || extra.length > 0) {
    throw new Error(`保护 provider 与实现不一致：缺少 ${missing.join(', ') || '无'}，未登记 ${extra.join(', ') || '无'}`)
  }
  return sources
}
