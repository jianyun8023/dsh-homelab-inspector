import type { Context } from '@deepseek-ai/cordis'
import { MAX_CAPTURED_OUTPUT, scriptEnv } from '../executor.js'

/** 只读命令执行器；参数顺序对应 Go `CommandRunner(ctx, name, args...)`。 */
export type CommandRunner = (name: 'ssh' | 'kubectl', args: string[], signal?: AbortSignal) => Promise<string>

/** 固定的保护来源命令由宿主托管。截断的 JSON 不能作为完整证据，stderr 不进入存储。 */
export function createCommandRunner(ctx: Context): CommandRunner {
  return async (name, args, signal) => {
    const child = ctx.subprocess.spawn({
      argv: [name, ...args],
      cwd: process.cwd(),
      env: scriptEnv(name),
      stdio: { stdin: 'ignore', stdout: { maxBytes: MAX_CAPTURED_OUTPUT }, stderr: { maxBytes: 4096 } },
      graceMs: 2000,
      signal
    })
    const outcome = await child.done
    signal?.throwIfAborted()
    if (outcome.exitCode !== 0) throw new Error(exitMessage(name, outcome.exitCode, outcome.signal))
    const output = child.collected.stdout!.readFrom(0)
    if (output.lossy) throw new Error(`${name} 输出超过 16 MiB`)
    return output.text
  }
}

/**
 * ssh 自身的连接、认证或主机密钥失败统一以 255 退出；其它非零码来自远端脚本。
 * stderr 可能含设备信息，不进入消息。
 */
function exitMessage(name: 'ssh' | 'kubectl', code: number | null, signal: string | null | undefined): string {
  if (code === null || signal) return `${name} 被终止：${signal ?? '未知信号'}`
  if (name === 'kubectl') return `kubectl 退出：${code}`
  return code === 255 ? 'SSH 无法连接或认证失败（退出码 255）' : `远端命令退出：${code}`
}

/** 与 Go `sshArgs` 一致：只读、非交互、强制主机密钥校验、禁用连接复用。 */
export function sshArgs(source: string, remote: string[]): string[] {
  return [
    '-o',
    'ConnectTimeout=8',
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=yes',
    '-o',
    'ControlPath=none',
    source,
    ...remote
  ]
}
