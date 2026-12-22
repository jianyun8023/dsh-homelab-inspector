import { spawn } from 'node:child_process'
import { networkInterfaces } from 'node:os'
import { prepareProfile } from './profile.js'
import { renderProductionProfile } from './production-profile.js'
import fs from 'node:fs'
import path from 'node:path'

const packageRoot = path.resolve(import.meta.dirname, '..')
const dshHome = process.env.DSH_HOME || '/data'

prepareProfile({
  dshHome,
  packageRoot,
  patchSource: renderProductionProfile(
    fs.readFileSync(path.join(packageRoot, 'cordis.prod.yml'), 'utf8'),
    process.env.NESTWATCH_TRUSTED_HOSTS
  )
})

const dshBin = path.join(packageRoot, 'node_modules/@deepseek-ai/dsh/lib/bin.js')

// dsh 拒绝通配地址，容器内必须绑定一个具体网卡地址；优先取第一个非回环 IPv4。
function bindAddress() {
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) return entry.address
    }
  }
  return '127.0.0.1'
}

const host = process.env.NESTWATCH_BIND_ADDRESS?.trim() || bindAddress()
const child = spawn(process.execPath, ['--expose-internals', dshBin, 'web', '--no-open', '--host', host], { stdio: 'inherit', env: { ...process.env, DSH_HOME: dshHome } })
child.on('exit', (code, signal) => signal ? process.kill(process.pid, signal) : process.exit(code ?? 1))
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal))
