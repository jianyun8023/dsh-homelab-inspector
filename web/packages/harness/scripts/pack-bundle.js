// 生成可分发的 @homelab/harness dsh bundle（tgz）。
// 复制构建产物与 cordis.bundle.yml，生成把宿主 dsh 包装成 peerDependencies 的
// package.json，避免安装到目标 profile 时重复拉取整套 dsh 运行时。
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { runtimeDependencies } from './bundle-deps.js'

const packageRoot = path.resolve(import.meta.dirname, '..')
const outDir = process.argv[2] ? path.resolve(process.argv[2]) : path.resolve(packageRoot, '../../dist')

const source = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8'))
const dshVersion = source.dependencies['@deepseek-ai/dsh']
if (!dshVersion) throw new Error('package.json 缺少 @deepseek-ai/dsh 依赖')

fs.mkdirSync(outDir, { recursive: true })
const staging = fs.mkdtempSync(path.join(outDir, '.bundle-'))
try {
  fs.cpSync(path.join(packageRoot, 'lib'), path.join(staging, 'lib'), { recursive: true })
  const resources = path.join(packageRoot, 'resources')
  if (!fs.existsSync(resources)) throw new Error('缺少 resources/：先运行 node scripts/sync-resources.js')
  fs.cpSync(resources, path.join(staging, 'resources'), { recursive: true })
  fs.mkdirSync(path.join(staging, 'scripts'))
  fs.copyFileSync(path.join(packageRoot, 'scripts/tplink-collector.js'), path.join(staging, 'scripts/tplink-collector.js'))
  fs.copyFileSync(path.join(packageRoot, 'cordis.bundle.yml'), path.join(staging, 'cordis.bundle.yml'))

  const bundle = {
    name: source.name,
    version: source.version,
    description: 'NestWatch Homelab 只读插件：原生主区工作台、工具卡片与 homelab-readonly preset',
    type: 'module',
    exports: source.exports,
    files: ['lib/', 'resources/', 'scripts/tplink-collector.js', 'cordis.bundle.yml'],
    dsh: source.dsh,
    engines: source.engines,
    // 宿主提供的运行时：目标 dsh 安装已带同版本包，不再随插件重复安装。
    peerDependencies: {
      '@deepseek-ai/dsh': dshVersion,
      '@deepseek-ai/dsh-credentials': dshVersion,
      '@deepseek-ai/dsh-api-remotes': dshVersion,
      '@deepseek-ai/dsh-home-paths': dshVersion,
      '@deepseek-ai/dsh-launch-environment': dshVersion,
      '@deepseek-ai/dsh-settings': dshVersion,
      '@deepseek-ai/dsh-subprocess': dshVersion,
      '@deepseek-ai/dsh-tools': dshVersion,
      '@deepseek-ai/dsh-typert-protocol': dshVersion,
      '@deepseek-ai/dsh-web': dshVersion
    },
    // 宿主包走 peerDependencies；其余运行时依赖（yaml、schemastery）随 tarball 安装。
    dependencies: runtimeDependencies(source)
  }
  fs.writeFileSync(path.join(staging, 'package.json'), `${JSON.stringify(bundle, null, 2)}\n`)

  const [info] = JSON.parse(execFileSync('npm', ['pack', '--pack-destination', outDir, '--json'], { cwd: staging, encoding: 'utf8' }))
  const tarball = path.join(outDir, info.filename)
  console.log(JSON.stringify({ tarball, size: info.size, files: info.files.length }, null, 2))
} finally {
  fs.rmSync(staging, { recursive: true, force: true })
}
