import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { EngineConfigInput, EngineSettings } from './contracts.js'

const DEFAULT_CHECK_TIMEOUT_SECONDS = 180

/** 插件包内 `resources/` 目录（构建时由 `scripts/sync-resources.js` 生成）。 */
export function bundledResourcesRoot(metaUrl: string = import.meta.url): string {
  return path.resolve(path.dirname(fileURLToPath(metaUrl)), '..', '..', 'resources')
}

/**
 * 把插件配置解析成引擎设置。优先级：显式配置 → 部署环境变量 → 默认值。
 *
 * - `repoRoot`：inventory 模板的基准目录。巡检脚本固定来自插件自带 `resources/`。
 * - `dataDir`：SQLite 数据目录，默认 `DSH_HOME/nestwatch`（桌面与容器都落在持久卷里）。
 * - `inventoryPath`：inventory 文件，默认 `<repoRoot>/inventory.yaml`。
 */
export function resolveEngineSettings(
  input: EngineConfigInput = {},
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd()
): EngineSettings {
  const bundledRoot = bundledResourcesRoot()
  const rawRepoRoot = input.repoRoot?.trim() || env.NESTWATCH_REPO_ROOT?.trim()
  const repoRoot = path.resolve(cwd, rawRepoRoot || bundledRoot)
  const rawDataDir = input.dataDir?.trim() || env.NESTWATCH_DATA_DIR?.trim()
  const dataDir = rawDataDir
    ? path.resolve(cwd, rawDataDir)
    : path.join(resolveDshHome(undefined, env), 'nestwatch')
  const inventoryPath = input.inventoryPath?.trim()
    ? path.resolve(repoRoot, input.inventoryPath.trim())
    : path.join(repoRoot, 'inventory.yaml')
  const seconds = input.checkTimeoutSeconds ?? DEFAULT_CHECK_TIMEOUT_SECONDS
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new Error(`checkTimeoutSeconds 必须是正数：${seconds}`)
  }
  return {
    repoRoot,
    workspaceDir: path.join(dataDir, 'workspace'),
    bundledRoot,
    dataDir,
    databasePath: path.join(dataDir, 'collector.db'),
    inventoryPath,
    checkTimeoutMs: Math.round(seconds * 1000),
    // 环境变量只能加严调度开关：插件 Config 总会把布尔字段填成 false，
    // 若用 `??` 会让 NESTWATCH_DISABLE_SCHEDULER=1 静默失效。
    disableScheduler: input.disableScheduler === true || env.NESTWATCH_DISABLE_SCHEDULER === '1',
    // 后台保护来源刷新会真实访问 SSH/kubectl/PBS；UI 验收与离线环境可显式关闭。
    disableProtectionRefresh: input.disableProtectionRefresh === true || env.NESTWATCH_DISABLE_PROTECTION_REFRESH === '1'
  }
}
