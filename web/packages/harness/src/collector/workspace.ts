/**
 * 可写巡检工作区。
 *
 * 插件自带巡检脚本（`check.sh`、`lib/`、`checks/`）与 inventory 模板；引擎启动时把它们
 * 同步到数据目录下的 `workspace/`，使只读根容器与桌面安装都能运行同一套脚本：
 *
 * - 脚本每次启动只从插件包内 `resources/` 覆盖同步，升级即生效；
 * - `workspace/inventory.yaml` 是用户配置，只在缺失时用模板初始化，升级不覆盖；
 * - `checks/<module>/*.conf` 由 inventory 生成，保存配置时原子重写。
 *
 * 可视化配置的读写都限制在 workspace 内，校验失败不落盘并保留 last-known-good。
 */
import fs from 'node:fs'
import path from 'node:path'
import type { EngineSettings } from './contracts.js'
import type { Inventory } from '../types.js'
import { canonicalInventory, loadInventory, parseInventoryText } from './inventory.js'
import { buildPlan, renderTargetsFor, writePlan } from './inventorygen.js'

/** 配置读写错误；`code` 供 Remote 层区分模板缺失与内容无效。 */
export class ConfigError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'ConfigError'
  }
}

/** 启动设置中的 inventoryPath 是模板路径，用户的当前配置始终在 workspaceDir 内。 */
export type WorkspacePaths = Pick<EngineSettings, 'workspaceDir' | 'bundledRoot' | 'inventoryPath'>

export interface ConfigFilePreview {
  path: string
  content: string
}

export interface ConfigApplyResult {
  version: string
  digest: string
  files: ConfigFilePreview[]
}

/** 初始化 workspace：同步脚本、首次写入 inventory 模板、重生成目标清单。 */
export function prepareWorkspace(paths: WorkspacePaths): void {
  fs.mkdirSync(paths.workspaceDir, { recursive: true })
  for (const entry of ['lib', 'checks', 'check.sh']) {
    const source = path.join(paths.bundledRoot, entry)
    // 单模块巡检不要求仓库根的汇总入口。
    if (entry === 'check.sh' && !fs.existsSync(source)) continue
    fs.cpSync(source, path.join(paths.workspaceDir, entry), { recursive: true, force: true })
  }
  const inventoryPath = inventoryFile(paths)
  if (!fs.existsSync(inventoryPath)) {
    const template = defaultInventoryText(paths)
    if (template === null) throw new ConfigError('config_unavailable', `找不到 inventory 模板：${paths.inventoryPath}`)
    fs.writeFileSync(inventoryPath, template, { mode: 0o644 })
  }
  applyInventory(paths)
}

/** 脚本相对自身读取 conf。每次执行只用入队快照渲染目标，保留工作区的手写忽略规则。 */
export async function withRunWorkspace(
  paths: WorkspacePaths,
  inventory: Inventory,
  run: (root: string) => Promise<void>
): Promise<void> {
  const root = fs.mkdtempSync(path.join(paths.workspaceDir, '.run-'))
  try {
    fs.cpSync(path.join(paths.bundledRoot, 'lib'), path.join(root, 'lib'), { recursive: true })
    for (const binding of inventory.checks) {
      const dir = path.join('checks', binding.module)
      const destination = path.join(root, dir)
      fs.mkdirSync(destination, { recursive: true })
      fs.copyFileSync(path.join(paths.bundledRoot, dir, 'check.sh'), path.join(destination, 'check.sh'))
      for (const file of fs.readdirSync(path.join(paths.workspaceDir, dir))) {
        const relative = path.join(dir, file)
        if (file.endsWith('.conf') && relative !== binding.conf) {
          fs.copyFileSync(path.join(paths.workspaceDir, relative), path.join(root, relative))
        }
      }
    }
    for (const [file, content] of renderTargetsFor(inventory, root, canonicalInventory(inventory))) {
      fs.writeFileSync(path.join(root, file), content)
    }
    await run(root)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

/** 当前 workspace 的 inventory 文本。 */
export function readConfigText(paths: WorkspacePaths): string {
  try {
    return fs.readFileSync(inventoryFile(paths), 'utf8')
  } catch (error) {
    throw new ConfigError('config_unavailable', `读取 inventory 失败：${messageOf(error)}`)
  }
}

/** `bundled` 表示仍与模板一致，`user` 表示已被用户修改。 */
export function configSource(paths: WorkspacePaths): 'bundled' | 'user' {
  const template = defaultInventoryText(paths)
  if (template === null) return 'user'
  try {
    return fs.readFileSync(inventoryFile(paths), 'utf8') === template ? 'bundled' : 'user'
  } catch {
    return 'user'
  }
}

/** 校验未落盘的 inventory 文本，并返回将生成的目标清单（不写文件）。 */
export function validateConfigText(
  paths: WorkspacePaths,
  text: string
): { version: string; digest: string; files: ConfigFilePreview[] } {
  const parsed = parseInventoryText(text, paths.workspaceDir)
  const rendered = renderTargetsFor(parsed.inventory, paths.workspaceDir, text)
  return {
    version: parsed.version,
    digest: parsed.digest,
    files: [...rendered].map(([file, content]) => ({ path: file, content }))
  }
}

/**
 * 保存 inventory 文本：先校验，再原子替换，最后重生成 conf。
 * 任一步失败都恢复原文件与 conf，避免半写状态。
 */
export function saveConfigText(paths: WorkspacePaths, text: string): ConfigApplyResult {
  const file = inventoryFile(paths)
  const previous = fs.existsSync(file) ? fs.readFileSync(file) : null
  // 先校验（含 conf 渲染），无效内容不触碰磁盘。
  validateConfigText(paths, text)
  const temp = `${file}.tmp`
  fs.writeFileSync(temp, text, { mode: 0o644 })
  fs.renameSync(temp, file)
  try {
    return applyInventory(paths)
  } catch (error) {
    if (previous === null) fs.rmSync(file, { force: true })
    else fs.writeFileSync(file, previous, { mode: 0o644 })
    try {
      applyInventory(paths)
    } catch {
      // 恢复失败时保留错误；启动时会重新从模板/源加载。
    }
    throw error instanceof ConfigError ? error : new ConfigError('config_invalid', messageOf(error))
  }
}

/** 恢复插件自带的默认 inventory。 */
export function resetConfigText(paths: WorkspacePaths): ConfigApplyResult {
  const template = defaultInventoryText(paths)
  if (template === null) throw new ConfigError('config_unavailable', `找不到 inventory 模板：${paths.inventoryPath}`)
  return saveConfigText(paths, template)
}

/** 默认使用包内 inventory；显式配置的模板只提供数据。 */
export function defaultInventoryText(paths: WorkspacePaths): string | null {
  if (!fs.existsSync(paths.inventoryPath)) return null
  return fs.readFileSync(paths.inventoryPath, 'utf8')
}

function inventoryFile(paths: WorkspacePaths): string {
  return path.join(paths.workspaceDir, 'inventory.yaml')
}

/** 以 workspace 为根重生成 conf 并返回新的版本/摘要。 */
function applyInventory(paths: WorkspacePaths): ConfigApplyResult {
  try {
    const plan = buildPlan(paths.workspaceDir)
    writePlan(paths.workspaceDir, plan)
    const loaded = loadInventory(paths.workspaceDir)
    return {
      version: loaded.version,
      digest: loaded.digest,
      files: plan.files.map((file) => ({ path: file.path, content: file.content }))
    }
  } catch (error) {
    throw error instanceof ConfigError ? error : new ConfigError('config_invalid', messageOf(error))
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
