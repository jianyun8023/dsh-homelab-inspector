import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { renderProductionProfile } from '../scripts/production-profile.js'

const source = fs.readFileSync(new URL('../cordis.prod.yml', import.meta.url), 'utf8')
test('生产 Host 白名单由显式配置只注入 connection', () => {
  const configured = renderProductionProfile(source, 'lab.example, 192.0.2.10')
  // 0.2.1 起 web-runtime 不再持有 trustedHosts，Connection 直接读 webStartup。
  assert.equal(configured.split('trustedHosts: ["lab.example","192.0.2.10"]').length - 1, 1)
  assert.equal(renderProductionProfile(source).split('trustedHosts: []').length - 1, 1)
  assert.match(configured, /- id: connection\n  inject: \[webStartup\]\n  config:\n    trustedHosts: \["lab.example","192.0.2.10"\]/)
  assert.doesNotMatch(source, /192\.168\./)
  assert.throws(() => renderProductionProfile(source, '*'), /exact host/)
  assert.throws(() => renderProductionProfile(source, 'https://lab.example'), /exact host/)
})

test('生产监听地址不使用通配地址，由启动脚本注入具体网卡 IP', () => {
  // 0.2.1 的 web-server 对通配 bind 直接在 schema 层报错，必须绑定具体地址。
  assert.doesNotMatch(source, /host: 0\.0\.0\.0/)
  assert.match(source, /- id: webserver[\s\S]*?host: !!js ctx\.webStartup\.host\n\s+port: 3080/)
  const start = fs.readFileSync(new URL('../scripts/start-prod.js', import.meta.url), 'utf8')
  assert.match(start, /networkInterfaces/)
  assert.match(start, /'--host', host/)
  assert.match(start, /NESTWATCH_BIND_ADDRESS/)
})
