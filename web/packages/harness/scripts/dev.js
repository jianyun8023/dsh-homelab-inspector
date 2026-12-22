import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { prepareProfile } from './profile.js'
import fs from 'node:fs'
import { parse, stringify } from 'yaml'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
let child
function command(args) {
  return new Promise((resolve, reject) => {
    const proc = spawn('pnpm', args, { cwd: root, stdio: 'inherit' })
    proc.on('error', reject); proc.on('exit', (code) => code === 0 ? resolve() : reject(new Error(`pnpm exited ${code}`)))
  })
}
async function restart() {
  if (child) { child.kill('SIGTERM'); await new Promise((resolve) => child.once('exit', resolve)) }
  await command(['build'])
  const dshHome = process.env.DSH_HOME || path.join(root, '.dsh')
  const patchPath = path.join(dshHome, 'profiles/web/cordis.patch.yml')
  const saved = fs.existsSync(patchPath) ? parse(fs.readFileSync(patchPath, 'utf8')).findLast((row) => row.id === 'homelab-harness' && row.config) : undefined
  // 开发态和分发包都使用刚构建的 resources，保留本地 profile 显式配置。
  const config = saved?.config ?? {}
  // NESTWATCH_DISABLE_SCHEDULER=1 由 collector/config.ts 解析（env 只加严），无需写入配置。
  prepareProfile({
    dshHome,
    packageRoot: root,
    patchSource: fs.readFileSync(path.join(root, 'cordis.dev.yml'), 'utf8') + stringify([{ id: 'homelab-harness', config }])
  })
  const dshArgs = ['pnpm', 'exec', 'dsh', 'web', '--no-open']
  if (process.env.NESTWATCH_WEB_PORT) dshArgs.push('--port', process.env.NESTWATCH_WEB_PORT)
  child = spawn('/bin/sh', ['-c', 'ulimit -n 4096; exec "$@"', 'homelab-dsh', ...dshArgs], { cwd: root, stdio: 'inherit', env: { ...process.env, CHOKIDAR_USEPOLLING: process.env.CHOKIDAR_USEPOLLING || '1', CHOKIDAR_INTERVAL: process.env.CHOKIDAR_INTERVAL || '1000', DSH_HOME: dshHome } })
}
await restart()
child.on('exit', (code, signal) => signal ? process.kill(process.pid, signal) : process.exit(code ?? 1))
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { child?.kill(signal); process.exit(0) })
