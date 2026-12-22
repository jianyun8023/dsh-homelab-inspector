import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { MAX_CAPTURED_OUTPUT, executeScript as execute, launchArgv, scriptEnv } from '../../lib/collector/executor.js'
import { createCollectorHost } from '../../scripts/fixtures/collector-host.js'

const ctx = await createCollectorHost()
test.after(() => ctx.fiber.dispose())
const executeScript = execute.bind(null, ctx)

// ---- 夹具 ----

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nestwatch-executor-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** 在 `checks/<module>/check.sh` 写入可执行脚本，模块名由脚本目录决定。 */
function writeCheck(t, module, body) {
  const dir = path.join(tempDir(t), 'checks', module)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'check.sh')
  fs.writeFileSync(file, body, { mode: 0o755 })
  return file
}

function writeScript(t, name, body) {
  const dir = tempDir(t)
  const file = path.join(dir, name)
  fs.writeFileSync(file, body, { mode: 0o755 })
  return file
}

/** 等待进程消失（最多 1 秒），返回最终是否仍存活。 */
async function stillAlive(pid, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0)
    } catch (error) {
      if (error.code === 'ESRCH') return false
      throw error
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return true
}

/** 等待脚本写出就绪文件；用于把「子进程已启动」与超时解耦，避免启动抖动。 */
async function waitForFile(file, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) return true
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  return false
}

// ---- scriptEnv 白名单 ----

test('scriptEnv 只转发白名单设置，不能绕过 DSH 直接继承 TP-Link 凭据', () => {
  const env = {
    PATH: '/usr/bin',
    HOME: '/home/test',
    LC_ALL: 'C.UTF-8',
    TMPDIR: '/tmp',
    NESTWATCH_TPLINK_PASSWORD: 'secret',
    NESTWATCH_PROMETHEUS_BEARER_TOKEN: 'bearer-token',
    NESTWATCH_LOKI_BEARER_TOKEN: 'loki-token',
    NESTWATCH_REPO_ROOT: '/app',
    AWS_SECRET_ACCESS_KEY: 'not-forwarded'
  }
  const tplink = scriptEnv('/app/checks/tplink/check.sh', env)
  const other = scriptEnv('/app/checks/adguard-home/check.sh', env)

  assert.equal(tplink.PATH, '/usr/bin')
  assert.equal(tplink.HOME, '/home/test')
  assert.equal(tplink.LC_ALL, 'C.UTF-8')
  assert.equal(tplink.TMPDIR, '/tmp')
  assert.equal(tplink.NESTWATCH_TPLINK_PASSWORD, undefined)
  assert.equal(tplink.NESTWATCH_REPO_ROOT, '/app')
  assert.equal(tplink.NESTWATCH_PROMETHEUS_BEARER_TOKEN, undefined)
  assert.equal(tplink.AWS_SECRET_ACCESS_KEY, undefined)

  assert.equal(other.NESTWATCH_TPLINK_PASSWORD, undefined)
  assert.equal(other.NESTWATCH_PROMETHEUS_BEARER_TOKEN, undefined)
  assert.equal(other.NESTWATCH_LOKI_BEARER_TOKEN, undefined)
  assert.equal(other.NESTWATCH_REPO_ROOT, '/app')
  assert.equal(other.AWS_SECRET_ACCESS_KEY, undefined)
})

test('scriptEnv 保留受支持的阈值覆盖，且无关模块设置不外泄', () => {
  const env = {
    TEMP_WARN_C: '42',
    SSH_OPTS: '-o ConnectTimeout=3',
    SCRUTINY_CA_CERT: '/certs/private ca.pem',
    CURL_TIMEOUT: '8',
    NESTWATCH_TPLINK_TIMEOUT: '5s',
    NESTWATCH_TPLINK_COLLECTOR: '/bin/test-collector',
    KUBE_TIMEOUT: '4s',
    EVENT_WARN_COUNT: '2',
    WG_STALE_S: '12'
  }
  assert.equal(scriptEnv('/app/checks/scrutiny/check.sh', env).SCRUTINY_CA_CERT, '/certs/private ca.pem')
  assert.equal(scriptEnv('/app/checks/scrutiny/check.sh', env).TEMP_WARN_C, '42')
  assert.equal(scriptEnv('/app/checks/scrutiny/check.sh', env).CURL_TIMEOUT, '8')
  assert.equal(scriptEnv('/app/checks/adguard-home/check.sh', env).SSH_OPTS, '-o ConnectTimeout=3')
  assert.equal(scriptEnv('/app/checks/tplink/check.sh', env).NESTWATCH_TPLINK_TIMEOUT, '5s')
  assert.equal(scriptEnv('/app/checks/tplink/check.sh', env).NESTWATCH_TPLINK_COLLECTOR, undefined)
  assert.equal(scriptEnv('/app/checks/kubernetes/check.sh', env).KUBE_TIMEOUT, '4s')
  assert.equal(scriptEnv('/app/checks/kubernetes/check.sh', env).EVENT_WARN_COUNT, '2')
  assert.equal(scriptEnv('/app/checks/openwrt/check.sh', env).WG_STALE_S, '12')

  const dns = scriptEnv('/app/checks/adguard-home/check.sh', env)
  assert.equal(dns.SCRUTINY_CA_CERT, undefined)
  assert.equal(dns.NESTWATCH_TPLINK_TIMEOUT, undefined)
  assert.equal(dns.KUBE_TIMEOUT, undefined)
})

test('scriptEnv 默认读取宿主进程环境', (t) => {
  const previous = process.env.NESTWATCH_REPO_ROOT
  process.env.NESTWATCH_REPO_ROOT = '/srv/nestwatch'
  t.after(() => {
    if (previous === undefined) delete process.env.NESTWATCH_REPO_ROOT
    else process.env.NESTWATCH_REPO_ROOT = previous
  })
  assert.equal(scriptEnv('/app/checks/adguard-home/check.sh').NESTWATCH_REPO_ROOT, '/srv/nestwatch')
})

// ---- executeScript ----

test('executeScript 收集 stdout、stderr 与退出码', async (t) => {
  const file = writeScript(t, 'check.sh', '#!/bin/sh\necho out\necho err >&2\nexit 0\n')
  const execution = await executeScript(file, [], 5000)
  assert.equal(execution.stdout, 'out\n')
  assert.equal(execution.stderr, 'err\n')
  assert.equal(execution.exitCode, 0)
  assert.equal(execution.timedOut, false)
  assert.equal(execution.canceled, false)
  assert.equal(execution.startError, null)
})

test('executeScript 保留脚本退出码 1 和 2', async (t) => {
  const warn = writeScript(t, 'warn.sh', '#!/bin/sh\nexit 1\n')
  const fail = writeScript(t, 'fail.sh', '#!/bin/sh\nexit 2\n')
  assert.equal((await executeScript(warn, [], 5000)).exitCode, 1)
  assert.equal((await executeScript(fail, [], 5000)).exitCode, 2)
})

test('executeScript 启动失败返回 startError 与退出码 2', async (t) => {
  const missing = path.join(tempDir(t), 'checks', 'adguard-home', 'check.sh')
  const execution = await executeScript(missing, [], 1000)
  assert.ok(execution.startError instanceof Error)
  assert.equal(execution.startError.code, 'ENOENT')
  assert.equal(execution.exitCode, 2)
  assert.equal(execution.timedOut, false)
  assert.equal(execution.canceled, false)
  assert.equal(execution.stdout, '')
})

test('executeScript 超时按进程组 SIGTERM 终止子进程', async (t) => {
  const dir = tempDir(t)
  const pidFile = path.join(dir, 'child.pid')
  const file = path.join(dir, 'check.sh')
  fs.writeFileSync(
    file,
    `#!/bin/sh\nsleep 30 &\necho $! > '${pidFile}'\nsleep 30\n`,
    { mode: 0o755 }
  )

  const startedAt = Date.now()
  const pending = executeScript(file, [], 1500)
  assert.equal(await waitForFile(pidFile), true, '脚本未在超时前写出子进程 pid')
  const execution = await pending
  const elapsed = Date.now() - startedAt

  assert.equal(execution.timedOut, true)
  assert.equal(execution.canceled, false)
  assert.equal(execution.exitCode, -1)
  assert.ok(elapsed >= 1400 && elapsed < 4000, `超时耗时异常：${elapsed}ms`)

  const childPid = Number(fs.readFileSync(pidFile, 'utf8').trim())
  assert.ok(Number.isInteger(childPid) && childPid > 0)
  assert.equal(await stillAlive(childPid), false, '子进程未被进程组信号终止')
})

test('executeScript 超时 2 秒后升级 SIGKILL', async (t) => {
  const dir = tempDir(t)
  const ready = path.join(dir, 'ready')
  const file = path.join(dir, 'stubborn.sh')
  fs.writeFileSync(
    file,
    `#!/bin/sh\ntrap '' TERM\necho ready > '${ready}'\nwhile :; do sleep 1; done\n`,
    { mode: 0o755 }
  )
  const startedAt = Date.now()
  const pending = executeScript(file, [], 1500)
  assert.equal(await waitForFile(ready), true, '脚本未在超时前安装 SIGTERM 忽略')
  const execution = await pending
  const elapsed = Date.now() - startedAt
  assert.equal(execution.timedOut, true)
  assert.equal(execution.exitCode, -1)
  assert.ok(elapsed >= 3400, `SIGKILL 未在 SIGTERM 2 秒后触发：${elapsed}ms`)
  assert.ok(elapsed < 9000, `SIGKILL 升级过慢：${elapsed}ms`)
})

test('executeScript 取消信号终止进程并标记 canceled', async (t) => {
  const file = writeScript(t, 'sleep.sh', '#!/bin/sh\nsleep 30\n')
  const controller = new AbortController()
  const startedAt = Date.now()
  setTimeout(() => controller.abort(), 50)
  const execution = await executeScript(file, [], 5000, controller.signal)
  const elapsed = Date.now() - startedAt
  assert.equal(execution.canceled, true)
  assert.equal(execution.timedOut, false)
  assert.equal(execution.exitCode, -1)
  assert.ok(elapsed < 1500, `取消耗时异常：${elapsed}ms`)
})

test('executeScript 已取消的信号立即终止进程', async (t) => {
  const file = writeScript(t, 'sleep.sh', '#!/bin/sh\nsleep 30\n')
  const execution = await executeScript(file, [], 5000, AbortSignal.abort())
  assert.equal(execution.canceled, true)
  assert.equal(execution.timedOut, false)
  assert.equal(execution.exitCode, -1)
})

test('executeScript 把 stdout 与 stderr 各截断到 16 MiB', async (t) => {
  const limit = 17 * 1024 * 1024
  const file = writeScript(
    t,
    'flood.sh',
    `#!/bin/sh\nyes a | head -c ${limit}\nyes b | head -c ${limit} >&2\n`
  )
  const execution = await executeScript(file, [], 30000)
  assert.equal(execution.stdout.length, MAX_CAPTURED_OUTPUT)
  assert.equal(execution.stderr.length, MAX_CAPTURED_OUTPUT)
  assert.equal(execution.stdout.slice(0, 2), 'a\n')
  assert.equal(execution.stderr.slice(0, 2), 'b\n')
})

test('TP-Link 每次读取 DSH 原生凭据，支持轮换、移除与环境回退，其他模块无权读取', async (t) => {
  const ref = credentialRef('NESTWATCH_TPLINK_PASSWORD')
  const old = process.env[ref]
  process.env[ref] = 'from-env'
  t.after(async () => {
    if (old === undefined) delete process.env[ref]
    else process.env[ref] = old
    await ctx.credentials.unset(ref)
  })
  const probe = `#!/bin/sh
case "$NESTWATCH_TPLINK_PASSWORD" in
  from-env) echo fallback ;;
  managed-first) echo first ;;
  managed-next) echo next ;;
  '') echo missing ;;
  *) exit 2 ;;
esac
`
  const tplink = writeCheck(t, 'tplink', probe)
  const dns = writeCheck(t, 'adguard-home', probe)
  const check = async (file) => (await executeScript(file, [], 5000)).stdout.trim()
  await ctx.credentials.set(ref, 'managed-first')
  assert.equal(await check(tplink), 'first')
  assert.equal(await check(dns), 'missing')
  assert.equal(process.env[ref], 'from-env')
  await ctx.credentials.set(ref, 'managed-next')
  assert.equal(await check(tplink), 'next')
  await ctx.credentials.unset(ref)
  assert.equal(await check(tplink), 'fallback')
  delete process.env[ref]
  assert.equal(await check(tplink), 'missing')
})

test('DSH 凭据读取失败时不启动脚本，提供方错误原文不进入巡检记录', async (t) => {
  const broken = {
    timeout: ctx.timeout.bind(ctx),
    credentials: { resolve: async () => { throw new Error('private credential detail') } }
  }
  const file = writeCheck(t, 'tplink', '#!/bin/sh\necho unexpected\n')
  const result = await execute(broken, file, [], 5000)
  assert.equal(result.startError.message, '无法读取 DSH 凭据 NESTWATCH_TPLINK_PASSWORD')
  assert.equal(result.stdout, '')
  assert.equal(result.stderr, '')
})

test('executeScript 只把白名单环境变量传给脚本', async (t) => {
  const previous = {
    ambient: process.env.NESTWATCH_TEST_AMBIENT,
    tplink: process.env.NESTWATCH_TPLINK_PASSWORD,
    prometheus: process.env.NESTWATCH_PROMETHEUS_BEARER_TOKEN
  }
  process.env.NESTWATCH_TPLINK_PASSWORD = 'secret'
  process.env.NESTWATCH_TEST_AMBIENT = 'host-only'
  process.env.NESTWATCH_PROMETHEUS_BEARER_TOKEN = 'bearer'
  t.after(() => {
    if (previous.ambient === undefined) delete process.env.NESTWATCH_TEST_AMBIENT
    else process.env.NESTWATCH_TEST_AMBIENT = previous.ambient
    if (previous.tplink === undefined) delete process.env.NESTWATCH_TPLINK_PASSWORD
    else process.env.NESTWATCH_TPLINK_PASSWORD = previous.tplink
    if (previous.prometheus === undefined) delete process.env.NESTWATCH_PROMETHEUS_BEARER_TOKEN
    else process.env.NESTWATCH_PROMETHEUS_BEARER_TOKEN = previous.prometheus
  })

  const tplink = writeCheck(t, 'tplink', '#!/bin/sh\nenv\n')
  const dns = writeCheck(t, 'adguard-home', '#!/bin/sh\nenv\n')

  const tplinkExecution = await executeScript(tplink, [], 5000)
  assert.match(tplinkExecution.stdout, /^NESTWATCH_TPLINK_PASSWORD=secret$/m)
  assert.doesNotMatch(tplinkExecution.stdout, /NESTWATCH_PROMETHEUS_BEARER_TOKEN=/)

  const dnsExecution = await executeScript(dns, [], 5000)
  assert.doesNotMatch(dnsExecution.stdout, /NESTWATCH_TPLINK_PASSWORD=/)
  assert.doesNotMatch(dnsExecution.stdout, /NESTWATCH_TEST_AMBIENT=|NESTWATCH_TPLINK_COLLECTOR=/)
  assert.doesNotMatch(dnsExecution.stdout, /NESTWATCH_PROMETHEUS_BEARER_TOKEN=/)
  assert.match(dnsExecution.stdout, /^PATH=/m)
})

test('stdout 超过上限时截断，但继续读取并等待进程结束', async (t) => {
  const file = writeScript(t, 'big.sh', '#!/bin/sh\nyes x | head -c 17825792\n')
  const execution = await executeScript(file, [], 30_000)
  assert.equal(execution.exitCode, 0)
  assert.equal(execution.timedOut, false)
  assert.equal(execution.stdout.length, MAX_CAPTURED_OUTPUT)
})

test('巡检脚本以默认 SIGPIPE/SIGXFSZ 处置启动，提前关闭的管道正常终止上游', async (t) => {
  const file = writeScript(
    t,
    'signals.sh',
    '#!/bin/sh\n[ -r /proc/self/status ] && grep "^SigIgn:" /proc/self/status\n(yes; echo "yes-exit=$?" >&2) | head -c 1 >/dev/null\n'
  )
  const execution = await executeScript(file, [], 10000)
  assert.equal(execution.exitCode, 0, execution.stderr)
  assert.doesNotMatch(execution.stderr, /Broken pipe/)
  // 141 = 128 + SIGPIPE：yes 被信号终止，而不是收到 EPIPE 后自行退出。
  assert.match(execution.stderr, /^yes-exit=141$/m)
  const ignored = /^SigIgn:\s*([0-9a-f]+)$/m.exec(execution.stdout)
  if (process.platform === 'linux') {
    assert.ok(ignored, '应能读取 /proc/self/status')
    const mask = BigInt(`0x${ignored[1]}`)
    assert.equal(mask & (1n << 12n), 0n, 'SIGPIPE 不应被忽略')
    assert.equal(mask & (1n << 24n), 0n, 'SIGXFSZ 不应被忽略')
  }
})

test('只在 Linux 上经 env 恢复默认信号处置，参数原样传递', () => {
  assert.deepEqual(launchArgv('/w/checks/proxmox-ve/check.sh', ['a b', '--format=jsonl'], 'linux'),
    ['/usr/bin/env', '--default-signal=PIPE,XFSZ', '/w/checks/proxmox-ve/check.sh', 'a b', '--format=jsonl'])
  assert.deepEqual(launchArgv('/w/checks/proxmox-ve/check.sh', ['x'], 'darwin'), ['/w/checks/proxmox-ve/check.sh', 'x'])
})
