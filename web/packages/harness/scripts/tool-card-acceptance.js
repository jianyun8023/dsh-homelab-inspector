import { build } from 'esbuild'
import assert from 'node:assert/strict'
import path from 'node:path'
import { createRequire } from 'node:module'

export async function verifyToolCards(browser, evidenceDir) {
  const bundle = await build({
    alias: { react: path.dirname(createRequire(import.meta.resolve('react-dom')).resolve('react/package.json')) },
    stdin: { contents: `
      import * as React from 'react'
      import { createRoot } from 'react-dom/client'
      import { ToolCard } from './src/client/components/ToolCard.jsx'
      import styles from './src/client/styles.css'
      const style = document.createElement('style'); style.textContent = styles; document.head.append(style)
      const record = { name: 'homelab_run_check', time: 1794816000000, call: { argsRaw: '{}' }, content: [{ type: 'text', text: JSON.stringify({ id: 42, position: 1, configVersion: 'fixture-v1' }) }] }
      function useDisclosure() { const [expanded, setExpanded] = React.useState(false); return { expanded, setExpanded } }
      function App() {
        const [props, setProps] = React.useState({ phase: 'result', block: record })
        window.updateCard = setProps
        return <ToolCard toolName={props.block.name || 'homelab_run_check'} {...props} useDisclosure={useDisclosure} onOpen={(page, target) => { window.openedResource = { page, target } }} />
      }
      createRoot(document.getElementById('root')).render(<App />)
    `, resolveDir: path.resolve(import.meta.dirname, '..'), loader: 'jsx' },
    bundle: true, write: false, format: 'iife', platform: 'browser', loader: { '.css': 'text' }
  })
  for (const width of [700, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 600 } })
    try {
      await page.setContent('<meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div>')
      await page.addScriptTag({ content: bundle.outputFiles[0].text })
      await page.getByText('已入队', { exact: true }).waitFor()
      await page.getByRole('button', { name: '原始证据' }).click()
      assert.match(await page.locator('pre').innerText(), /fixture-v1/)
      await page.getByRole('button', { name: '查看当前巡检历史' }).click()
      assert.deepEqual(await page.evaluate(() => window.openedResource), { page: 'time', target: undefined })
      await page.screenshot({ path: path.join(evidenceDir, `tool-card-${width}.png`) })
      await page.evaluate(() => window.updateCard({ phase: 'result', block: { name: 'homelab_metrics_read', time: 1794816000000, call: { argsRaw: '{"target":"test-node"}' }, content: [{ type: 'text', text: '{"complete":false,"truncated":true,"warnings":["数据缺口"]}' }] } }))
      await page.getByText('结果不完整：数据缺口').waitFor()
      await page.getByRole('button', { name: '查看当前节点' }).click()
      assert.deepEqual(await page.evaluate(() => window.openedResource), { page: 'node', target: 'test-node' })
      await page.evaluate(() => window.updateCard({ phase: 'result', block: { name: 'homelab_overview', time: 1794816000000, isError: true, content: [{ type: 'text', text: 'Collector unavailable' }] } }))
      await page.getByText('调用失败', { exact: true }).waitFor()
      assert.equal(await page.locator('.nw-tool-card').getAttribute('data-state'), 'error')
    } finally { await page.close() }
  }
}
