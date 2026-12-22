import { build } from 'esbuild'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// 直接使用生产组件与样式，复现真实汇总接口为空、SMART 详情有温度的情况。
export async function verifyStorage(browser, evidenceDir) {
  const bundle = await build({
    alias: { react: path.dirname(createRequire(import.meta.resolve('react-dom')).resolve('react/package.json')) },
    stdin: { contents: `
      import * as React from 'react'
      import { createRoot } from 'react-dom/client'
      import { MantineProvider } from '@mantine/core'
      import { StoragePage } from './src/client/components/Storage.jsx'
      import mantineStyles from '@mantine/core/styles.css'
      import styles from './src/client/styles.css'
      const style = document.createElement('style')
      style.textContent = mantineStyles + styles + 'html,body,#root{height:100%;margin:0}'
      document.head.append(style)
      const snapshots = [
        {date:'2026-08-20T00:00:00Z', temp:35},
        {date:'2026-09-04T00:00:00Z', temp:40},
        {date:'2026-09-09T07:00:00Z', temp:42}
      ]
      const disks = Array.from({length:15}, (_, index) => ({
        id:'disk-'+index, source:'smart-test', hostId:'fixture-host', deviceName:'nvme'+index,
        modelName:'Fixture NVMe '+index, capacity:1000000000000, protocol:'NVMe',
        deviceStatus:0, temp:42, powerOnHours:1000, collectedAt:'2026-09-09T07:00:00Z', temperatureHistory:[]
      }))
      let props = {
        storage:{generatedAt:'2026-09-09T08:00:00Z', disks}, duration:'week',
        onSelect:(selection) => update({selection, detail:selection && {...selection, snapshots}}),
        onDuration:(duration) => update({duration}), onRefresh:() => {}
      }
      const app = createRoot(document.getElementById('root'))
      function update(patch) {
        props = {...props, ...patch}
        app.render(<MantineProvider forceColorScheme="light"><div className="nw-cockpit" data-nw-scheme="light"><div className="nw-content"><StoragePage {...props} /></div></div></MantineProvider>)
      }
      window.updateStorage = update
      update({})
    `, resolveDir: root, loader: 'jsx' },
    bundle: true, write: false, format: 'iife', platform: 'browser', loader: { '.css': 'text' }
  })
  // 1280px 桌面展开 DSH 侧栏后主面板约 1000px，底部还可能显示巡检进度。
  for (const viewport of [{ width: 1000, height: 600 }, { width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    const mobile = viewport.width < 760
    const context = await browser.newContext({ viewport, isMobile: mobile, hasTouch: mobile })
    try {
      const page = await context.newPage()
      const errors = []
      page.on('pageerror', (error) => errors.push(error.message))
      await page.setContent('<meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div>')
      await page.addScriptTag({ content: bundle.outputFiles[0].text })
      await page.locator('.nw-disk-row').first().waitFor()
      if (!mobile) await page.getByText('选择一块磁盘', { exact: true }).waitFor()
      await page.locator('.nw-disk-row').first().click()
      const chart = page.getByRole('img', { name: '温度历史，最低 40°C，最高 42°C', exact: true })
      await chart.waitFor()
      await assertVisibleChart(chart)
      await page.getByText('Scrutiny SMART 历史 · 2 点', { exact: true }).waitFor()
      const value = page.locator('.nw-chart-readout b')
      if (mobile) await chart.tap({ position: { x: 12, y: 45 } })
      else await chart.press('ArrowLeft')
      if (await value.textContent() !== '40°C') throw new Error('温度图没有定位到起始采样')
      await chart.press('ArrowRight')
      if (await value.textContent() !== '42°C') throw new Error('温度图没有定位到最后采样')
      if (!mobile) {
        await assertDesktopStorageLayout(page)
        await page.setViewportSize({ width: 1440, height: 1100 })
        await assertDesktopStorageLayout(page)
        await page.setViewportSize(viewport)
      }
      await page.getByText('30 天', { exact: true }).click()
      await page.getByRole('img', { name: '温度历史，最低 35°C，最高 42°C', exact: true }).waitFor()
      await page.getByText('7 天', { exact: true }).click()
      await chart.waitFor()
      await assertVisibleChart(chart)
      const rect = await chart.boundingBox()
      if (!rect || rect.width < 100 || rect.height < 80 || rect.x < 0 || rect.x + rect.width > viewport.width + 1) throw new Error('温度图尺寸或手机可见区域不正确')
      await page.screenshot({ path: path.join(evidenceDir, `storage-smart-history-${mobile ? 'mobile' : viewport.width === 1000 ? 'medium' : 'desktop'}.png`) })

      // 空历史不能在详情请求仍在进行或失败时冒充“历史不足”。
      await page.evaluate(() => window.updateStorage({ detail: null, detailLoading: true }))
      await page.getByText('读取温度历史', { exact: true }).waitFor()
      if (await page.getByText('温度历史不足', { exact: true }).count()) throw new Error('温度加载状态被显示成数据不足')
      await page.evaluate(() => window.updateStorage({ detailLoading: false, detailError: 'fixture history unavailable' }))
      await page.locator('.nw-storage-temperature').getByRole('alert').waitFor()
      await page.evaluate(() => window.updateStorage({ detailError: null, detail: { source: 'smart-test', id: 'disk-0', snapshots: [] } }))
      await page.getByText('温度历史不足', { exact: true }).waitFor()
      if (!mobile) await assertDesktopStorageLayout(page)
      if (mobile) await page.getByRole('button', { name: '返回硬盘列表' }).click()
      const last = page.locator('.nw-disk-row').last()
      await last.click()
      await assertVisibleChart(chart)
      await page.getByRole('button', { name: mobile ? '返回硬盘列表' : '关闭硬盘详情' }).click()
      if (!await last.evaluate(el => el === document.activeElement && el.getBoundingClientRect().bottom <= innerHeight)) {
        throw new Error('关闭硬盘详情后没有返回选中的最后一行')
      }
      if (errors.length) throw new Error(`存储页浏览器异常：${errors.join('; ')}`)
      console.log(`Storage ${viewport.width}px: layout, scrolling, SMART temperature range and empty/error/loading states OK`)
    } finally {
      await context.close()
    }
  }
}

export async function assertVisibleChart(chart) {
  const visible = await chart.evaluate((element) => {
    const rect = element.getBoundingClientRect()
    return [rect.top + 3, rect.bottom - 3].every(y =>
      element.contains(document.elementFromPoint(rect.left + rect.width / 2, y)))
  })
  if (!visible) throw new Error('选择硬盘后温度曲线被裁切或留在列表下方')
}

async function assertDesktopStorageLayout(page) {
  const bounds = await page.locator('.nw-storage-page').evaluate((root) => {
    const rect = (selector) => root.querySelector(selector).getBoundingClientRect().toJSON()
    const viewport = root.querySelector('.nw-disk-scroll .mantine-ScrollArea-viewport')
    return { list: rect('.nw-disk-panel'), detail: rect('.nw-disk-detail'), note: rect('.nw-storage-note'), content: root.parentElement.getBoundingClientRect().toJSON(), scroll: viewport.getBoundingClientRect().toJSON(), scrollHeight: viewport.scrollHeight, clientHeight: viewport.clientHeight }
  })
  if (Math.abs(bounds.list.bottom - bounds.detail.bottom) > 2) throw new Error(`磁盘列表和详情底部没有对齐：${JSON.stringify(bounds)}`)
  if (bounds.list.bottom - bounds.scroll.bottom > 3) throw new Error(`磁盘滚动区域未填满面板：${JSON.stringify(bounds)}`)
  if (bounds.note.top - bounds.list.bottom > 20 || bounds.note.bottom > bounds.content.bottom || bounds.content.bottom - bounds.note.bottom > 45) throw new Error(`存储页底部留白或提示语超出视口：${JSON.stringify(bounds)}`)
  if (bounds.clientHeight < 150 || bounds.scrollHeight <= bounds.clientHeight) throw new Error('15 块磁盘未形成可滚动列表')
  const viewport = page.locator('.nw-disk-scroll .mantine-ScrollArea-viewport')
  await viewport.evaluate((element) => { element.scrollTop = element.scrollHeight })
  const last = await page.locator('.nw-disk-row').last().boundingBox()
  if (!last || last.y < bounds.scroll.top - 1 || last.y + last.height > bounds.scroll.bottom + 1) throw new Error('滚动到底部后最后一块磁盘仍被截断')
  await viewport.evaluate((element) => { element.scrollTop = 0 })
}
