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
  text: string,
  parsed = parseInventoryText(text, paths.workspaceDir)
): { version: string; digest: string; files: ConfigFilePreview[] } {
  const rendered = renderTargetsFor(parsed.inventory, paths.workspaceDir, text)
  return {
    version: parsed.version,
    digest: parsed.digest,
    files: [...rendered].map(([file, content]) => ({ path: file, content }))
  }
}

/**
 * 只有发布成功后，才可丢弃原始字节。保存前工作区可能处于降级状态，
 * 不能假设旧 YAML 还可用于重新生成原 conf，也不能把手写规则列入替换范围。
 */
export function saveConfigText(
  paths: WorkspacePaths,
  text: string,
  publish?: () => void,
  preview: Pick<ConfigApplyResult, 'files' | 'digest'> = validateConfigText(paths, text)
): ConfigApplyResult {
  const file = inventoryFile(paths)
  const files = [file, ...preview.files.map(item => path.join(paths.workspaceDir, item.path))]
  const previous = files.map(filename => fs.existsSync(filename) ? fs.readFileSync(filename) : null)
  try {
    replaceFile(file, text)
    const applied = applyInventory(paths)
    if (applied.digest !== preview.digest || readConfigText(paths) !== text) {
      throw new ConfigError('config_invalid', '落盘结果与待应用配置不一致')
    }
    publish?.()
    return applied
  } catch (error) {
    const failures: string[] = []
    for (const [index, filename] of files.entries()) {
      const old = previous[index]
      try {
        if (old === null) {
          fs.rmSync(filename, { force: true })
          if (fs.existsSync(filename)) throw new Error('新增文件仍然存在')
        } else if (!fs.existsSync(filename) || !fs.readFileSync(filename).equals(old)) {
          replaceFile(filename, old)
          if (!fs.readFileSync(filename).equals(old)) throw new Error('恢复后内容不一致')
        }
      } catch (recoveryError) {
        failures.push(`${path.relative(paths.workspaceDir, filename)}: ${messageOf(recoveryError)}`)
      }
    }
    if (failures.length > 0) {
      throw new ConfigError('recovery_required', `保存失败：${messageOf(error)}。请人工恢复：${failures.join('、')}`)
    }
    throw error instanceof ConfigError ? error : new ConfigError('config_invalid', messageOf(error))
  }
}

function replaceFile(filename: string, content: string | Buffer): void {
  const temp = `${filename}.tmp`
  try {
    fs.writeFileSync(temp, content, { mode: 0o644 })
    fs.renameSync(temp, filename)
  } finally {
    fs.rmSync(temp, { force: true })
  }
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
