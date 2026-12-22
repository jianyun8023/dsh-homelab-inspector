import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import LocalCredentialProvider from '@deepseek-ai/dsh-credentials-local'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'

/** 测试和基准使用与 dsh-base 相同的宿主服务，不启动模型、Web 或用户 profile。 */
export async function createCollectorHost() {
  const ctx = new Context()
  const dshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-dsh-home-'))
  ctx.effect(() => () => fs.rmSync(dshHome, { recursive: true, force: true }))
  await ctx.plugin(LocalCredentialProvider, { dshHome, watch: false })
  await ctx.plugin(Timer)
  await ctx.plugin(LocalSubprocessRuntime)
  return ctx
}

export async function waitForRun(engine, id, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const run = await engine.runStatus({ id })
    if (run.status === 'finished' || run.status === 'failed') return run
    if (Date.now() > deadline) throw new Error(`run ${id} 未在 ${timeoutMs}ms 内结束（${run.status}）`)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}
