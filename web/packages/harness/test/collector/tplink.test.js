/**
 * sources/tplink.ts 的回归测试：登录/加密流程、字段归一化与 CLI 退出码。
 *
 * 覆盖范围对应 Go 侧 internal/tplink/{client,crypto,normalize}_test.go 与
 * cmd/tplink-collector：现代/旧版登录、logout 警告不覆盖成功、HTTP 与超时错误、
 * 错误不泄漏凭据、请求序列与只读性、包装/直接两种 host_info、URL 编码主机名、
 * 指纹、排序、INFO_V1 白名单，以及脚本的参数与环境错误退出码。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { execFile, spawnSync } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { createCollectorHost, waitForRun } from '../../scripts/fixtures/collector-host.js'
import {
  DEFAULT_TIMEOUT_MS,
  KNOWN_LOGOUT_ERROR,
  TplinkClient,
  TplinkError,
  detailFields,
  legacyEncode,
  modernHash,
  parseSnapshot,
  renderSnapshotOutput
} from '../../lib/collector/sources/tplink.js'

const testDir = path.dirname(fileURLToPath(import.meta.url))
const packageRoot = path.resolve(testDir, '../..')
const cliPath = path.join(packageRoot, 'scripts/tplink-collector.js')
const execFileAsync = promisify(execFile)

const DEVICE_INFO = { device_model: 'TL-EXAMPLE-AP', hw_version: '1.0', sw_version: '1.0.23' }

function json(res, value, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(value))
}

/** 启动假 AP；handler 收到的每个请求都会记录 path/body/cookie。 */
async function startAp(handler) {
  const requests = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.setEncoding('utf8')
    req.on('data', (chunk) => {
      body += chunk
    })
    req.on('end', () => {
      requests.push({ path: req.url ?? '', body, cookie: req.headers.cookie ?? '' })
      handler(req, res, body)
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: async () => {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
  }
}

/** 默认数据响应：一个有线客户端 + 一个 2.4G 客户端，带 INFO 与扩展字段。 */
function defaultData() {
  return {
    error_code: 0,
    device_info: {
      info: { device_name: 'MyAP', device_model: 'TL-EXAMPLE-AP', product_type: 'router', hw_version: '1.0', sw_version: '1.0.23', vendor: 'TP-LINK' }
    },
    hosts_info: {
      host_info: [
        { host_1: { mac: 'AA:BB:CC:DD:EE:02', ip: '192.0.2.11', hostname: 'pc', type: '0', wifi_mode: '0', online: '1', connect_time: '7200' } },
        {
          host_2: {
            mac: 'AA:BB:CC:DD:EE:01',
            ip: '192.0.2.10',
            hostname: '%E6%89%8B%E6%9C%BA',
            type: '1',
            wifi_mode: '0',
            online: '1',
            connect_time: '3600',
            ipv6: 'fe80::1',
            ssid: 'Home-2G',
            up_limit: '100',
            terminal_brand: 'Apple',
            terminal_os: 'iOS'
          }
        }
      ]
    },
    network: {
      wan_status: { proto: 'dhcp', ipaddr: '100.64.0.1' },
      lan: { ipaddr: '192.0.2.99', macaddr: 'AA:BB:CC:DD:EE:FF', netmask: '255.255.255.0' }
    },
    wireless: {
      wlan_host_2g: { enable: 'on', ssid: 'Home-2G', channel: 'auto' },
      wlan_host_5g: { enable: 'on', ssid: 'Home-5G', channel: 36 }
    },
    guest_network: { guest_2g: { enable: 'off', ssid: 'Guest-2G' } }
  }
}

/** 现代固件（probe 返回 nonce + encrypt_type=[3]）的假 AP。 */
function modernAp(options = {}) {
  const stok = options.stok ?? 'stok-modern'
  const nonce = options.nonce ?? 'nonce-1'
  const logout = options.logout ?? (() => ({ error_code: 0 }))
  const data = options.data ?? defaultData()
  return (req, res, body) => {
    if (body.includes('get_encrypt_info')) return json(res, { error_code: 0, nonce, encrypt_type: [3] })
    if (body.includes('"login"')) {
      res.setHeader('Set-Cookie', 'sysauth=session-1; Path=/')
      return json(res, { stok, error_code: 0 })
    }
    if ((req.url ?? '').includes(`/stok=${stok}/ds`)) {
      if (body.includes('"get"')) return json(res, data)
      if (body.includes('"logout"')) return json(res, logout())
    }
    json(res, { error_code: 0 }, 404)
  }
}

test('分发包在独立 DSH 工作区仅用原生凭据巡检 TP-Link，忽略外部采集器覆盖', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-pack-'))
  const ctx = await createCollectorHost()
  const ap = await startAp(modernAp())
  const original = {
    NESTWATCH_TPLINK_COLLECTOR: process.env.NESTWATCH_TPLINK_COLLECTOR,
    NESTWATCH_TPLINK_PASSWORD: process.env.NESTWATCH_TPLINK_PASSWORD
  }
  t.after(async () => {
    await ctx.fiber.dispose()
    await ap.close()
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    fs.rmSync(root, { recursive: true, force: true })
  })

  const packed = await execFileAsync(process.execPath, [path.join(packageRoot, 'scripts/pack-bundle.js'), root], {
    env: { ...process.env, npm_config_cache: path.join(root, 'cache'), npm_config_offline: 'true' }
  })
  await execFileAsync('tar', ['-xf', JSON.parse(packed.stdout).tarball, '-C', root])
  // 仅提供宿主依赖，插件、脚本、默认清单和 CLI 全部来自解包目录。
  fs.symlinkSync(path.join(packageRoot, 'node_modules'), path.join(root, 'node_modules'), 'dir')
  const plugin = await import(pathToFileURL(path.join(root, 'package/lib/index.js')).href)
  process.env.NESTWATCH_TPLINK_COLLECTOR = '/invalid/external-collector'
  delete process.env.NESTWATCH_TPLINK_PASSWORD
  await ctx.credentials.set(credentialRef('NESTWATCH_TPLINK_PASSWORD'), 'fixture-only')
  const fiber = await ctx.plugin(plugin, {
    dataDir: path.join(root, 'data'),
    disableScheduler: true,
    disableProtectionRefresh: true
  })
  const gateway = ctx.get('homelab')
  const status = await gateway.engineStatus()
  assert.equal(status.state, 'ready', status.error ?? '')
  assert.equal(status.repoRoot, path.join(root, 'data/workspace'))
  const yaml = `schemaVersion: 3
sites: [{ id: local, name: Local }]
nodes: [{ id: test-ap, name: AP, site: local, address: "${ap.url}", components: [tplink] }]
edges: []
`
  const { baseVersion, baseSourceDigest, reviewKeys } = await gateway.configValidate({ yaml })
  await gateway.configSave({ yaml, baseVersion, baseSourceDigest, acknowledged: reviewKeys })
  const run = await gateway.run({ module: 'tplink', target: 'test-ap' })
  const result = await waitForRun(gateway, run.id)
  assert.equal(result.status, 'finished', result.error ?? '')
  assert.equal(ap.requests.length, 4)
  const detail = await gateway.target({ target: 'test-ap' })
  assert.equal(detail.latest[0].status, 'ok')
  assert.doesNotMatch(JSON.stringify(detail), /fixture-only/)
  assert.equal(process.env.NESTWATCH_TPLINK_PASSWORD, undefined)
  assert.deepEqual(detail.latest[0].checks.map(check => check.checkId), ['tplink.test-ap.api', 'tplink.test-ap.clients'])
  await fiber.dispose()
  assert.equal(ctx.get('nestwatchCollector'), undefined)
  assert.equal(ctx.get('homelab'), undefined)
})

/* -------------------------------------------------------------------------- */
/* 加密                                                                       */
/* -------------------------------------------------------------------------- */

test('legacyEncode 与 modernHash 复现 Go 夹具', () => {
  assert.equal(legacyEncode('fixture'), 'B2qtdM7c9TefbwK')
  assert.equal(legacyEncode('中文'), 'KUWcQbhc9TefbwK')
  assert.equal(modernHash('fixture', 'nonce'), '283d6caab4aaa4237082eba38b3bed8e')
  // 空密码按密钥长度补齐，长度与 Go 的 max(len(password), len(key)) 一致。
  assert.equal(legacyEncode('').length, 15)
  assert.equal(DEFAULT_TIMEOUT_MS, 10_000)
  assert.equal(KNOWN_LOGOUT_ERROR, -40401)
})

/* -------------------------------------------------------------------------- */
/* 登录流程                                                                   */
/* -------------------------------------------------------------------------- */

test('现代登录：使用 md5 口令，数据与登出请求带 stok 与 Cookie', async (t) => {
  const ap = await startAp(modernAp())
  t.after(() => ap.close())
  const client = new TplinkClient({ password: 'testpwd', timeoutMs: 5_000 })
  const output = await client.collect(ap.url)

  const lines = output.trimEnd().split('\n')
  assert.equal(lines.at(-1), 'COLLECT_DONE=1')
  assert.equal(lines[0], 'MODEL=TL-EXAMPLE-AP')
  assert.equal(lines[1], 'HW=1.0')
  assert.equal(lines[2], 'FW=1.0.23')
  assert.equal(lines[3], 'CLIENTS_TOTAL=2')
  assert.equal(lines[4], 'WIRED=1')
  assert.equal(lines[5], 'WIFI_2G=1')
  assert.equal(lines[6], 'WIFI_5G=0')
  assert.equal(lines[7], 'GUEST=0')
  assert.equal(lines[8], 'UNKNOWN=0')

  // INFO_V1 只暴露白名单字段，WAN 信息不输出。
  assert.ok(lines.includes('INFO_V1\tdevice.name\tMyAP'))
  assert.ok(lines.includes('INFO_V1\tdevice.vendor\tTP-LINK'))
  assert.ok(lines.includes('INFO_V1\tnetwork.lan.ipaddr\t192.0.2.99'))
  assert.ok(lines.includes('INFO_V1\twireless.5g.channel\t36'))
  assert.ok(lines.includes('INFO_V1\tguest.2g.enable\toff'))
  assert.ok(!output.includes('network.wan.'))
  assert.ok(!output.includes('100.64.0.1'))

  // 客户端按 MAC 升序，URL 编码主机名已解码。
  assert.ok(lines.includes('CLIENT=AA:BB:CC:DD:EE:01\t192.0.2.10\t手机\t2.4G\t3600\tbrand=Apple;os=iOS'))
  assert.ok(lines.includes('CLIENT=AA:BB:CC:DD:EE:02\t192.0.2.11\tpc\twired\t7200\t-'))
  assert.ok(lines.includes('CLIENT_DETAIL_V1\tAA:BB:CC:DD:EE:01\tipv6=fe80::1\tssid=Home-2G\tonline=1\tup_limit=100'))

  const sequence = ap.requests.map((request) => {
    if (request.body.includes('get_encrypt_info')) return 'probe'
    if (request.body.includes('"login"')) return 'login'
    if (request.body.includes('"get"')) return 'get'
    if (request.body.includes('"logout"')) return 'logout'
    return 'unknown'
  })
  assert.deepEqual(sequence, ['probe', 'login', 'get', 'logout'])

  const login = ap.requests.find((request) => request.body.includes('"login"'))
  assert.ok(login.body.includes(modernHash('testpwd', 'nonce-1')))
  assert.ok(login.body.includes('"encrypt_type":"3"'))
  assert.ok(!login.body.includes('testpwd'))

  const data = ap.requests.find((request) => request.body.includes('"get"'))
  assert.ok(data.path.includes('/stok=stok-modern/ds'))
  assert.ok(data.cookie.includes('sysauth=session-1'))
  assert.ok(data.body.includes('"guest_network":{"name":"guest_2g"}'))
  assert.ok(!data.body.includes('guest_5g'))
})

test('probe 不可用时回退旧版登录（不带 encrypt_type）', async (t) => {
  const stok = 'legacy-stok'
  const ap = await startAp((req, res, body) => {
    if (body.includes('get_encrypt_info')) {
      res.writeHead(400)
      res.end()
      return
    }
    if (body.includes('"login"')) {
      res.setHeader('Set-Cookie', 'sysauth=legacy; Path=/')
      return json(res, { stok, error_code: 0 })
    }
    if ((req.url ?? '').includes(`/stok=${stok}/ds`)) {
      if (body.includes('"get"')) return json(res, defaultData())
      return json(res, { error_code: 0 })
    }
    json(res, { error_code: 0 }, 404)
  })
  t.after(() => ap.close())
  const client = new TplinkClient({ password: 'pwd', timeoutMs: 5_000 })
  const output = await client.collect(ap.url)
  assert.ok(output.endsWith('COLLECT_DONE=1\n'))
  const login = ap.requests.find((request) => request.body.includes('"login"'))
  assert.ok(!login.body.includes('encrypt_type'))
  assert.ok(login.body.includes(legacyEncode('pwd')))
})

test('probe 的 error_code 为字符串或缺少 type3 时也回退旧版', async (t) => {
  const ap = await startAp((req, res, body) => {
    if (body.includes('get_encrypt_info')) return json(res, { error_code: '-1', nonce: 'n' })
    if (body.includes('"login"')) {
      res.setHeader('Set-Cookie', 'sysauth=s; Path=/')
      return json(res, { stok: 's', error_code: 0 })
    }
    if ((req.url ?? '').includes('/stok=s/ds')) {
      if (body.includes('"get"')) return json(res, defaultData())
      return json(res, { error_code: 0 })
    }
    json(res, { error_code: 0 }, 404)
  })
  t.after(() => ap.close())
  const client = new TplinkClient({ password: 'pwd', timeoutMs: 5_000 })
  await client.collect(ap.url)
  const login = ap.requests.find((request) => request.body.includes('"login"'))
  assert.ok(!login.body.includes('encrypt_type'))
})

test('logout 已知错误只产生警告，不覆盖成功的采集', async (t) => {
  const warnings = []
  const ap = await startAp(modernAp({ logout: () => ({ error_code: KNOWN_LOGOUT_ERROR }) }))
  t.after(() => ap.close())
  const client = new TplinkClient({ password: 'p', timeoutMs: 5_000, onWarning: (message) => warnings.push(message) })
  const output = await client.collect(ap.url)
  assert.ok(output.endsWith('COLLECT_DONE=1\n'))
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /-40401/)
})

test('logout 请求失败同样只是警告', async (t) => {
  const warnings = []
  const ap = await startAp((req, res, body) => {
    if (body.includes('get_encrypt_info')) {
      res.writeHead(400)
      res.end()
      return
    }
    if (body.includes('"login"')) {
      res.setHeader('Set-Cookie', 's=v; Path=/')
      return json(res, { stok: 's', error_code: 0 })
    }
    if (body.includes('"get"')) return json(res, defaultData())
    res.writeHead(500)
    res.end()
  })
  t.after(() => ap.close())
  const client = new TplinkClient({ password: 'p', timeoutMs: 5_000, onWarning: (message) => warnings.push(message) })
  const output = await client.collect(ap.url)
  assert.ok(output.endsWith('COLLECT_DONE=1\n'))
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /logout 失败: HTTP 500/)
})

/* -------------------------------------------------------------------------- */
/* 错误路径                                                                   */
/* -------------------------------------------------------------------------- */

test('登录被拒（HTTP 401）报认证失败', async (t) => {
  const ap = await startAp((req, res, body) => {
    if (body.includes('get_encrypt_info')) {
      res.writeHead(400)
      res.end()
      return
    }
    res.writeHead(401)
    res.end()
  })
  t.after(() => ap.close())
  const client = new TplinkClient({ password: 'p', timeoutMs: 5_000 })
  await assert.rejects(client.collect(ap.url), (error) => {
    assert.ok(error instanceof TplinkError)
    assert.match(error.message, /认证失败/)
    return true
  })
})

test('登录错误码（字符串）写进错误消息', async (t) => {
  const ap = await startAp((req, res, body) => {
    if (body.includes('get_encrypt_info')) {
      res.writeHead(400)
      res.end()
      return
    }
    json(res, { stok: '', error_code: '-40101' })
  })
  t.after(() => ap.close())
  const client = new TplinkClient({ password: 'p', timeoutMs: 5_000 })
  await assert.rejects(client.collect(ap.url), /错误码 -40101/)
})

test('数据请求 HTTP 500 报 API 请求失败或不可达', async (t) => {
  const ap = await startAp((req, res, body) => {
    if (body.includes('get_encrypt_info')) {
      res.writeHead(400)
      res.end()
      return
    }
    if (body.includes('"login"')) {
      res.setHeader('Set-Cookie', 's=v; Path=/')
      return json(res, { stok: 's', error_code: 0 })
    }
    res.writeHead(500)
    res.end()
  })
  t.after(() => ap.close())
  const client = new TplinkClient({ password: 'p', timeoutMs: 5_000 })
  await assert.rejects(client.collect(ap.url), /API 请求失败或不可达: HTTP 500/)
})

test('请求超时报“请求超时”，不会挂起', async (t) => {
  const ap = await startAp(() => {
    // 故意不响应，等客户端超时。
  })
  t.after(() => ap.close())
  const client = new TplinkClient({ password: 'p', timeoutMs: 40 })
  await assert.rejects(client.collect(ap.url), /认证失败: 请求超时/)
})

test('错误消息不泄漏密码、nonce、stok 与 Cookie', async (t) => {
  const password = 'SuperSecret_P@ssw0rd!'
  const nonce = 'secret-nonce-value'
  const stok = 'secret-stok-value'
  const ap = await startAp((req, res, body) => {
    if (body.includes('get_encrypt_info')) return json(res, { error_code: 0, nonce, encrypt_type: [3] })
    if (body.includes('"login"')) {
      res.setHeader('Set-Cookie', 'sysauth=session-cookie-value; Path=/')
      return json(res, { stok })
    }
    res.writeHead(500)
    res.end()
  })
  t.after(() => ap.close())
  const client = new TplinkClient({ password, timeoutMs: 5_000 })
  const error = await client.collect(ap.url).then(
    () => assert.fail('expected collection error'),
    (reason) => reason
  )
  for (const secret of [password, nonce, stok, 'session-cookie-value']) {
    assert.ok(!error.message.includes(secret), `错误消息泄漏了 ${secret}`)
  }
})

test('请求序列只读：不含 set/reboot 等写操作', async (t) => {
  const ap = await startAp(modernAp())
  t.after(() => ap.close())
  const client = new TplinkClient({ password: 'p', timeoutMs: 5_000 })
  await client.collect(ap.url)
  for (const request of ap.requests) {
    assert.ok(!/"set"|"reboot"/.test(request.body), `检测到写操作: ${request.body}`)
  }
})

/* -------------------------------------------------------------------------- */
/* 字段归一化                                                                 */
/* -------------------------------------------------------------------------- */

function payload(hostInfo, extra = {}) {
  return JSON.stringify({
    error_code: 0,
    device_info: { info: DEVICE_INFO },
    hosts_info: { host_info: hostInfo },
    ...extra
  })
}

test('包装格式与直接格式都能解析，统计之和等于客户端数', () => {
  const wrapped = parseSnapshot(
    payload([
      { host_1: { mac: 'AA:BB:CC:DD:EE:01', ip: '192.0.2.10', hostname: 'phone', type: '1', wifi_mode: '0', online: '1', connect_time: '3600', terminal_brand: 'Apple', terminal_os: 'iOS' } },
      { host_2: { mac: 'AA:BB:CC:DD:EE:02', ip: '192.0.2.11', hostname: 'pc', type: '0', wifi_mode: '0', online: '1', connect_time: '7200' } }
    ])
  )
  assert.equal(wrapped.clients.length, 2)
  assert.equal(wrapped.wired, 1)
  assert.equal(wrapped.wifi2g, 1)
  assert.equal(wrapped.wifi5g, 0)
  assert.equal(wrapped.guest, 0)
  assert.equal(wrapped.unknown, 0)
  assert.equal(wrapped.wired + wrapped.wifi2g + wrapped.wifi5g + wrapped.guest + wrapped.unknown, wrapped.clients.length)

  const direct = parseSnapshot(
    payload([{ mac: '11:22:33:44:55:66', ip: '198.51.100.2', hostname: 'direct-host', type: '1', wifi_mode: '1', connect_time: '100' }])
  )
  assert.equal(direct.clients.length, 1)
  assert.equal(direct.wifi5g, 1)
  assert.equal(direct.clients[0].connection, '5G')
})

test('type=2 归为访客，未知类型标为 unknown(...)', () => {
  const snapshot = parseSnapshot(
    payload([
      { host_1: { mac: 'AA:BB:CC:DD:EE:01', ip: '198.51.100.1', hostname: 'h1', type: '0', wifi_mode: '0' } },
      { host_2: { mac: 'AA:BB:CC:DD:EE:02', ip: '198.51.100.2', hostname: 'h2', type: '2', wifi_mode: '0' } },
      { host_3: { mac: 'AA:BB:CC:DD:EE:03', ip: '198.51.100.3', hostname: 'h3', type: '1', wifi_mode: '0' } },
      { host_4: { mac: 'AA:BB:CC:DD:EE:04', ip: '198.51.100.4', hostname: 'h4', type: '9', wifi_mode: '7' } }
    ])
  )
  assert.equal(snapshot.wired, 1)
  assert.equal(snapshot.wifi2g, 1)
  assert.equal(snapshot.guest, 1)
  assert.equal(snapshot.unknown, 1)
  assert.equal(snapshot.clients[3].connection, 'unknown(type=9,wifi_mode=7)')
})

test('缺失字段补 -，URL 编码保留 +，指纹只拼非空项', () => {
  const snapshot = parseSnapshot(
    payload([
      { host_1: { mac: 'AA:BB:CC:DD:EE:01', ip: '198.51.100.1', hostname: '', type: '0', wifi_mode: '0' } },
      {
        host_2: {
          mac: 'AA:BB:CC:DD:EE:02',
          ip: '198.51.100.2',
          hostname: '%E5%8D%8E%E4%B8%BA+P60+Pro',
          type: '1',
          wifi_mode: '1',
          terminal_brand: 'HUAWEI',
          terminal_type: '',
          terminal_os: 'HarmonyOS',
          terminal_model: 'P60 Pro',
          mlo_mode: [0, 0]
        }
      }
    ])
  )
  const first = snapshot.clients[0]
  assert.equal(first.hostname, '-')
  assert.equal(first.connectTime, '-')
  assert.equal(first.fingerprint, '-')
  assert.equal(first.ip, '198.51.100.1')
  const second = snapshot.clients[1]
  assert.equal(second.hostname, '华为+P60+Pro')
  assert.equal(second.fingerprint, 'brand=HUAWEI;os=HarmonyOS;model=P60 Pro')
  // mlo_mode 是数组时 Go 的 rawToString 返回空串，不进 CLIENT_DETAIL_V1。
  assert.equal(second.mloMode, '')
  assert.equal(second.connection, '5G')
  assert.deepEqual(detailFields(second), [])
})

test('扩展字段进入 CLIENT_DETAIL_V1 且顺序固定', () => {
  const snapshot = parseSnapshot(
    payload([
      {
        host_1: {
          mac: 'AA:BB:CC:DD:EE:01',
          ip: '198.51.100.1',
          hostname: 'h',
          type: '0',
          wifi_mode: '0',
          ipv6: 'fe80::1',
          ssid: 'Home-5G',
          parent_mac: '11:22:33:44:55:66',
          online: '1',
          blocked: '0',
          is_mesh: '0',
          phy_mode: '6',
          up_speed: '0',
          down_speed: '0',
          up_limit: '100',
          down_limit: '200',
          mlo_mode: 'ignored'
        }
      }
    ])
  )
  assert.deepEqual(detailFields(snapshot.clients[0]), [
    'ipv6=fe80::1',
    'ssid=Home-5G',
    'parent_mac=11:22:33:44:55:66',
    'online=1',
    'blocked=0',
    'is_mesh=0',
    'phy_mode=6',
    'up_limit=100',
    'down_limit=200'
  ])
})

test('客户端按 MAC/IP/Hostname 排序', () => {
  const snapshot = parseSnapshot(
    payload([
      { host_1: { mac: 'CC:CC:CC:CC:CC:CC', ip: '198.51.100.3', hostname: 'c', type: '0', wifi_mode: '0' } },
      { host_2: { mac: 'AA:AA:AA:AA:AA:AA', ip: '198.51.100.1', hostname: 'a', type: '0', wifi_mode: '0' } },
      { host_3: { mac: 'BB:BB:BB:BB:BB:BB', ip: '198.51.100.2', hostname: 'b', type: '0', wifi_mode: '0' } }
    ])
  )
  assert.deepEqual(
    snapshot.clients.map((client) => client.mac),
    ['AA:AA:AA:AA:AA:AA', 'BB:BB:BB:BB:BB:BB', 'CC:CC:CC:CC:CC:CC']
  )
})

test('INFO_V1 只输出白名单字段且不泄漏敏感键', () => {
  const snapshot = parseSnapshot(
    payload([], {
      network: {
        wan_status: { proto: 'dhcp', ipaddr: '100.64.0.1' },
        lan: { ipaddr: '192.0.2.99', macaddr: 'AA:BB:CC:DD:EE:FF', netmask: '255.255.255.0' }
      },
      wireless: {
        wlan_host_2g: { enable: 'on', ssid: 'Home-2G', channel: 'auto', bandwidth: 'auto', mode: '11axg', power: 'high', isolate: 'off', ofdma: 'on', twt: 'on' },
        wlan_host_5g: { enable: 'on', ssid: 'Home-5G', channel: 36, bandwidth: '160MHz', mode: '11ax', power: 'high' }
      },
      guest_network: {
        guest_2g: { enable: 'off', ssid: 'Guest-2G', encrypt: 'wpa2', auth: 'psk', limit_type: 'none', duration: '0', accright: 'allow' }
      }
    })
  )
  const info = new Map(snapshot.info.map((entry) => [entry.key, entry.value]))
  assert.equal(info.get('network.lan.ipaddr'), '192.0.2.99')
  assert.equal(info.get('wireless.2g.enable'), 'on')
  assert.equal(info.get('wireless.2g.bandwidth'), 'auto')
  assert.equal(info.get('wireless.5g.channel'), '36')
  assert.equal(info.get('guest.2g.limit_type'), 'none')
  for (const entry of snapshot.info) {
    assert.ok(!entry.key.startsWith('network.wan.'), `不应暴露 WAN 信息: ${entry.key}`)
    for (const secret of ['password', 'key', 'token', 'cookie', 'stok']) {
      assert.ok(!entry.key.toLowerCase().includes(secret), `INFO 键可能泄漏凭据: ${entry.key}`)
    }
  }
})

test('缺失的可选段不产生 INFO 行', () => {
  const snapshot = parseSnapshot(payload([]))
  assert.deepEqual(snapshot.info, [])
  assert.equal(snapshot.clients.length, 0)
})

test('解析错误：错误码、缺失字段、非法 JSON、结构异常', () => {
  assert.throws(() => parseSnapshot(JSON.stringify({ error_code: -40101 })), /API 返回错误码 -40101/)
  assert.throws(() => parseSnapshot(JSON.stringify({ error_code: '0', hosts_info: { host_info: [] } })), /device_info 缺失/)
  assert.throws(
    () => parseSnapshot(JSON.stringify({ error_code: 0, device_info: { info: { device_model: '', hw_version: 'H', sw_version: 'F' } }, hosts_info: { host_info: [] } })),
    /型号、硬件版本或固件版本缺失/
  )
  assert.throws(() => parseSnapshot('{not json'), /响应解析失败/)
  assert.throws(
    () => parseSnapshot(JSON.stringify({ error_code: 0, device_info: { info: DEVICE_INFO }, hosts_info: { host_info: { a: 1 } } })),
    /hosts_info\.host_info 不是数组/
  )
  assert.throws(() => parseSnapshot(payload([{ host_1: 'not-an-object' }])), /hosts_info\.host_info\[0\]/)
  assert.throws(() => parseSnapshot(payload([{ mac: '', ip: '' }])), /客户端记录 0 结构异常/)
  // 字符串 error_code "0" 必须被接受。
  const snapshot = parseSnapshot(JSON.stringify({ error_code: '0', device_info: { info: DEVICE_INFO }, hosts_info: { host_info: [] } }))
  assert.equal(snapshot.clients.length, 0)
  // 未知字段忽略。
  const tolerant = parseSnapshot(
    JSON.stringify({
      error_code: 0,
      future_field: true,
      device_info: { info: { ...DEVICE_INFO, extra: 42 } },
      hosts_info: { host_info: [{ host_1: { mac: 'AA:BB:CC:DD:EE:01', ip: '198.51.100.1', hostname: 'h', type: '0', wifi_mode: '0', unknown_key: 'abc' } }] }
    })
  )
  assert.equal(tolerant.clients.length, 1)
})

test('renderSnapshotOutput 逐行输出 KEY=VALUE 并以 COLLECT_DONE=1 结束', () => {
  const snapshot = parseSnapshot(
    payload([
      { host_1: { mac: 'AA:BB:CC:DD:EE:01', ip: '198.51.100.1', hostname: 'h', type: '1', wifi_mode: '1', connect_time: '5' } }
    ])
  )
  const lines = renderSnapshotOutput(snapshot).split('\n')
  assert.deepEqual(lines, [
    'MODEL=TL-EXAMPLE-AP',
    'HW=1.0',
    'FW=1.0.23',
    'CLIENTS_TOTAL=1',
    'WIRED=0',
    'WIFI_2G=0',
    'WIFI_5G=1',
    'GUEST=0',
    'UNKNOWN=0',
    'CLIENT=AA:BB:CC:DD:EE:01\t198.51.100.1\th\t5G\t5\t-',
    'COLLECT_DONE=1',
    ''
  ])
})

/* -------------------------------------------------------------------------- */
/* CLI                                                                        */
/* -------------------------------------------------------------------------- */

function cliEnv(env = {}) {
  return { ...process.env, NESTWATCH_TPLINK_PASSWORD: '', NESTWATCH_TPLINK_TIMEOUT: '', ...env }
}

/** 同步运行 CLI；只用于不依赖本进程假设备的参数/环境错误。 */
function runCli(args, env = {}) {
  return spawnSync(process.execPath, [cliPath, ...args], { encoding: 'utf8', env: cliEnv(env) })
}

/** 异步运行 CLI：假设备跑在本进程里，spawnSync 会阻塞事件循环。 */
async function runCliAsync(args, env = {}) {
  try {
    const result = await execFileAsync(process.execPath, [cliPath, ...args], { encoding: 'utf8', env: cliEnv(env) })
    return { status: 0, stdout: result.stdout, stderr: result.stderr }
  } catch (error) {
    return { status: typeof error.code === 'number' ? error.code : 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' }
  }
}

test('CLI：缺少密码与非法超时退出码为 2', () => {
  const missing = runCli(['192.0.2.1'])
  assert.equal(missing.status, 2)
  assert.match(missing.stderr, /缺少 NESTWATCH_TPLINK_PASSWORD/)

  const badTimeout = runCli(['192.0.2.1'], { NESTWATCH_TPLINK_PASSWORD: 'p', NESTWATCH_TPLINK_TIMEOUT: 'abc' })
  assert.equal(badTimeout.status, 2)
  assert.match(badTimeout.stderr, /必须是正整数/)

  const zeroTimeout = runCli(['192.0.2.1'], { NESTWATCH_TPLINK_PASSWORD: 'p', NESTWATCH_TPLINK_TIMEOUT: '0' })
  assert.equal(zeroTimeout.status, 2)

  const usage = runCli([])
  assert.equal(usage.status, 2)
  assert.match(usage.stderr, /用法: /)
})

test('CLI：采集成功输出 KEY=VALUE，认证失败退出码为 1', async (t) => {
  const ap = await startAp(modernAp())
  t.after(() => ap.close())
  const ok = await runCliAsync([ap.url], { NESTWATCH_TPLINK_PASSWORD: 'p' })
  assert.equal(ok.status, 0)
  assert.ok(ok.stdout.trimEnd().endsWith('COLLECT_DONE=1'))
  assert.equal(ok.stderr, '')

  const failing = await startAp((req, res) => {
    res.writeHead(401)
    res.end()
  })
  t.after(() => failing.close())
  const denied = await runCliAsync([failing.url], { NESTWATCH_TPLINK_PASSWORD: 'p' })
  assert.equal(denied.status, 1)
  assert.match(denied.stderr, /采集失败: 认证失败/)
  assert.equal(denied.stdout, '')
})
