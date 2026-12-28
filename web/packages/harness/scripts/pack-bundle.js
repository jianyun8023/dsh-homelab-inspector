// 生成可分发的 dsh-homelab-inspector dsh bundle（tgz）。
// 复制构建产物与 cordis.bundle.yml，生成把宿主 dsh 包装成 peerDependencies 的
// package.json，避免安装到目标 profile 时重复拉取整套 dsh 运行时。
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { hostPeerDependencies, repositoryMetadata, runtimeDependencies } from './bundle-deps.js'

const packageRoot = path.resolve(import.meta.dirname, '..')
const outDir = process.argv[2] ? path.resolve(process.argv[2]) : path.resolve(packageRoot, '../../dist')
const repoRoot = path.resolve(packageRoot, '../../..')

const source = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8'))
// CI 里用 GITHUB_REPOSITORY（发布所在仓库，与 provenance 一致），本机用 origin 远端。
const remote = process.env.GITHUB_REPOSITORY
  || execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: repoRoot, encoding: 'utf8' })
const repository = repositoryMetadata(remote, path.relative(repoRoot, packageRoot).split(path.sep).join('/'))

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
  // npm 包页展示 README，Apache-2.0 要求随分发附带许可证。
  fs.copyFileSync(path.join(repoRoot, 'README.md'), path.join(staging, 'README.md'))
  fs.copyFileSync(path.join(repoRoot, 'LICENSE'), path.join(staging, 'LICENSE'))

  // 源码 package.json 保持 private，防止误发布工作区清单；npm 发布的是这里生成的清单。
  const bundle = {
    name: source.name,
    version: source.version,
    description: source.description,
    keywords: source.keywords,
    license: source.license,
    ...repository,
    type: 'module',
    exports: source.exports,
    files: ['lib/', 'resources/', 'scripts/tplink-collector.js', 'cordis.bundle.yml'],
    dsh: source.dsh,
    engines: source.engines,
    // 宿主提供的运行时：运行中的 DSH 自带这些包，不随插件重复安装。
    ...hostPeerDependencies(source),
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
