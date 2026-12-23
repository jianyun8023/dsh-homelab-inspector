// Kept outside Node's test-* discovery pattern; this script owns a local server.
import assert from 'node:assert/strict'
import { verifyToolCards } from './tool-card-acceptance.js'
import { chromium, expect } from '@playwright/test'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { verifyInventoryTopology, assertEdgePaint, assertNoSharedEdgeSegments, assertEdgesAvoidNodes, assertEdgeLabelsLayered, assertEdgeLabelsAvoidOtherEdges } from './topology-acceptance.js'
import { assertVisibleChart, verifyStorage } from './storage-acceptance.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const testPort = process.env.NESTWATCH_UI_TEST_PORT || '3190'
const dshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'nestwatch-native-acceptance-'))
const baseURL = `http://127.0.0.1:${testPort}`
const evidenceDir = path.resolve(process.env.NESTWATCH_UI_EVIDENCE_DIR || path.join(os.tmpdir(), 'nestwatch-ui-evidence'))
const chromePath = process.env.PLAYWRIGHT_CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
fs.mkdirSync(evidenceDir, { recursive: true })

function command(args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('pnpm', args, { cwd: root, stdio: 'inherit', env: { ...process.env, ...env } })
    child.on('error', reject)
    child.on('exit', (code) => code === 0 ? resolve() : reject(new Error(`pnpm exited ${code}`)))
  })
}

function available() {
  return new Promise((resolve) => {
    const request = http.get(baseURL, (response) => { response.resume(); resolve(response.statusCode < 500) })
    request.on('error', () => resolve(false))
    request.setTimeout(1000, () => { request.destroy(); resolve(false) })
  })
}

// dsh 0.1.5 起 localhost 访问也需要 token；dev server 在 stdout 打印携带 token 的 URL，
// 首次带 token 访问会 303 写入 HttpOnly Cookie，同一浏览器上下文后续裸 URL 即可访问。
let serverURL

function startServer(env = {}) {
  serverURL = undefined
  // 采集引擎现在随宿主插件启动：UI 验收只读投影，禁止触发真实设备巡检与后台来源刷新。
  // 强制值放在 `...env` 之后，避免外部环境把它们覆盖回开启状态。
  const child = spawn('node', ['scripts/dev.js'], { cwd: root, stdio: ['inherit', 'pipe', 'inherit'], env: { ...process.env, ...env, DSH_HOME: dshHome, NESTWATCH_WEB_PORT: testPort, NESTWATCH_DISABLE_SCHEDULER: '1', NESTWATCH_DISABLE_PROTECTION_REFRESH: '1' } })
  let output = ''
  child.stdout.on('data', (chunk) => {
    process.stdout.write(chunk.toString().replace(/(token=)[^ &\n]+/g, '$1[local-test-token]'))
    output += chunk.toString()
    const match = output.replace(/\x1b\[[0-9;]*m/g, '').match(/dsh web: (https?:\/\/\S+)/)
    if (match) serverURL = match[1]
  })
  return child
}

async function waitForServer(child) {
  const deadline = Date.now() + 45_000
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Harness dev server exited ${child.exitCode}`)
    if (serverURL && await available()) return
    await new Promise((resolve) => setTimeout(resolve, 300))
  }
  throw new Error(`Harness dev server did not become ready on 127.0.0.1:${testPort}`)
}

function gotoApp(page, options) {
  if (!serverURL) throw new Error('Harness dev server 尚未输出带 token 的 URL')
  return page.goto(serverURL, options)
}

async function stopServer(child) {
  if (!child || child.exitCode !== null) return
  child.kill('SIGTERM')
  await new Promise((resolve) => { child.once('exit', resolve); setTimeout(resolve, 3000) })
}

// 只有页面内观察器负责点击，避免 Playwright 等待已被观察器关闭的按钮。
async function waitForShell(page) {
  // DOMContentLoaded 时宿主尚未挂载。等待导航出现后才能区分折叠侧栏和首次加载。
  await page.getByRole('button', { name: /^(巢巡$|Open sidebar|Expand sidebar|Account menu)/ }).first().waitFor()
  const onboarding = page.getByRole('dialog').filter({
    hasText: /Preview Notice|预览版说明|内测声明|Internal Testing|Get started|开始使用|API key|API Key|API 密钥/
  })
  await expect(onboarding).toHaveCount(0, { timeout: 15000 })
}

/**
 * 0.3 的预览版说明可能在面板打开后才弹出；仅靠打开前 dismiss 会漏掉。
 * 在每个页面注入低频观察器，自动点掉已知首启对话框（不影响业务确认框）。
 */
async function installOnboardingAutoDismiss(context) {
  await context.addInitScript(() => {
    const tick = () => {
      for (const dialog of document.querySelectorAll('[role="dialog"]')) {
        const text = dialog.textContent || ''
        let pattern = null
        if (/Preview Notice|预览版说明|内测声明|Internal Testing/.test(text)) pattern = /^(Continue|继续)$/
        else if (/Get started|开始使用/.test(text)) pattern = /^(Close|关闭)$/
        else if (/API key|API Key|API 密钥/.test(text)) pattern = /^(Configure later|稍后配置|Close|关闭)$/
        if (!pattern) continue
        for (const button of dialog.querySelectorAll('button')) {
          if (button.disabled || button.dataset.nwAutoDismissed === '1') continue
          if (pattern.test((button.textContent || '').trim())) { button.dataset.nwAutoDismissed = '1'; button.click(); return }
        }
        // 0.3 的 Get started / API Key 对话框用右上角 X 关闭，没有文字按钮。
        for (const button of dialog.querySelectorAll('button')) {
          if (/^(Close|关闭)$/.test((button.getAttribute('aria-label') || '').trim())) { button.click(); return }
        }
      }
    }
    setInterval(tick, 250)
  })
}

async function reopenPanel(page) {
  const launch = page.getByRole('button', { name: '巢巡', exact: true })
  // Mobile navigation closes the native drawer with an animation.
  if (page.viewportSize().width < 760) await expect(launch).toBeHidden()
  const toggle = page.getByRole('button', { name: /Open sidebar|Expand sidebar/ }).first()
  if (await toggle.isVisible()) await toggle.click()
  await launch.click()
  await page.locator('.nw-cockpit:visible').waitFor()
}

async function openPanel(page, demo = true) {
  await gotoApp(page, { waitUntil: 'domcontentloaded' })
  await waitForShell(page)
  await reopenPanel(page)
  if (demo) await page.locator('.nw-cockpit:visible .nw-demo-badge').waitFor()
}

async function nativePanels(browser, viewport, scenario = 'default') {
  const mobile = viewport.width < 760
  const context = await browser.newContext({ viewport, colorScheme: 'light', isMobile: mobile, hasTouch: mobile })
  await installOnboardingAutoDismiss(context)
  const page = await context.newPage()
  page.setDefaultTimeout(15000)
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  try {
    await openPanel(page)
    const panel = page.locator('.nw-cockpit:visible')
    const navigate = async (name) => {
      const nav = panel.getByRole('navigation', { name: '巢巡内容' })
      const tab = nav.getByRole('button', { name, exact: true })
      if (mobile && !await tab.isVisible()) await nav.getByRole('combobox', { name: '更多页面' }).selectOption({ label: name })
      else await tab.click()
    }
    const switchView = async (name) => {
      const view = panel.getByRole('group', { name: '切换视图' }).getByRole('button', { name, exact: true })
      await view.click()
      await expect(view).toHaveAttribute('aria-pressed', 'true')
    }
    const captureView = async (name) => {
      const content = panel.locator('.nw-content')
      await expect.poll(() => content.evaluate((el) => el.scrollWidth - el.clientWidth), { message: name + ' 不应横向溢出' }).toBeLessThanOrEqual(1)
      await page.screenshot({ path: path.join(evidenceDir, `${mobile ? 'mobile' : 'desktop'}-${name}.png`) })
    }
    const home = async () => navigate('设备')
    assert.equal(await page.locator('.nw-navigation, .nw-topbar, .nw-resource-links').count(), 0)
    await panel.locator('.nw-nodes-page .nw-node-row').first().waitFor()
    if (mobile) await expect(page.getByRole('button', { name: '巢巡', exact: true })).toBeHidden()
    await expect(panel.locator('.nw-workbench-nav > button')).toHaveCount(7)
    const toolbar = await panel.locator('.nw-panel-toolbar').boundingBox()
    const navigation = await panel.locator('.nw-workbench-nav').boundingBox()
    assert.ok(toolbar.height + navigation.height <= 100, '工具栏和导航应为紧凑两行')
    assert.ok(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth + 1), '工作台不能横向溢出')
    if (!mobile) {
      const bounds = await panel.boundingBox()
      assert.ok(bounds.width > viewport.width * .65 && bounds.x > 0, '工作台应占据主区并保留宿主侧栏')
    }
    if (mobile) await page.waitForTimeout(350) // 等 DSH 侧栏收起。
    await page.screenshot({ path: path.join(evidenceDir, `${mobile ? 'mobile' : 'desktop'}-${scenario}-overview.png`) })
    if (scenario === 'p0-boundaries') {
      await navigate('设备')
      assert.equal(await panel.locator('.nw-node-row.status-ok').count(), 0)
      assert.equal(await panel.locator('.nw-node-row.status-warn').filter({ hasText: '缺少数据' }).count(), 8)
      await panel.getByRole('group', { name: '按状态筛选' }).getByRole('button', { name: /未覆盖/ }).click()
      await expect(panel.locator('.nw-node-row')).toHaveCount(1)
      await panel.locator('.nw-node-row.status-unmonitored').click()
      await panel.getByText('无有效历史', { exact: true }).waitFor()
      await navigate('巡检')
      await switchView('巡检历史')
      await panel.getByText('无历史记录', { exact: true }).waitFor()
      await home()
      await panel.getByRole('button', { name: '全量只读巡检' }).click()
      await panel.getByText('Collector 错误：slow:timeout', { exact: true }).waitFor({ timeout: 10000 })
      await expect(panel.locator('.nw-run-status')).toContainText('本次没有有效的采集结果')
      await expect(panel.locator('.nw-run-counts')).toHaveCount(0)
      if (!mobile) {
        await page.getByRole('button', { name: 'Account menu' }).click()
        await page.getByRole('menuitem', { name: /Settings/ }).click()
        await page.getByRole('dialog').getByRole('button', { name: 'NestWatch', exact: true }).click()
        const settings = page.getByRole('dialog')
        await settings.getByText('NestWatch 采集引擎').waitFor()
        await settings.getByText('/demo/nestwatch', { exact: true }).waitFor()
        await settings.getByText('就绪（ready）', { exact: true }).waitFor()
      }
    } else {
      await panel.getByRole('group', { name: '按状态筛选' }).getByRole('button', { name: /警告/ }).click()
      assert.ok(await panel.locator('.nw-node-row.status-warn').count())
      assert.equal(await panel.locator('.nw-node-row:not(.status-warn)').count(), 0)
      await panel.getByRole('group', { name: '按状态筛选' }).getByRole('button', { name: /全部/ }).click()
      const search = panel.getByRole('searchbox', { name: '搜索设备' })
      const siteFilter = panel.getByRole('combobox', { name: '按站点筛选' })
      await expect(panel.locator('.nw-node-row').first()).toContainText('主站 PVE')
      await search.fill('openwrt')
      await expect(panel.locator('.nw-node-row')).toHaveCount(2)
      await siteFilter.selectOption({ label: '异地站' })
      await expect(panel.locator('.nw-node-row')).toHaveCount(1)
      await panel.locator('.nw-node-row').click()
      await expect(panel.locator('.nw-detail-head h2')).toHaveText('异地 OpenWrt')
      await panel.getByRole('button', { name: '返回设备', exact: true }).click()
      await expect(search).toHaveValue('openwrt')
      await expect(siteFilter).toHaveValue('edge')
      await search.fill('192.0.2.1')
      await expect(panel.locator('.nw-node-row')).toHaveCount(0)
      await panel.getByRole('button', { name: '清除筛选' }).click()
      await panel.getByRole('button', { name: /过期或缺失/ }).click()
      await expect(panel.locator('.nw-node-row')).toHaveCount(1)
      await expect(panel.locator('.nw-node-row.status-warn')).toContainText('已过期')
      await panel.getByRole('button', { name: '清除筛选' }).click()
      await expect(panel.locator('.nw-node-row')).toHaveCount(9)
      // Acknowledge stays an explicit human action and does not remove the warning.
      await search.fill('openwrt')
      await switchView('按站点')
      await expect(panel.locator('.nw-site-card .nw-node-row')).toHaveCount(2)
      await siteFilter.selectOption({ label: '异地站' })
      await expect(panel.locator('.nw-site-card')).toHaveCount(1)
      await switchView('设备列表')
      await expect(search).toHaveValue('openwrt')
      await expect(siteFilter).toHaveValue('edge')
      await panel.getByRole('button', { name: '清除筛选' }).click()
      await switchView('按站点')
      await captureView('sites')
      await expect(panel.locator('.nw-site-card')).toHaveCount(2)
      await panel.locator('.nw-site-card').first().locator('.nw-node-row').first().click()
      await panel.getByRole('button', { name: '返回站点' }).click()
      await expect(panel.locator('.nw-site-card')).toHaveCount(2)
      await navigate('巡检')
      await panel.getByRole('button', { name: '暂不处理 proxmox-ve.capacity' }).click()
      await page.getByRole('button', { name: '确认暂不处理', exact: true }).click()
      await panel.getByRole('button', { name: '取消确认 proxmox-ve.capacity' }).waitFor()
      await panel.getByRole('button', { name: '取消确认 proxmox-ve.capacity' }).click()
      const states = panel.getByRole('group', { name: '按处理状态筛选' })
      const events = panel.locator('.nw-events-panel .nw-event')
      const report = panel.locator('.nw-run-status')
      await states.getByRole('button', { name: /暂不处理/ }).click()
      await expect(events).toHaveCount(2)
      const ups = events.filter({ hasText: 'nut.charge' })
      await expect(ups).toContainText('等待更换电池')
      await ups.getByRole('button', { name: '设备详情' }).click()
      await expect(panel.getByRole('combobox', { name: '选择巡检模块' })).toHaveValue('nut')
      await expect(panel.locator('.nw-result').first().locator('.nw-check').first().locator('code')).toHaveText('nut.charge')
      await expect(panel.locator('.nw-check[data-focus] code')).toBeVisible()
      await panel.getByRole('button', { name: '返回异常' }).click()
      await expect(states.getByRole('button', { name: /暂不处理/ })).toHaveAttribute('aria-pressed', 'true')
      const service = events.filter({ hasText: 'scrutiny.temperature' })
      await expect(service.getByRole('button', { name: '设备详情' })).toHaveCount(0)
      await service.getByRole('button', { name: /异常证据/ }).click()
      await expect(service.locator('.nw-event-evidence')).toContainText('硬盘温度')
      await service.getByRole('button', { name: /复查 Scrutiny/ }).click()
      await expect(report).toContainText('1 块硬盘超过温度阈值')
      await expect(report).toContainText('硬盘温度 · 仍有警告')
      await report.getByRole('button', { name: '关闭巡检提示' }).click()
      await states.getByRole('button', { name: /待处理/ }).click()
      await expect(events).toHaveCount(2)
      const ha = events.filter({ hasText: 'home-assistant.demo-hass.ha core update' })
      const upgrade = panel.getByRole('link', { name: '前往 异地 Home Assistant 升级 HA Core' })
      await expect(ha.locator('.nw-event-copy small')).toHaveText(/^HA Core 有可用更新 · /)
      await expect(events.locator('.nw-ha-update')).toHaveCount(1)
      await expect(upgrade).toHaveAttribute('href', 'http://198.51.100.3:8123/config/updates')
      await expect(upgrade).toHaveAttribute('target', '_blank')
      await expect(upgrade).toHaveAttribute('rel', 'noopener noreferrer')
      await expect(upgrade).toBeVisible()
      await ha.getByRole('button', { name: '设备详情' }).click()
      await expect(panel.locator('.nw-check[data-focus]')).toContainText('有可用更新')
      await expect(upgrade).toHaveAttribute('href', 'http://198.51.100.3:8123/config/updates')
      await expect(upgrade).toBeVisible()
      await captureView('ha-core-update')
      await panel.getByRole('button', { name: '返回异常' }).click()
      const pve = events.filter({ hasText: 'proxmox-ve.capacity' })
      await expect(pve.locator('.nw-ha-update')).toHaveCount(0)
      await pve.getByRole('button', { name: /异常证据/ }).click()
      await expect(pve.locator('.nw-event-evidence')).toContainText('达到告警阈值')
      await pve.getByRole('button', { name: /复查 主站 PVE/ }).click()
      await expect(report).toContainText('手动巡检 #9002')
      await expect(report).toContainText('#7001 警告 → 本次')
      await expect(report).toContainText('容量检查 · 仍有警告')
      await expect(report).toContainText('proxmox-ve.capacity')
      await expect(pve).toContainText('#9002')
      await expect(pve.locator('.nw-event-evidence')).toHaveCount(0)
      for (const area of [panel.locator('.nw-events-panel'), report]) {
        assert.ok(await area.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), '异常和复查结果不能横向溢出')
      }
      await page.screenshot({ path: path.join(evidenceDir, `${mobile ? 'mobile' : 'desktop'}-inspection-review.png`) })
      await report.getByRole('button', { name: '回放本次' }).click()
      await expect(panel.locator('.nw-replay-head')).toContainText('回放 #9002')
      await expect(panel.locator('.nw-time-grid .nw-topology')).toBeVisible()
      await expect(report).toHaveCount(0)
      await panel.getByRole('button', { name: '退出回放' }).click()
      await navigate('设备')
      await panel.locator('.nw-node-row').filter({ hasText: '主站 OpenWrt' }).click()
      await panel.locator('.nw-detail-results').waitFor()
      const deviceIndex = panel.getByRole('complementary', { name: '切换设备' })
      if (mobile) await expect(deviceIndex).toBeHidden()
      else {
        await expect(deviceIndex).toBeVisible()
        const indexBounds = await deviceIndex.boundingBox()
        const detailBounds = await panel.locator('.nw-detail-body').boundingBox()
        assert.ok(indexBounds.x + indexBounds.width <= detailBounds.x + 1, '设备索引和详情必须并排且不重叠')
        const indexRow = deviceIndex.locator('.nw-node-row').first()
        assert.ok((await indexRow.boundingBox()).height <= 40, '左侧设备行应压缩到 40px 以内')
        await expect(indexRow.locator('.nw-list-copy small')).toBeVisible()
        await expect(indexRow.locator('.mantine-Badge-root')).toBeVisible()
        const secondName = await deviceIndex.locator('.nw-list-copy strong').nth(1).innerText()
        await deviceIndex.locator('.nw-node-row').nth(1).click()
        await expect(panel.locator('.nw-detail-head h2')).toHaveText(secondName)
        await deviceIndex.locator('.nw-node-row').first().click()
        await panel.locator('.nw-detail-results').waitFor()
      }
      assert.equal(await panel.locator('[role="dialog"]').count(), 0, '节点详情在主区内展示')
      assert.ok(await panel.getByText('run #7001', { exact: true }).count())
      const checks = panel.locator('.nw-detail-results .nw-check')
      const firstCheck = await checks.first().boundingBox()
      const lastCheck = await checks.last().boundingBox()
      assert.ok(firstCheck.height <= 34, '短检查项默认应使用单行布局')
      assert.ok(lastCheck.y + lastCheck.height <= viewport.height, '六条检查项应能在首屏完整显示')
      await expect(checks.first().locator('code')).toBeHidden()
      await checks.first().locator('summary').click()
      await expect(checks.first().locator('code')).toBeVisible()
      await checks.first().locator('summary').press('Enter')
      await expect(checks.first().locator('code')).toBeHidden()
      assert.ok(await panel.locator('.nw-detail-body').evaluate((element) => element.scrollWidth <= element.clientWidth + 1), '详情中的长说明不能造成横向溢出')
      const mapping = panel.locator('.nw-observability-card')
      await expect(mapping.locator('.nw-observability-sources')).toBeHidden()
      await mapping.locator('summary').click()
      await expect(mapping.locator('.nw-observability-sources')).toBeVisible()
      await expect(mapping.getByText('未登记 Prometheus/Loki selector；不会按地址自动猜测。', { exact: true })).toBeVisible()
      await mapping.locator('summary').press('Enter')
      await expect(mapping.locator('.nw-observability-sources')).toBeHidden()
      await page.screenshot({ path: path.join(evidenceDir, `${mobile ? 'mobile' : 'desktop'}-native-node.png`) })
      await page.reload()
      await waitForShell(page)
      await reopenPanel(page)
      await panel.locator('.nw-detail-results').waitFor()
      await panel.getByRole('button', { name: '返回对话', exact: true }).click()
      await expect(panel).toHaveCount(0)
      // 面板先卸载，宿主随后挂载会话输入区。等返回流程完成后再测试发起分析。
      await expect(page.locator('[contenteditable="true"]:visible').first()).toBeEditable({ timeout: 15000 })
      await reopenPanel(page)
      await panel.locator('.nw-detail-results').waitFor()
      await panel.getByRole('button', { name: '在对话中分析', exact: true }).click()
      await expect(panel).toHaveCount(0, { timeout: 15000 })
      await expect(page.locator('[contenteditable="true"]:visible').first()).toContainText('runId', { timeout: 15000 })
      await expect(page.locator('[contenteditable="true"]:visible').first()).toContainText('仅执行只读检查')
      await reopenPanel(page)
      await panel.getByRole('button', { name: '返回设备', exact: true }).click()
      await panel.locator('.nw-node-row').first().waitFor()
      await navigate('拓扑')
      await panel.locator('.nw-node').first().waitFor()
      assert.equal(await panel.locator('.nw-node').count(), 9)
      const topology = panel.locator('.nw-topology')
      const canvas = topology.locator('.react-flow__pane')
      const links = topology.locator('.nw-connections')
      const siteNav = topology.getByRole('group', { name: '定位站点' })
      const selectedSite = siteNav.getByRole('button', { name: mobile ? /主站/ : /全网/ })
      await expect(selectedSite).toHaveAttribute('aria-pressed', 'true')
      if (mobile) await page.waitForTimeout(350)
      await page.screenshot({ path: path.join(evidenceDir, `${mobile ? 'mobile' : 'desktop'}-native-topology.png`) })
      const toggle = topology.getByRole('button', { name: '链路标签' })
      const tunnel = topology.locator('.tlabel.edge-wireguard')
      await expect(tunnel).toHaveText('WireGuard')
      await expect(tunnel).toBeInViewport({ ratio: 1 })
      await expect(topology.locator('.tedge-port')).toHaveCount(2 * Number(await topology.getAttribute('data-edge-count')))
      const flowViewport = topology.locator('.react-flow__viewport')
      const transform = await flowViewport.getAttribute('style')
      await toggle.click()
      await expect(toggle).toHaveAttribute('aria-pressed', 'false')
      await expect(topology.locator('.tlabel:visible')).toHaveCount(0)
      await assertEdgePaint(topology)
      await toggle.press('Space')
      await expect(toggle).toHaveAttribute('aria-pressed', 'true')
      await expect(tunnel).toBeVisible()
      await expect(flowViewport).toHaveAttribute('style', transform)
      await topology.getByRole('button', { name: '图例' }).click()
      await expect(topology.locator('.nw-topo-popover')).toContainText('配置容量')
      await topology.getByRole('button', { name: '关闭面板' }).click()
      await siteNav.getByRole('button', { name: /异地站/ }).click()
      const router = topology.locator('[data-id="demo-router-edge"] .nw-node')
      await router.click()
      await expect(links).toContainText('异地 OpenWrt')
      await expect(links).toContainText('WireGuard')
      await expect(router).toHaveAttribute('aria-pressed', 'true')
      await links.getByRole('button', { name: /主站 OpenWrt/ }).click()
      await expect(links.locator('header')).toContainText('主站 OpenWrt')
      await canvas.click({ position: { x: 6, y: 6 } })
      await expect(links).toHaveCount(0)
      await expect(topology).toBeVisible()
      const locate = topology.getByRole('searchbox', { name: '定位设备或地址' })
      await locate.fill('198.51.100.3')
      await locate.press('Enter')
      await expect(links.locator('header')).toContainText('异地 Home Assistant')
      await expect(links.locator('header')).toContainText('过期')
      await links.getByRole('button', { name: /宿主机.*异地 PVE/ }).click()
      await expect(links.locator('header')).toContainText('异地 PVE')
      await page.waitForFunction(() => {
        const map = document.querySelector('.nw-flow-canvas')?.getBoundingClientRect()
        const node = document.querySelector('.react-flow__node[data-id="demo-pve-edge"]')?.getBoundingClientRect()
        const router = document.querySelector('.react-flow__node[data-id="demo-router-edge"]')?.getBoundingClientRect()
        const guests = document.querySelectorAll('.react-flow__node:is([data-id="demo-k3s"], [data-id="demo-hass"])')
        return guests.length === 2 && [...guests].every((guest) => getComputedStyle(guest).opacity === '1') &&
          node && map && router && router.top >= map.top && node.bottom <= map.bottom &&
          Math.abs(node.left + node.width / 2 - map.left - map.width / 2) < 3
      })
      await page.screenshot({ path: path.join(evidenceDir, `${mobile ? 'mobile' : 'desktop'}-native-topology-focus.png`) })
      await links.getByRole('button', { name: '设备详情' }).click()
      await expect(panel.locator('.nw-detail-head h2')).toHaveText('异地 PVE')
      await panel.getByRole('button', { name: '返回拓扑' }).click()
      await expect(links.locator('header')).toContainText('异地 PVE')
      await topology.getByRole('button', { name: '取消选中设备' }).click()
      await topology.locator('[data-id="demo-router-main"] .nw-node').press('Enter')
      await expect(links.locator('header')).toContainText('主站 OpenWrt')
      await links.getByRole('button', { name: '设备详情' }).click()
      await panel.getByRole('button', { name: '返回拓扑' }).click()
      await expect(links.locator('header')).toContainText('主站 OpenWrt')
      if (!mobile) await page.setViewportSize({ width: 1280, height: 820 })
      await navigate('硬盘')
      const diskRows = panel.locator('.nw-disk-row')
      const disk = panel.locator('.nw-disk-detail')
      const temperature = disk.getByRole('img', { name: /温度历史/ })
      await diskRows.first().click()
      await expect(disk.locator('h2')).toHaveText('PVE System')
      await expect(disk.locator('.nw-workload-grid')).toContainText('介质错误')
      await expect(disk.locator('.nw-workload-grid')).toContainText('寿命已用')
      await expect(disk.locator('.nw-disk-facts')).toContainText('807')
      await assertVisibleChart(temperature)
      if (!mobile) {
        const width = (await panel.boundingBox()).width
        assert.ok(width >= 900 && width <= 1100, '须覆盖 DSH 侧栏展开时的中等宽度')
      }
      await page.screenshot({ path: path.join(evidenceDir, `${mobile ? 'mobile' : 'desktop'}-native-storage.png`) })
      const duration = panel.locator('.nw-storage-controls')
      await disk.locator('.nw-disk-detail-body').evaluate(el => { el.scrollTop = el.scrollHeight })
      await expect(disk.locator('.nw-smart-point')).toHaveCount(0)
      for (const [range, count, earliest] of [['30 天', 2, '2026/7/31'], ['1 年', 7, '2026/6/1']]) {
        await duration.getByText(range, { exact: true }).click()
        await expect(disk.locator('h2')).toHaveText('PVE System')
        await expect(disk.locator('.nw-smart-point')).toHaveCount(count)
        await expect(disk.locator('.nw-storage-temperature')).toContainText(`SMART ${count} 点 · 汇总 27 点`)
        await expect(disk.locator('.nw-chart-axis')).toContainText(earliest)
        await assertVisibleChart(temperature)
        await temperature.click({ position: { x: 1, y: 35 } })
        await expect(disk.locator('.nw-chart-readout')).toContainText(earliest)
      }
      await page.screenshot({ path: path.join(evidenceDir, `${mobile ? 'mobile' : 'desktop'}-storage-year.png`) })
      await duration.getByText('7 天', { exact: true }).click()
      await expect(disk.locator('.nw-smart-point')).toHaveCount(0)
      await expect(disk.locator('.nw-storage-temperature')).toContainText('温度汇总 · 27 点')
      await duration.getByRole('button', { name: '刷新' }).click()
      await expect(disk.locator('.nw-workload-grid')).toContainText('读取单元')
      if (mobile) {
        await expect(panel.locator('.nw-disk-panel')).toBeHidden()
        await panel.getByRole('button', { name: '返回硬盘列表' }).click()
        await expect(diskRows.first()).toBeFocused()
      }
      await diskRows.nth(1).click()
      await expect(disk.locator('h2')).toHaveText('NAS Bay 1')
      await expect(disk.locator('.nw-workload-grid')).toContainText('重映射扇区')
      await expect(disk.locator('.nw-workload-grid')).toContainText('CRC 错误')
      await expect(disk.locator('.nw-workload-grid')).not.toContainText('读取单元')
      await assertVisibleChart(temperature)
      if (!mobile) {
        await panel.getByRole('button', { name: '关闭硬盘详情' }).click()
        await expect(diskRows.nth(1)).toBeFocused()
        await page.setViewportSize(viewport)
      }
      await navigate('备份与同步')
      const services = panel.locator('.nw-protection-service-row')
      await panel.getByText('备份 3', { exact: true }).click()
      await expect(services).toHaveCount(3)
      await page.screenshot({ path: path.join(evidenceDir, `${mobile ? 'mobile' : 'desktop'}-native-backups.png`) })
      await panel.getByText('同步', { exact: true }).first().click()
      await expect(services).toHaveCount(2)
      await panel.getByText('备份 3', { exact: true }).click()
      await panel.getByRole('button', { name: /主站 PVE → PBS 详情/ }).click()
      await expect(panel.locator('.nw-backup-history')).toBeVisible()
      await panel.getByText(/Never verified：存在备份证据/).waitFor()
      assert.equal(await panel.locator('[role="dialog"]').count(), 0)
      await panel.getByRole('button', { name: '关闭保护任务详情' }).click()
      await navigate('硬盘')
      if (mobile) await expect(disk.locator('h2')).toHaveText('NAS Bay 1')
      await navigate('备份与同步')
      await expect(services).toHaveCount(3)
      await captureView('protection')
      await navigate('DNS')
      await panel.getByText('udp://192.0.2.1:5335', { exact: true }).first().waitFor()
      await expect(panel.locator('.nw-dns-compare-node')).toHaveCount(3)
      await captureView('dns')
      await panel.getByRole('button', { name: '查看 主站 OpenWrt 设备详情' }).click()
      await expect(panel.locator('.nw-detail-head h2')).toHaveText('主站 OpenWrt')
      await expect(panel.locator('.nw-detail-head')).not.toContainText('未声明组件')
      await panel.getByRole('button', { name: '返回DNS' }).click()
      await expect(panel.locator('.nw-dns-compare-node')).toHaveCount(3)
      await navigate('巡检')
      await states.getByRole('button', { name: /待处理/ }).click()
      await expect(events).toHaveCount(2)
      await switchView('巡检历史')
      await expect(panel.getByRole('button', { name: '回放 run #6981', exact: true })).toBeVisible()
      const trend = panel.locator('.nw-history-bar')
      await expect(trend.first()).toBeVisible()
      const times = await trend.locator('time').evaluateAll((items) => items.map((time) => Date.parse(time.dateTime)))
      assert.ok(times.length > 1 && times.every((time, index) => !index || time > times[index - 1]), '趋势从左至右按时间排列')
      const total = (await trend.locator('strong').allTextContents()).reduce((sum, count) => sum + Number(count), 0)
      assert.equal(total, 23, '按检查结果条数汇总，而非按巡检批次汇总')
      await captureView('history')
      await switchView('未恢复异常')
      await expect(states.getByRole('button', { name: /待处理/ })).toHaveAttribute('aria-pressed', 'true')
      await switchView('巡检历史')
      await panel.getByRole('button', { name: '回放 run #6981', exact: true }).click()
      await panel.getByRole('alert').filter({ hasText: 'DEMO 历史投影不可用' }).waitFor()
      assert.equal(await panel.locator('.nw-topology').count(), 0)
      await panel.getByRole('button', { name: '回放 run #6980', exact: true }).click()
      await panel.locator('.nw-topology').waitFor()
      await locate.fill('demo-pve-main')
      await locate.press('Enter')
      await expect(links).toContainText('主站 PVE')
      await expect(links.getByRole('button', { name: '设备详情' })).toHaveCount(0)
      await home()
      await panel.getByRole('button', { name: '全量只读巡检' }).click()
      await panel.getByText('执行完成', { exact: true }).waitFor({ timeout: 10000 })
      await expect(report).toContainText('返回 11 条结果')
      await expect(report).toContainText('警告 4')
      await report.locator('summary').click()
      await expect(report.locator('.nw-run-times')).toContainText('结束')
      await report.locator('summary').click()
      await page.emulateMedia({ colorScheme: 'dark' })
      await page.waitForFunction(() => document.querySelector('.nw-cockpit[data-nw-scheme="dark"]'))
      await page.waitForTimeout(350) // 等宿主主题过渡完成后再截图。
      await page.screenshot({ path: path.join(evidenceDir, `${mobile ? 'mobile' : 'desktop'}-native-dark.png`) })
      await panel.getByRole('button', { name: '关闭巡检提示' }).click()
      await expect(panel.locator('.nw-run-status')).toHaveCount(0)
      if (!mobile) {
        await page.getByRole('button', { name: 'Account menu' }).click()
        await page.getByRole('menuitem', { name: /Settings/ }).click()
        const dialog = page.getByRole('dialog')
        await dialog.getByRole('button', { name: 'NestWatch', exact: true }).click()
        await dialog.getByRole('button', { name: '刷新状态' }).click()
        await dialog.getByText('/demo/nestwatch', { exact: true }).waitFor()
        await dialog.getByText(/#7001 finished/).waitFor()
        await expect(dialog.getByText('下次定时巡检', { exact: true })).toBeVisible()
        await expect(dialog.locator('[title="2026-08-24T13:00:00.000Z"]')).toContainText('本地时间')
        await page.screenshot({ path: path.join(evidenceDir, 'native-settings.png') })
        await page.reload()
        await waitForShell(page)
        await page.getByRole('button', { name: 'Account menu' }).click()
        await page.getByRole('menuitem', { name: /Settings/ }).click()
        await page.getByRole('dialog').getByRole('button', { name: 'NestWatch', exact: true }).click()
        const settings = page.getByRole('dialog')
        await settings.getByText('NestWatch 采集引擎').waitFor()
        await settings.getByText('/demo/nestwatch', { exact: true }).waitFor()
        await settings.getByText('就绪（ready）', { exact: true }).waitFor()
      }
    }
    assert.deepEqual(errors, [], '浏览器不得出现未捕获异常')
  } catch (error) {
    await page.screenshot({ path: path.join(evidenceDir, 'native-failure.png') })
    console.error((await page.locator('body').innerText()).slice(-6000))
    throw error
  } finally { await context.close() }
}

// 非 DEMO：真实插件内引擎读取仓库 inventory 的真实投影（禁用调度，不接触设备）。
async function engineLive(browser) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  await installOnboardingAutoDismiss(context)
  const page = await context.newPage()
  try {
    // 引擎在宿主进程内异步启动：首帧可能读到“引擎未就绪”，重载后重试直到就绪。
    const deadline = Date.now() + 30_000
    for (;;) {
      await openPanel(page, false)
      try {
        // 页面骨架先于 inventory RPC 返回。等待数据行挂载后再检查错误和节点数量。
        await page.locator('.nw-cockpit:visible .nw-nodes-page .nw-node-row').first().waitFor({ timeout: 8000 })
        break
      } catch (error) {
        if (Date.now() > deadline) throw error
        await page.waitForTimeout(1000)
        await page.reload()
      }
    }
    const panel = page.locator('.nw-cockpit:visible')
    assert.equal(await page.locator('.nw-demo-badge').count(), 0)
    const globalErrors = await page.locator('.nw-global-error').allInnerTexts()
    assert.deepEqual(globalErrors, [], `引擎就绪时不得显示全局错误：${globalErrors.join(' | ')}`)
    assert.ok(await panel.locator('.nw-node-row').count() > 0, '真实 inventory 应渲染节点')
    await page.screenshot({ path: path.join(evidenceDir, 'native-engine-live.png') })

    await panel.locator('.nw-node-row').filter({ hasText: '主站 PVE' }).click()
    const modules = panel.getByRole('combobox', { name: '选择巡检模块' })
    await modules.selectOption('nut')
    await expect(modules).toHaveValue('nut')
    await panel.getByRole('button', { name: '在拓扑中定位' }).click()
    await expect(panel.locator('.nw-connections header')).toContainText('主站 PVE')
    await panel.getByRole('button', { name: '取消选中设备' }).click()
    const map = panel.locator('.nw-topology')
    await map.waitFor()
    // 水平 SVG 路径包围盒的高度为零，用实际路径数量核对布线。
    await expect(map.locator('.react-flow__edge path.line')).toHaveCount(Number(await map.getAttribute('data-edge-count')))
    await page.waitForFunction(() => {
      const canvas = document.querySelector('.nw-flow-canvas').getBoundingClientRect()
      const sites = document.querySelectorAll('.react-flow__node-siteGroup')
      return sites.length && [...sites].every((el) => {
        const rect = el.getBoundingClientRect()
        return rect.left >= canvas.left && rect.right <= canvas.right && rect.top >= canvas.top && rect.bottom <= canvas.bottom
      })
    })
    await assertEdgePaint(map)
    await page.screenshot({ path: path.join(evidenceDir, 'native-inventory-topology.png') })
    await map.getByRole('button', { name: '服务关系' }).click()
    await expect(map.locator('.nw-resource-graph')).toContainText('Scrutiny')
    await map.getByRole('button', { name: '关闭面板' }).click()
    await map.getByRole('searchbox').fill('lab-ap')
    await map.locator('.nw-search-options button').click()
    await expect(map.locator('.nw-connections header')).toContainText('TP-LINK')
    await expect(map.locator('.nw-connections header')).toContainText('主站 · 192.0.2.3')
    // 巡检配置：真实引擎下读取 workspace/inventory.yaml，未修改时保存按钮禁用。
    await panel.getByRole('navigation', { name: '巢巡内容' }).getByRole('button', { name: '巡检配置', exact: true }).click()
    await panel.locator('.nw-config-page').waitFor({ timeout: 15000 })
    const sections = panel.getByRole('navigation', { name: '配置分区' })
    // v3 没有单独的巡检绑定分区：巡检目标由节点与服务声明的组件推导。
    assert.equal(await sections.getByRole('button', { name: /巡检绑定/ }).count(), 0, '不应再有巡检绑定分区')
    await sections.getByRole('button', { name: /节点/ }).click()
    await panel.getByRole('heading', { name: '节点', exact: true }).waitFor({ timeout: 15000 })
    const firstNodeComponents = panel.getByRole('table', { name: '节点表单' }).getByLabel('节点 1 组件')
    await expect(firstNodeComponents).toBeVisible()
    // 示例清单第一个节点（主站 OpenWrt）声明 openwrt 组件。
    await expect(panel.getByRole('table', { name: '节点表单' }).locator('tbody > tr').first()).toContainText('openwrt')
    assert.equal(await panel.getByRole('button', { name: '保存配置' }).isDisabled(), true, '未修改时保存按钮应禁用')
    assert.deepEqual(await page.locator('.nw-global-error').allInnerTexts(), [], '配置页不应出现全局错误')
    await panel.locator('.nw-config-status').getByText('与当前生效配置一致', { exact: true }).waitFor()
    const meta = panel.locator('.nw-config-meta')
    await meta.locator('summary').click()
    await expect(meta.locator('dl')).toContainText('inventory.yaml')
    await meta.locator('summary').click()
    await page.screenshot({ path: path.join(evidenceDir, 'native-config.png') })

    const checkProviders = async (mobile) => {
      await sections.getByRole('button', { name: /保护任务/ }).click()
      const cloud = panel.locator('.nw-config-job').filter({ hasText: 'dsm-cloud' })
      await cloud.locator('summary').click()
      const database = cloud.getByLabel(/数据库路径$/)
      const original = await database.inputValue()
      assert.ok(original.startsWith('/'))
      await expect(cloud.getByLabel(/来源$/)).toHaveValue('lab-dsm')
      await expect(cloud.getByLabel(/覆盖对象 1 ID$/)).toHaveValue('1')
      await database.fill('relative')
      await expect(panel.locator('.nw-config-validation')).toContainText('params.database')
      await expect(panel.getByRole('button', { name: '保存配置' })).toBeDisabled()
      await database.fill('/volume1/lab.sqlite')
      await expect(panel.getByRole('button', { name: '保存配置' })).toBeEnabled()
      await database.fill(original)
      await expect(panel.locator('.nw-config-status')).toContainText('与当前生效配置一致')
      await page.screenshot({ path: path.join(evidenceDir, mobile ? 'mobile-provider.png' : 'provider.png') })
      assert.ok(await cloud.evaluate(el => el.scrollWidth <= el.clientWidth + 1))
      await panel.getByRole('button', { name: '新增保护任务', exact: true }).click()
      const job = panel.locator('.nw-config-job').last()
      await job.getByLabel(/Provider$/).click()
      await page.getByRole('option', { name: 'dsm-hyper', exact: true }).click()
      await expect(job.getByLabel(/计划任务编号$/)).toBeVisible()
      await expect(job.getByLabel(/文件夹路径/)).toBeVisible()
      await job.getByLabel(/来源$/).click()
      await page.getByRole('option', { name: 'lab-dsm', exact: true }).click()
      await job.getByRole('button', { name: /新增.*覆盖对象/ }).click()
      await job.getByLabel(/覆盖对象 1 ID$/).fill('7')
      await job.getByRole('button', { name: /删除第 .* 个保护任务/ }).click()
      await expect(panel.locator('.nw-config-status')).toContainText('与当前生效配置一致')
    }
    await checkProviders(false)

    await sections.getByRole('button', { name: /站点/ }).click()
    // 配置页表单增删：新增站点后删除，不保存。
    const siteTable = panel.getByRole('table', { name: '站点表单' })
    const siteRows = () => siteTable.locator('tbody > tr').count()
    const before = await siteRows()
    await panel.getByRole('button', { name: '新增站点', exact: true }).click()
    await siteTable.locator('tbody > tr').nth(before).waitFor()
    const nav = panel.getByRole('navigation', { name: '巢巡内容' })
    const configTab = nav.getByRole('button', { name: '巡检配置', exact: true })
    await expect(configTab).toContainText('草稿')
    await nav.getByRole('button', { name: '拓扑', exact: true }).click()
    await expect(panel.locator('.nw-topology')).toBeVisible()
    await expect(siteTable).toBeHidden()
    await configTab.click()
    await expect(siteTable.locator('tbody > tr')).toHaveCount(before + 1)
    await sections.getByRole('button', { name: /节点/ }).click()
    await expect(panel.getByRole('table', { name: '节点表单' })).toBeVisible()
    await sections.getByRole('button', { name: /站点/ }).click()
    assert.equal(await siteRows(), before + 1, '切换配置分区应保留未保存的新增站点')
    await panel.getByRole('button', { name: `删除第 ${before + 1} 个站点`, exact: true }).click()
    await siteTable.locator('tbody > tr').nth(before - 1).waitFor()
    assert.equal(await siteRows(), before, '删除后应恢复行数')

    // 高级 YAML 注入无效配置：应显示校验问题且保存禁用，重新读取后恢复。
    await panel.getByText('高级 YAML', { exact: true }).click()
    const yamlInput = panel.getByLabel('inventory.yaml 文本')
    await yamlInput.waitFor()
    const changed = (await yamlInput.inputValue()).replace('主站 OpenWrt', '主站 OpenWrt 草稿')
    await yamlInput.fill(changed)
    const save = panel.getByRole('button', { name: '保存配置' })
    await expect(save).toBeEnabled()
    await yamlInput.fill('schemaVersion: 3\nsites: []\n')
    assert.equal(await save.isDisabled(), true, '输入变化时立即撤销旧的校验结果')
    await panel.getByText(/校验问题/).first().waitFor()
    assert.equal(await panel.getByRole('button', { name: '保存配置' }).isDisabled(), true, '无效配置时保存必须禁用')
    await page.screenshot({ path: path.join(evidenceDir, 'native-config-invalid.png') })
    await panel.getByText('表单', { exact: true }).click()
    const acceptDialog = (dialog) => dialog.accept()
    page.on('dialog', acceptDialog)
    try {
      await panel.getByRole('button', { name: '重新读取' }).click()
      await panel.locator('.nw-config-status').getByText('与当前生效配置一致', { exact: true }).waitFor({ timeout: 20000 })
    } finally {
      page.off('dialog', acceptDialog)
    }
    assert.equal(await panel.getByRole('button', { name: '保存配置' }).isDisabled(), true)
    await expect(configTab).not.toContainText('草稿')
    await page.setViewportSize({ width: 390, height: 844 })
    // 带组件选择的节点与服务表在手机上都不能横向裁切字段。
    for (const [section, table] of [[/节点/, '节点表单'], [/服务/, '服务表单']]) {
      await sections.getByRole('button', { name: section }).click()
      await expect(panel.getByRole('table', { name: table })).toBeVisible()
      await page.waitForTimeout(350)
      assert.ok(await panel.locator('.nw-config-table-wrap').evaluate((el) => el.scrollWidth <= el.clientWidth + 1), `手机${table}不能横向裁切字段`)
    }
    await meta.locator('summary').click()
    await expect(meta.locator('dl')).toBeVisible()
    await meta.locator('summary').click()
    await page.screenshot({ path: path.join(evidenceDir, 'mobile-native-config.png') })
    await checkProviders(true)
    await panel.getByText('高级 YAML', { exact: true }).click()
    await yamlInput.fill(changed)
    await nav.getByRole('button', { name: '设备', exact: true }).click()
    await expect(panel.locator('.nw-nodes-page')).toBeVisible()
    await nav.getByRole('combobox', { name: '更多页面' }).selectOption({ label: '巡检配置 · 草稿' })
    await expect(yamlInput).toHaveValue(changed)
    await expect(save).toBeEnabled()
  } finally { await context.close() }
}

let server
let browser
try {
  browser = await chromium.launch({ executablePath: chromePath, headless: true })
  if (!process.argv.includes('--native')) {
    await verifyToolCards(browser, evidenceDir)
    await verifyStorage(browser, evidenceDir)
    await verifyInventoryTopology(browser, evidenceDir, [assertEdgesAvoidNodes, assertNoSharedEdgeSegments, assertEdgeLabelsLayered, assertEdgeLabelsAvoidOtherEdges])
  }
  for (const scenario of ['default', 'p0-boundaries']) {
    server = startServer({ NESTWATCH_UI_DEMO: '1', NESTWATCH_UI_DEMO_SCENARIO: scenario })
    await waitForServer(server)
    await nativePanels(browser, { width: 1440, height: 900 }, scenario)
    await nativePanels(browser, { width: 390, height: 844 }, scenario)
    await stopServer(server)
    server = undefined
  }
  server = startServer()
  await waitForServer(server)
  await engineLive(browser)
  console.log(`Native DSH browser acceptance OK: ${evidenceDir}`)
} finally {
  await browser?.close()
  await stopServer(server)
  await command(['run', 'build'])
}
