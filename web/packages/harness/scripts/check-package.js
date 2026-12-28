// 检查 pack-bundle.js 生成的 tgz：DSH 安装的就是这个包，npm 与 GitHub Release
// 发布的也是同一个文件。文件缺失、站点配置混入或 manifest 不满足 npm/DSH 要求时，
// 测试照样通过，安装或发布却会失败，所以发布前单独检查打包结果。
//
// 用法：node scripts/check-package.js [tgz]
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

function walk(directory, root = directory) {
  const files = []
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) files.push(...walk(full, root))
    else files.push(path.relative(root, full).split(path.sep).join('/'))
  }
  return files
}

function isHostPackage(name) {
  return name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-')
}

/** 返回打包目录（tgz 解开后的 `package/`）中的问题列表；空数组表示可以发布。 */
export function checkPackage(root) {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  const packed = new Set(walk(root))
  const problems = []
  const need = (file, why) => {
    const normalized = path.posix.normalize(file.replace(/^\.\//, ''))
    if (!packed.has(normalized)) problems.push(`${normalized}（${why}）不在包内`)
  }

  for (const [key, target] of Object.entries(pkg.exports ?? {})) {
    const targets = typeof target === 'string' ? [target] : Object.values(target ?? {})
    for (const file of targets) need(file, `exports["${key}"]`)
  }
  if (pkg.dsh?.bundle?.patch) need(pkg.dsh.bundle.patch, 'dsh.bundle.patch')
  else problems.push('缺少 dsh.bundle.patch')
  for (const file of ['resources/inventory.yaml', 'resources/check.sh', 'scripts/tplink-collector.js']) need(file, '运行时资源')

  // 打包的 Node 模块里，相对导入必须随包，裸导入必须在 dependencies/peerDependencies 中声明。
  // 浏览器 bundle（lib/client*.js）由 DSH 客户端加载器解析，不参与。
  const declared = new Set([...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.peerDependencies ?? {})])
  // tsc 输出的静态导入/导出各占一行；只匹配语句和字面量动态导入，避免误认字符串里的 from。
  const IMPORTS = [
    /^\s*(?:import|export)\s[^'"\n]*?\bfrom\s*['"]([^'"\n]+)['"]/gm,
    /^\s*import\s*['"]([^'"\n]+)['"]/gm,
    /\bimport\(\s*['"]([^'"\n]+)['"]\s*\)/g
  ]
  for (const file of packed) {
    if (!file.endsWith('.js') || path.posix.basename(file).startsWith('client')) continue
    const source = fs.readFileSync(path.join(root, file), 'utf8')
    for (const [, specifier] of IMPORTS.flatMap((pattern) => [...source.matchAll(pattern)])) {
      if (specifier.startsWith('node:') || specifier.includes('${')) continue
      if (specifier.startsWith('.')) {
        need(path.posix.join(path.posix.dirname(file), specifier), `${file} 导入`)
        continue
      }
      const name = specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0]
      if (!declared.has(name)) problems.push(`${file} 导入 ${name}，但包未声明该依赖`)
    }
  }

  // 站点配置只在用户 workspace 里生成或手写，不随包分发。
  for (const file of packed) {
    if (file.endsWith('.conf')) problems.push(`${file} 是站点配置，不能随包分发`)
  }

  // npm 发布与 DSH 安装/更新的要求。
  if (pkg.private === true) problems.push('package.json 含 "private": true，npm 不会发布')
  if (!SEMVER.test(pkg.version ?? '')) problems.push(`version ${pkg.version} 不是 semver`)
  const range = pkg.engines?.dsh
  if (typeof range !== 'string' || range.trim() === '') problems.push('缺少 engines.dsh，DSH 安装和更新前按它检查兼容')
  else if (SEMVER.test(range.trim())) problems.push(`engines.dsh ${range} 只接受这一个 DSH 版本，改用 >=${range.trim()} 这样的范围`)
  for (const name of Object.keys(pkg.dependencies ?? {})) {
    if (isHostPackage(name)) problems.push(`${name} 由 DSH 提供，应声明为 peerDependency`)
  }
  for (const [name, spec] of Object.entries(pkg.dependencies ?? {})) {
    if (/^(?:file:|link:|workspace:|\.|\/)/.test(spec)) problems.push(`依赖 ${name} 使用本地路径（${spec}）`)
  }
  if (!/^git\+https:\/\/github\.com\/[^/]+\/[^/]+\.git$/.test(pkg.repository?.url ?? '')) {
    problems.push('repository.url 必须指向 GitHub 仓库（npm provenance 会核对）')
  }
  return problems
}

if (import.meta.url === `file://${process.argv[1]}`) {
  // 默认检查 pack-bundle.js 的默认产物 web/dist/<name>-<version>.tgz。
  const packageRoot = path.resolve(import.meta.dirname, '..')
  const source = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8'))
  const tarball = process.argv[2] ?? path.resolve(packageRoot, '../../dist', `${source.name}-${source.version}.tgz`)
  if (!fs.existsSync(tarball)) {
    console.error(`${tarball} 不存在：先运行 node scripts/pack-bundle.js`)
    process.exit(2)
  }
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'nestwatch-package-'))
  try {
    execFileSync('tar', ['-xzf', path.resolve(tarball), '-C', temp])
    const root = path.join(temp, 'package')
    const problems = checkPackage(root)
    if (problems.length) {
      console.error(problems.join('\n'))
      process.exit(1)
    }
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
    console.log(`${pkg.name}@${pkg.version}: ${walk(root).length} 个文件；入口、bundle patch、运行时资源与导入均已打包，无站点配置。`)
  } finally {
    fs.rmSync(temp, { recursive: true, force: true })
  }
}
