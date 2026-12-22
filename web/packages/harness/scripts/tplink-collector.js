#!/usr/bin/env node
// tplink-collector.js - TP-Link AP 只读采集 CLI，替代 Go `cmd/tplink-collector`。
//
// 用法:
//   node scripts/tplink-collector.js <管理地址>
//
// 环境变量:
//   NESTWATCH_TPLINK_PASSWORD  管理密码（必填）
//   NESTWATCH_TPLINK_TIMEOUT   单次请求超时秒数（正整数，默认 10）
//
// 输出: KEY=VALUE 行，最后一行是 COLLECT_DONE=1；警告与错误写 stderr。
// 退出码: 0 采集成功; 1 采集失败（认证/请求/解析）; 2 用法或环境错误。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const DEFAULT_TIMEOUT_SECONDS = 10
const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const libPath = path.join(scriptDir, '..', 'lib', 'collector', 'sources', 'tplink.js')

function fail(message) {
  process.stderr.write(`采集失败: ${message}\n`)
  return 2
}

async function main(argv) {
  if (argv.length !== 1) {
    process.stderr.write(`用法: ${process.argv[1]} <管理地址>\n`)
    return 2
  }
  const password = process.env.NESTWATCH_TPLINK_PASSWORD ?? ''
  if (password === '') return fail('缺少 NESTWATCH_TPLINK_PASSWORD')

  let timeoutSeconds = DEFAULT_TIMEOUT_SECONDS
  const rawTimeout = process.env.NESTWATCH_TPLINK_TIMEOUT
  if (rawTimeout !== undefined && rawTimeout !== '') {
    if (!/^[+-]?\d+$/.test(rawTimeout) || Number.parseInt(rawTimeout, 10) < 1) {
      return fail('NESTWATCH_TPLINK_TIMEOUT 必须是正整数')
    }
    timeoutSeconds = Number.parseInt(rawTimeout, 10)
  }

  if (!fs.existsSync(libPath)) {
    process.stderr.write(`采集失败: 缺少构建产物 ${libPath}（先运行 mise run build）\n`)
    return 2
  }
  const { TplinkClient } = await import(pathToFileURL(libPath).href)
  const client = new TplinkClient({
    password,
    timeoutMs: timeoutSeconds * 1000,
    onWarning: (message) => process.stderr.write(`警告: ${message}\n`)
  })
  try {
    const output = await client.collect(argv[0])
    process.stdout.write(output)
    return 0
  } catch (error) {
    process.stderr.write(`采集失败: ${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
}

process.exitCode = await main(process.argv.slice(2))
