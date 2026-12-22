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
    if (outcome.exitCode !== 0) throw new Error(`${name} 退出：${outcome.signal ?? outcome.exitCode}`)
    const output = child.collected.stdout!.readFrom(0)
    if (output.lossy) throw new Error(`${name} 输出超过 16 MiB`)
    return output.text
  }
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
