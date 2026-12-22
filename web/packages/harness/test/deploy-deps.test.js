import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8'))
const runtime = new Set([
  ...Object.keys(manifest.dependencies ?? {}),
  ...Object.keys(manifest.peerDependencies ?? {})
])

// 收集 lib 下所有 js 的裸模块导入（跳过相对路径与 node: 内置模块）。
function bareImports(file) {
  const source = fs.readFileSync(file, 'utf8')
  const names = new Set()
  const pattern = /(?:from\s+|import\s*\(\s*|import\s+)['"]([^'"]+)['"]/g
  for (const match of source.matchAll(pattern)) {
    const specifier = match[1]
    if (specifier.startsWith('.') || specifier.startsWith('node:') || specifier.startsWith('/')) continue
    // 浏览器 bundle 由 dsh 客户端加载器在浏览器里解析，且经过压缩会出现模板字符串，不参与 Node 部署依赖检查。
    if (specifier.includes('${')) continue
    const name = specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0]
    names.add(name)
  }
  return names
}

function walk(directory) {
  const files = []
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) files.push(...walk(full))
    else if (entry.name.endsWith('.js')) files.push(full)
  }
  return files
}

test('构建产物里的裸模块导入都在 dependencies/peerDependencies 中声明', () => {
  const libDir = path.join(packageRoot, 'lib')
  assert.ok(fs.existsSync(libDir), '先运行 build 生成 lib/')
  const missing = []
  const nodeEntries = walk(libDir).filter((file) => !path.basename(file).startsWith('client'))
  for (const file of nodeEntries) {
    for (const name of bareImports(file)) {
      if (!runtime.has(name)) missing.push(`${path.relative(packageRoot, file)} -> ${name}`)
    }
  }
  assert.deepEqual(missing, [], `部署产物会缺少运行时依赖：\n${missing.join('\n')}`)
})
