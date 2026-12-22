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
const TPLINK_PASSWORD = credentialRef('NESTWATCH_TPLINK_PASSWORD')

export interface Execution {
  stdout: string
  stderr: string
  exitCode: number
  timedOut: boolean
  canceled: boolean
  startError: Error | null
}

/**
 * 始终转发给巡检脚本的环境变量前缀，含既有阈值覆盖项。
 * 模块专属设置按脚本目录限定。TP-Link 密码单独通过 DSH 凭据服务解析。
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

/** 按模块目录转发的设置项；键是 `checks/<module>/` 的模块名。 */
const moduleEnvPrefixes: Record<string, string[]> = {
  tplink: ['NESTWATCH_TPLINK_TIMEOUT='],
  scrutiny: [
    'SCRUTINY_CA_CERT=',
    'SCRUTINY_URL=',
    'CURL_TIMEOUT=',
    'STALE_WARN_DAYS=',
    'CURL_CA_BUNDLE=',
    'SSL_CERT_FILE=',
    'SSL_CERT_DIR='
  ],
  openwrt: [
    'OVERLAY_WARN_PCT=',
    'OVERLAY_FAIL_PCT=',
    'CONNTRACK_WARN_PCT=',
    'CONNTRACK_FAIL_PCT=',
    'WG_STALE_S=',
    'NET_ERR_WARN=',
    'NET_ERR_FAIL='
  ],
  pve: ['STORAGE_WARN_PCT=', 'STORAGE_FAIL_PCT='],
  k8s: ['KUBE_TIMEOUT=', 'EVENT_WARN_COUNT='],
  ups: [
    'CHARGE_WARN_PCT=',
    'CHARGE_FAIL_PCT=',
    'RUNTIME_WARN_S=',
    'RUNTIME_FAIL_S=',
    'LOAD_WARN_PCT=',
    'LOAD_FAIL_PCT='
  ]
}

/**
 * DSH 会合并宿主环境。用显式 undefined 删除未授权项，再按模块恢复允许的值。
 */
export function scriptEnv(file: string, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const module = path.basename(path.dirname(file))
  const allowed = [...allowedEnvPrefixes, ...(moduleEnvPrefixes[module] ?? [])]
  const result: NodeJS.ProcessEnv = {}
  for (const key of Object.keys(scrubbedParentEnv())) result[key] = undefined
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue
    if (allowed.some((prefix) => `${key}=`.startsWith(prefix))) result[key] = value
  }
  return result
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
    if (path.basename(path.dirname(file)) === 'tplink') {
      // 每次执行时解析，轮换立即生效。缺失时由脚本按目标输出原有的缺凭据错误。
      try {
        env[TPLINK_PASSWORD] = (await ctx.credentials.resolve(TPLINK_PASSWORD))?.value
      } catch {
        // runner 会保存 startError.message，不能把凭据提供方的异常原文写入历史。
        throw new Error('无法读取 DSH 中的 TP-Link 凭据')
      }
      env.NESTWATCH_TPLINK_COLLECTOR = fileURLToPath(new URL('../../scripts/tplink-collector.js', import.meta.url))
    }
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
