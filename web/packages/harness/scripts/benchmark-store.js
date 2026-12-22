#!/usr/bin/env node
// benchmark-store.js - 在真实 collector.db 副本上测量引擎启动与投影延迟。
//
// 用法:
//   node scripts/benchmark-store.js --db /path/collector.db [--repo <repoRoot>] [--iterations 10]
//
// 只读验证：先把 DB（含 -wal/-shm）复制到临时 dataDir，再启动 CollectorEngine，
// 不会修改源数据库。输出 JSON Lines，便于归档。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { CollectorEngine } from '../lib/collector/engine.js'
import { resolveEngineSettings } from '../lib/collector/config.js'
import { createCollectorHost } from './fixtures/collector-host.js'

const args = process.argv.slice(2)
const option = (name, fallback) => {
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : fallback
}
const dbPath = option('--db')
const repoRoot = option('--repo', path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..'))
const iterations = Number(option('--iterations', '10'))
if (!dbPath) {
  console.error('用法: node scripts/benchmark-store.js --db <collector.db> [--repo <repoRoot>] [--iterations 10]')
  process.exit(2)
}
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nestwatch-benchmark-'))
for (const suffix of ['', '-wal', '-shm']) {
  if (fs.existsSync(`${dbPath}${suffix}`)) fs.copyFileSync(`${dbPath}${suffix}`, path.join(dataDir, `collector.db${suffix}`))
}
const ctx = await createCollectorHost()
const started = performance.now()
await ctx.plugin(CollectorEngine, resolveEngineSettings({
  repoRoot, dataDir, disableScheduler: true, disableProtectionRefresh: true
}))
const engine = ctx.get('nestwatchCollector')
const status = await engine.engineStatus()
console.log(JSON.stringify({ phase: 'start', ms: Math.round(performance.now() - started), state: status.state, schema: status.schemaVersion, nodes: status.inventory.nodes }))
const timed = async (label, fn) => {
  const samples = []
  for (let index = 0; index < iterations; index++) {
    const start = performance.now()
    await fn()
    samples.push(performance.now() - start)
  }
  samples.sort((a, b) => a - b)
  const pick = (q) => Math.round(samples[Math.min(samples.length - 1, Math.floor(samples.length * q))] * 10) / 10
  console.log(JSON.stringify({ phase: label, p50: pick(0.5), p95: pick(0.95) }))
}
await timed('overview', () => engine.overview())
await timed('graph', () => engine.graph())
await timed('history', () => engine.history({}))
await timed('protection', () => engine.protection({}))
const concurrent = await Promise.all(Array.from({ length: 20 }, () => engine.overview()))
console.log(JSON.stringify({ phase: 'concurrent20-overview', ok: concurrent.length }))
const memory = process.memoryUsage()
console.log(JSON.stringify({ phase: 'memory', rssMB: Math.round(memory.rss / 1048576) }))
await ctx.fiber.dispose()
fs.rmSync(dataDir, { recursive: true, force: true })
