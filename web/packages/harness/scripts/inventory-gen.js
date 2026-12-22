#!/usr/bin/env node
// inventory-gen.js - 从 inventory.yaml 生成或校验模块目标清单，替代 Go `cmd/inventory-gen`。
//
// 用法:
//   node scripts/inventory-gen.js [--repo-root <dir>] [--dry-run | --check | --write]
//
// 模式:
//   默认/--dry-run  只打印生成摘要，不写文件
//   --check         只比较现有 conf 与 inventory 的语义一致性
//   --write         原子替换生成的 conf
//   --modules       按执行顺序输出 inventory 推导出的巡检组件（供根入口 check.sh 使用）
//
// 退出码与 Go 版本一致: 0 成功或一致; 2 参数错误、inventory 无效或漂移。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const EXIT_OK = 0
const EXIT_FAILURE = 2
const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const libPath = path.join(scriptDir, '..', 'lib', 'collector', 'inventorygen.js')
const inventoryLibPath = path.join(scriptDir, '..', 'lib', 'collector', 'inventory.js')

const USAGE = `用法：node scripts/inventory-gen.js [选项]

  --repo-root <dir>  仓库根目录（默认当前目录）
  --dry-run          只预览生成摘要，不写入（默认行为）
  --check            只检查现有 conf 的语义一致性，不写入
  --write            写入生成的 conf（默认仅 dry-run）
  --modules          按执行顺序输出推导出的巡检组件，每行一个
`

function fail(message) {
  process.stderr.write(`inventory-gen: ${message}\n`)
  return EXIT_FAILURE
}

function parseArgs(argv) {
  const options = { repoRoot: '.', dryRun: false, check: false, write: false, modules: false }
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index] ?? ''
    const separator = argument.indexOf('=')
    const flag = separator === -1 ? argument : argument.slice(0, separator)
    const inlineValue = separator === -1 ? undefined : argument.slice(separator + 1)
    // Go flag 同时接受 -flag 与 --flag。
    const key = `--${flag.replace(/^--?/, '')}`
    switch (key) {
      case '--repo-root':
        if (inlineValue !== undefined) {
          options.repoRoot = inlineValue
          break
        }
        index += 1
        if (argv[index] === undefined) throw new Error('--repo-root 缺少参数值')
        options.repoRoot = argv[index]
        break
      case '--dry-run':
        options.dryRun = true
        break
      case '--check':
        options.check = true
        break
      case '--write':
        options.write = true
        break
      case '--modules':
        options.modules = true
        break
      case '--h':
      case '--help':
        options.help = true
        break
      default:
        throw new Error(`未知参数 ${argument}`)
    }
  }
  return options
}

async function main(argv) {
  let options
  try {
    options = parseArgs(argv)
  } catch (error) {
    process.stderr.write(USAGE)
    return fail(error instanceof Error ? error.message : String(error))
  }
  if (options.help) {
    process.stdout.write(USAGE)
    return EXIT_OK
  }
  if (options.check && options.write) return fail('--check 与 --write 不能同时使用')
  if (options.dryRun && (options.check || options.write)) return fail('--dry-run 不能与 --check 或 --write 同时使用')
  if (options.modules && (options.dryRun || options.check || options.write)) return fail('--modules 不能与其它模式同时使用')

  if (!fs.existsSync(libPath)) {
    return fail(`缺少构建产物 ${libPath}（先运行 mise run build）`)
  }
  const repoRoot = path.resolve(process.cwd(), options.repoRoot)
  if (options.modules) {
    // 与引擎使用同一套解析、校验与推导；校验失败直接报错，不输出部分结果。
    const { parseInventoryText } = await import(pathToFileURL(inventoryLibPath).href)
    try {
      const text = fs.readFileSync(path.join(repoRoot, 'inventory.yaml'), 'utf8')
      const { inventory } = parseInventoryText(text, repoRoot)
      process.stdout.write(inventory.checks.map((binding) => `${binding.module}\n`).join(''))
      return EXIT_OK
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error))
    }
  }
  const generator = await import(pathToFileURL(libPath).href)
  const exitCode = options.check
    ? await generator.check(repoRoot)
    : options.write
      ? await generator.write(repoRoot)
      : await generator.dryRun(repoRoot)
  return exitCode === 0 ? EXIT_OK : EXIT_FAILURE
}

process.exitCode = await main(process.argv.slice(2))
