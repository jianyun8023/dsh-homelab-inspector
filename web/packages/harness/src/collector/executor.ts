/**
 * 通过 DSH 的 subprocess 服务执行固定巡检脚本。宿主接管进程组和终止升级，
 * 插件负责模块环境白名单、超时分类，并保留每条流的前 16 MiB 作为证据。
 */
import type { Context } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { inspectionRuntime, type InspectionRuntime } from '../registry/runtime.js'

/** 单个输出流最多保留的字节数（与 Go `maxCapturedOutput` 一致）。 */
export const MAX_CAPTURED_OUTPUT = 16 * 1024 * 1024

/**
 * 巡检脚本必须以默认的 SIGPIPE/SIGXFSZ 处置启动，`cmd | head` 这类管道才会正常终止上游。
 * Node 启动时忽略这两个信号；DSH subprocess-local 在 Linux 原生托管路径直接 execve，
 * 被忽略的处置会遗传给脚本（deepseek-harness#16300）。执行器无法得知 DSH 选的路径，
 * 因此在 Linux 上一律经 GNU env 恢复默认处置后再执行脚本。
 */
export function launchArgv(file: string, args: string[], platform: NodeJS.Platform = process.platform): string[] {
  return platform === 'linux' ? ['/usr/bin/env', '--default-signal=PIPE,XFSZ', file, ...args] : [file, ...args]
}
/** SIGTERM 之后等待退出的宽限时间（与 Go 的 2 秒一致）。 */
const KILL_GRACE_MS = 2000

export interface Execution {
  stdout: string
  stderr: string
  exitCode: number
  timedOut: boolean
  canceled: boolean
  startError: Error | null
}

/**
 * 始终转发给巡检脚本的环境变量前缀，含各组件共用的阈值覆盖项。
 * 组件专属设置、凭据与辅助程序由注册表的巡检设置声明，按脚本所在的组件目录限定。
 */
const allowedEnvPrefixes = [
  'PATH=',
  'HOME=',
  'USER=',
  'LOGNAME=',
  'SHELL=',
  'LANG=',
  'LC_',
  'TERM=',
  'TMPDIR=',
  'TMP=',
  'TEMP=',
  'SSH_AUTH_SOCK=',
  'KUBECONFIG=',
  'NESTWATCH_REPO_ROOT=',
  'NESTWATCH_DATA_DIR=',
  'SSH_OPTS=',
  'MEM_WARN_PCT=',
  'DISK_WARN_PCT=',
  'DISK_FAIL_PCT=',
  'LOAD_WARN_FACTOR=',
  'TEMP_WARN_C=',
  'TEMP_FAIL_C='
]

/**
 * DSH 会合并宿主环境。用显式 undefined 删除未授权项，再按模块恢复允许的值。
 */
export function scriptEnv(file: string, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const allowed = [...allowedEnvPrefixes, ...(inspectionOf(file)?.env ?? [])]
  const result: NodeJS.ProcessEnv = {}
  for (const key of Object.keys(scrubbedParentEnv())) result[key] = undefined
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue
    if (allowed.some((prefix) => `${key}=`.startsWith(prefix))) result[key] = value
  }
  return result
}

/** 脚本所在目录即组件 id（`checks/<component>/check.sh`）。 */
function inspectionOf(file: string): InspectionRuntime | null {
  return inspectionRuntime(path.basename(path.dirname(file)))
}

/** 包内辅助程序相对插件包根目录；编译产物位于 `lib/collector/`。 */
function helperPath(relative: string): string {
  return fileURLToPath(new URL(`../../${relative}`, import.meta.url))
}

/** 只保留前 `limit` 个字节的输出缓冲；超出部分丢弃但调用方继续读管道。 */
class LimitedBuffer {
  private readonly chunks: Buffer[] = []
  private captured = 0

  constructor(private readonly limit: number) {}

  write(chunk: Buffer): void {
    if (this.captured >= this.limit) return
    const remaining = this.limit - this.captured
    const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk
    this.chunks.push(slice)
    this.captured += slice.length
  }

  toString(): string {
    return Buffer.concat(this.chunks, this.captured).toString('utf8')
  }
}

/** 取消与超时都交给 DSH 终止整个进程组，分别记录停机和超时原因。 */
export async function executeScript(
  ctx: Context,
  file: string,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal
): Promise<Execution> {
  const stdout = new LimitedBuffer(MAX_CAPTURED_OUTPUT)
  const stderr = new LimitedBuffer(MAX_CAPTURED_OUTPUT)
  const deadline = new AbortController()
  const cancel = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal
  let exitCode = -1
  let startError: Error | null = null
  const stopTimer = ctx.timeout(() => deadline.abort(), timeoutMs)
  try {
    const env = scriptEnv(file)
    const inspection = inspectionOf(file)
    for (const name of inspection?.credentials ?? []) {
      // 每次执行时解析，轮换立即生效。缺失时由脚本按目标输出原有的缺凭据错误。
      const ref = credentialRef(name)
      try {
        env[ref] = (await ctx.credentials.resolve(ref))?.value
      } catch {
        // runner 会保存 startError.message，不能把凭据提供方的异常原文写入历史。
        throw new Error(`无法读取 DSH 凭据 ${name}`)
      }
    }
    for (const [name, relative] of Object.entries(inspection?.helpers ?? {})) env[name] = helperPath(relative)
    // 经 env 启动时缺失脚本会变成退出码 127；先检查，保持显式的启动错误。
    fs.accessSync(file, fs.constants.X_OK)
    const child = ctx.subprocess.spawn({
      argv: launchArgv(file, args),
      cwd: path.dirname(file),
      env,
      stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
      graceMs: KILL_GRACE_MS,
      signal: cancel
    })
    child.stdout?.on('data', (chunk: Buffer) => stdout.write(chunk))
    child.stderr?.on('data', (chunk: Buffer) => stderr.write(chunk))
    const outcome = await child.done
    exitCode = outcome.exitCode ?? -1
    if (cancel.aborted) await child.waitForExit()
  } catch (error) {
    if (!cancel.aborted) {
      startError = error instanceof Error ? error : new Error(String(error))
      exitCode = 2
    }
  } finally {
    stopTimer()
  }
  const timedOut = deadline.signal.aborted && cancel.reason === deadline.signal.reason
  return {
    stdout: stdout.toString(),
    stderr: stderr.toString(),
    exitCode,
    timedOut,
    canceled: cancel.aborted && !timedOut,
    startError
  }
}
