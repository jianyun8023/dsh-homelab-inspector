import { build } from 'esbuild'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import YAML from 'yaml'
import { topologyScenarios } from './fixtures/topology-scenarios.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// Exercise the actual component against the committed example inventory, without a
// Collector or simulated health values. No fixture can hide newly added edges.
export async function verifyInventoryTopology(browser, evidenceDir, checks) {
  const raw = YAML.parse(fs.readFileSync(path.resolve(root, '../../../inventory.example.yaml'), 'utf8'))
  const inventory = { sites: raw.sites, nodes: raw.nodes, edges: raw.edges, checks: raw.checks }
  const bundle = await build({
    alias: { react: path.dirname(createRequire(import.meta.resolve('react-dom')).resolve('react/package.json')) },
    stdin: { contents: `
      import * as React from 'react'
      import { createRoot } from 'react-dom/client'
      import { Topology } from './src/client/components/Topology.jsx'
      import styles from './src/client/styles.css'
      import flowStyles from '@xyflow/react/dist/style.css'
      const style = document.createElement('style')
      style.textContent = flowStyles + styles + '.nw-cockpit{position:relative;height:100vh;width:100%;padding:0}.nw-topology{height:100vh!important;min-height:0!important}body{margin:0}'
      document.head.append(style)
      createRoot(document.getElementById('root')).render(<div className="nw-cockpit" data-nw-scheme="light"><Topology inventory={window.topologyInventory} /></div>)
    `, resolveDir: root, loader: 'jsx' },
    bundle: true, write: false, format: 'iife', platform: 'browser', loader: { '.css': 'text' },
  })
  const cases = [{ id: 'inventory', inventory }, ...topologyScenarios].filter((item) => !process.env.NESTWATCH_TOPOLOGY_CASE || item.id === process.env.NESTWATCH_TOPOLOGY_CASE)
  const failures = []
  for (const sample of cases) for (const viewport of [{ width: 1626, height: 1100 }, { width: 390, height: 844 }]) {
    const context = await browser.newContext({ viewport, isMobile: viewport.width < 760, hasTouch: viewport.width < 760 })
    try {
      const page = await context.newPage()
      const errors = []
      page.on('pageerror', (error) => errors.push(error.message))
      await page.setContent('<meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div>')
      await page.evaluate((inventory) => { window.topologyInventory = inventory }, sample.inventory)
      await page.addScriptTag({ content: bundle.outputFiles[0].text })
      // 移动端宿主会限制正文中媒体的宽度，React Flow 的绝对定位连线层不能被压扁。
      await page.addStyleTag({ content: '.nw-cockpit :is(img, video, canvas, svg) { max-width: 100% }' })
      const topology = page.locator('.nw-topology')
      const count = sample.inventory.edges.filter((edge) => edge.kind !== 'virtual').length
      const labelCount = sample.inventory.edges.filter((edge) => edge.kind !== 'virtual' && (edge.label || edge.kind === 'wireguard')).length
      await page.waitForFunction((count) => document.querySelector('.nw-topology-error') || document.querySelectorAll('.react-flow__edge path.line').length === count, count)
      if (sample.expectError) {
        await topology.getByRole('alert').waitFor({ state: 'visible' })
        if (await topology.locator('.nw-node').count() !== 1 || await topology.locator('path.line').count()) throw new Error('失败场景丢失设备或绘制了虚构连线')
        await page.screenshot({ path: path.join(evidenceDir, `${sample.id}-topology-${viewport.width < 760 ? 'mobile' : 'desktop'}.png`) })
        console.log(`Topology ${sample.id} ${viewport.width}px: expected layout error OK`)
        continue
      }
      if (await topology.locator('.nw-topology-error').count()) throw new Error('完整拓扑无法完成布线')
      if (await topology.locator('.nw-node').count() !== sample.inventory.nodes.length) throw new Error('拓扑节点丢失')
      if (await topology.locator('.tlabel').count() !== labelCount) throw new Error('拓扑连线标签丢失')
      if (viewport.width < 760) {
        // 路径挂载时 React Flow 可能还在测量节点。等首站居中后再检查最终触控范围。
        await page.waitForFunction(() => {
          const site = document.querySelector('.react-flow__node-siteGroup')?.getBoundingClientRect()
          const canvas = document.querySelector('.nw-flow-canvas').getBoundingClientRect()
          return site && Math.abs(site.x + site.width / 2 - canvas.x - canvas.width / 2) < 2
        }, null, { timeout: 5000 })
        const heights = await topology.locator('.nw-node').evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().height))
        if (heights.some((height) => height < 44)) throw new Error(`手机拓扑节点触控高度不足 44px，最小 ${Math.min(...heights)}px`)
      }
      await page.getByRole('button', { name: '复位视图' }).click()
      await page.screenshot({ path: path.join(evidenceDir, `${sample.id}-topology-${viewport.width < 760 ? 'mobile' : 'desktop'}.png`) })
      if (sample.id === 'inventory') await assertEdgePaint(topology)
      for (const check of checks) if (check !== assertEdgeLabelsLayered || labelCount) await check(topology)
      await assertLabelsAvoidCardsAndLabels(topology)
      const paths = await topology.locator('path.line').evaluateAll((paths) => paths.map((path) => path.getAttribute('d')))
      const transform = await topology.locator('.react-flow__viewport').getAttribute('style')
      const canvas = await topology.locator('.nw-flow-canvas').boundingBox()
      await page.mouse.move(canvas.x + 12, canvas.y + 12)
      await page.mouse.down()
      await page.mouse.move(canvas.x + 60, canvas.y + 36, { steps: 5 })
      await page.mouse.up()
      if (await topology.locator('.react-flow__viewport').getAttribute('style') === transform) throw new Error('拓扑未响应拖拽平移')
      await page.getByRole('button', { name: '放大拓扑' }).click()
      await page.getByRole('button', { name: '缩小拓扑' }).click()
      for (const check of checks) if (check !== assertEdgeLabelsLayered || labelCount) await check(topology)
      const after = await topology.locator('path.line').evaluateAll((paths) => paths.map((path) => path.getAttribute('d')))
      if (JSON.stringify(paths) !== JSON.stringify(after)) throw new Error('缩放改变了拓扑线路')
      console.log(`Topology ${sample.id} ${viewport.width}px: ${sample.inventory.nodes.length} nodes / ${count} edges OK`)
      if (errors.length) throw new Error(`完整拓扑浏览器异常：${errors.join('; ')}`)
    } catch (error) {
      failures.push(`${sample.id} ${viewport.width}px: ${error.message}`)
    } finally {
      await context.close()
    }
  }
  if (failures.length) throw new Error(failures.join('\n'))
}

// 水平线或垂直线本身可能没有高度或宽度，检查其 SVG 画布，再单独隐藏线条比对绘制结果。
export async function assertEdgePaint(topology) {
  const collapsed = await topology.locator('.react-flow__edge path.line').evaluateAll((lines) =>
    lines.filter((line) => {
      const rect = line.ownerSVGElement.getBoundingClientRect()
      return !rect.width || !rect.height
    }).length)
  if (collapsed) throw new Error(`拓扑有 ${collapsed} 条连线的 SVG 画布尺寸为零`)
  const canvas = topology.locator('.nw-flow-canvas')
  const visible = await canvas.screenshot({ animations: 'disabled' })
  const hidden = await canvas.screenshot({ animations: 'disabled', style: '.tedge path.line { visibility: hidden !important }' })
  if (visible.equals(hidden)) throw new Error('隐藏拓扑连线前后画面相同，路径未绘制')
}

export async function assertNoSharedEdgeSegments(topology) {
  const overlaps = await topology.locator('.react-flow__edge path.line, .react-flow__edge path.label-leader').evaluateAll((paths) => {
    // Extract straight portions of the final SVG. Q corners are excluded;
    // perpendicular point crossings are not shared segments.
    const runs = paths.map((path) => {
      const segments = []
      let previous
      for (const command of path.getAttribute('d').match(/[MLQ][^MLQ]*/gi) || []) {
        const values = command.slice(1).match(/-?\d*\.?\d+(?:e[-+]?\d+)?/gi).map(Number)
        const point = { x: values.at(-2), y: values.at(-1) }
        if (command[0].toUpperCase() === 'L') segments.push({ a: previous, b: point })
        previous = point
      }
      return { id: path.closest('.react-flow__edge').dataset.id, segments }
    })
    const hits = []
    for (let i = 0; i < runs.length; i++) for (let j = i + 1; j < runs.length; j++) {
      if (runs[i].id === runs[j].id) continue
      let shared = 0
      for (const { a: p, b: q } of runs[i].segments) for (const { a: r, b: s } of runs[j].segments) {
        const vertical = Math.abs(p.x - q.x) < 0.01 && Math.abs(r.x - s.x) < 0.01 && Math.abs(p.x - r.x) < 3
        const horizontal = Math.abs(p.y - q.y) < 0.01 && Math.abs(r.y - s.y) < 0.01 && Math.abs(p.y - r.y) < 3
        if (vertical) shared += Math.max(0, Math.min(Math.max(p.y, q.y), Math.max(r.y, s.y)) - Math.max(Math.min(p.y, q.y), Math.min(r.y, s.y)))
        if (horizontal) shared += Math.max(0, Math.min(Math.max(p.x, q.x), Math.max(r.x, s.x)) - Math.max(Math.min(p.x, q.x), Math.min(r.x, s.x)))
      }
      if (shared > 6) hits.push({ a: runs[i].id, b: runs[j].id, shared })
    }
    return hits
  })
  if (overlaps.length) throw new Error(`拓扑连线共线重叠：${JSON.stringify(overlaps)}`)
}

export async function assertEdgesAvoidNodes(topology) {
  const violations = await topology.locator('.react-flow__edge').evaluateAll((edges) => {
    const nodes = [...document.querySelectorAll('.react-flow__node:not(.react-flow__node-siteGroup)')].map((node) => ({
      id: node.getAttribute('data-id'),
      rect: (node.querySelector('.tchassis-host') || node).getBoundingClientRect(),
    }))
    const pointInside = (rect, point) => point.x > rect.left + 2 && point.x < rect.right - 2 && point.y > rect.top + 2 && point.y < rect.bottom - 2
    const violations = []
    for (const edge of edges) {
      const match = edge.getAttribute('aria-label')?.match(/^Edge from (.+) to (.+)$/)
      const endpointIds = new Set(match ? match.slice(1) : [])
      for (const path of edge.querySelectorAll('path.line, path.label-leader')) {
        const matrix = path.getScreenCTM()
        if (!matrix) continue
        const length = path.getTotalLength()
        for (let offset = 0; offset <= length; offset += 2) {
          const local = path.getPointAtLength(offset)
          const point = new DOMPoint(local.x, local.y).matrixTransform(matrix)
          const hit = nodes.find((node) => !endpointIds.has(node.id) && pointInside(node.rect, point))
          if (hit) {
            violations.push({ edge: edge.getAttribute('data-id'), node: hit.id })
            break
          }
        }
      }
    }
    return violations
  })
  if (violations.length) throw new Error(`拓扑连线穿过节点卡片：${JSON.stringify(violations)}`)
}

export async function assertEdgeLabelsLayered(topology) {
  const labels = topology.locator('.react-flow__edgelabel-renderer .tlabel')
  const labelCount = await labels.count()
  const labelledEdgeCount = await topology.locator('.react-flow__edge .tedge .line').count()
  if (!labelCount || labelCount > labelledEdgeCount) {
    throw new Error(`拓扑标签未进入顶层标签层：${labelCount}/${labelledEdgeCount}`)
  }
  const layering = await labels.first().evaluate((label) => ({
    position: getComputedStyle(label).position,
    zIndex: getComputedStyle(label).zIndex,
    background: getComputedStyle(label).backgroundColor,
  }))
  if (layering.position !== 'absolute' || layering.zIndex === 'auto' || layering.background === 'rgba(0, 0, 0, 0)') {
    throw new Error(`拓扑标签缺少不透明顶层样式：${JSON.stringify(layering)}`)
  }
}

export async function assertLabelsAvoidCardsAndLabels(topology) {
  const hits = await topology.evaluate((root) => {
    const labels = [...root.querySelectorAll('.tlabel')].map((node) => ({ id: node.dataset.edgeId, rect: node.getBoundingClientRect() }))
    const cards = [...root.querySelectorAll('.tnode-card, .tchassis-host')].map((node) => ({ id: node.closest('.react-flow__node').dataset.id, rect: node.getBoundingClientRect() }))
    const overlaps = (a, b) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1
    return labels.flatMap((label, i) => [...cards, ...labels.slice(i + 1)].filter((other) => overlaps(label.rect, other.rect)).map((other) => ({ label: label.id, other: other.id })))
  })
  if (hits.length) throw new Error(`拓扑标签遮挡卡片或其他标签：${JSON.stringify(hits)}`)
}

export async function assertEdgeLabelsAvoidOtherEdges(topology) {
  const deadline = Date.now() + 5_000
  let lastCollisions = []
  while (Date.now() < deadline) {
    const collisions = await topology.evaluate((root) => {
      const inside = (rect, point) => point.x > rect.left + 2 && point.x < rect.right - 2 && point.y > rect.top + 2 && point.y < rect.bottom - 2
      const labels = [...root.querySelectorAll('.react-flow__edgelabel-renderer .tlabel[data-edge-id]')].map((label) => ({
        id: label.getAttribute('data-edge-id'),
        rect: label.getBoundingClientRect(),
      }))
      const edges = [...root.querySelectorAll('.react-flow__edge')].flatMap((edge) => [...edge.querySelectorAll('path.line, path.label-leader')].map((path) => ({
        id: edge.getAttribute('data-id'),
        path,
      })))
      const hits = []
      for (const label of labels) {
        for (const edge of edges) {
          if (edge.id === label.id) continue
          const matrix = edge.path.getScreenCTM()
          if (!matrix) continue
          const length = edge.path.getTotalLength()
          for (let offset = 0; offset <= length; offset += 2) {
            const local = edge.path.getPointAtLength(offset)
            const point = new DOMPoint(local.x, local.y).matrixTransform(matrix)
            if (inside(label.rect, point)) {
              hits.push({ label: label.id, edge: edge.id })
              break
            }
          }
        }
      }
      return hits
    })
    if (!collisions.length) return
    lastCollisions = collisions
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`拓扑连线穿过其他连线标签区域：${JSON.stringify(lastCollisions)}`)
}


if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { chromium } = await import('@playwright/test')
  const evidenceDir = process.env.NESTWATCH_UI_EVIDENCE_DIR || '/tmp/nestwatch-ui-evidence'
  fs.mkdirSync(evidenceDir, { recursive: true })
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true })
  try {
    await verifyInventoryTopology(browser, evidenceDir, [assertEdgesAvoidNodes, assertNoSharedEdgeSegments, assertEdgeLabelsLayered, assertEdgeLabelsAvoidOtherEdges])
    console.log(`Inventory topology acceptance OK: ${evidenceDir}`)
  } finally {
    await browser.close()
  }
}
