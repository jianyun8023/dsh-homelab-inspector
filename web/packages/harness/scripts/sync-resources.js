/**
 * 把仓库根目录的巡检资源复制到插件包内 `resources/`，供 tarball 分发与桌面安装使用。
 *
 * 资源包括：`inventory.example.yaml`（作为默认模板 `inventory.yaml`）、`check.sh`、`lib/`、
 * `checks/`（模块脚本与说明）。站点配置不进入插件包：仓库根的 `inventory.yaml` 和
 * `checks/` 下的 `.conf`（生成的目标清单、手写忽略规则）一律跳过，运行时由 workspace 提供。
 * 构建阶段必须提供完整资源，桌面和容器运行时只使用构建出的插件包。
 */
import fs from 'node:fs'
import path from 'node:path'

const packageRoot = path.resolve(import.meta.dirname, '..')
const repoRoot = path.resolve(packageRoot, '../../..')
const resources = path.join(packageRoot, 'resources')
const entries = [['inventory.example.yaml', 'inventory.yaml'], ['check.sh'], ['lib'], ['checks']]

for (const [entry] of entries) {
  if (!fs.existsSync(path.join(repoRoot, entry))) throw new Error(`[sync-resources] 缺少巡检资源：${entry}`)
}

const isSiteConfig = (source) => path.extname(source) === '.conf'

fs.rmSync(resources, { recursive: true, force: true })
fs.mkdirSync(resources, { recursive: true })
for (const [entry, target = entry] of entries) {
  fs.cpSync(path.join(repoRoot, entry), path.join(resources, target), {
    recursive: true,
    filter: (source) => !isSiteConfig(source)
  })
}
console.log(`[sync-resources] 已复制 ${entries.map(([entry]) => entry).join(', ')} -> ${path.relative(process.cwd(), resources)}（跳过 *.conf）`)
