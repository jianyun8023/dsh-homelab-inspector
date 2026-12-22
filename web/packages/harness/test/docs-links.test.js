// 文档一致性：Markdown 里的相对链接必须指向仓库内真实存在的文件。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')

function markdownFiles() {
  const files = ['AGENTS.md', 'web/README.md']
  const docsDir = path.join(repoRoot, 'docs')
  for (const entry of fs.readdirSync(docsDir, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.md')) files.push(path.join('docs', entry.name))
  }
  return files.map((file) => path.join(repoRoot, file))
}

function relativeLinks(file) {
  const source = fs.readFileSync(file, 'utf8')
  const links = []
  for (const match of source.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) {
    const target = match[1]
    if (/^(https?:|mailto:|#)/.test(target)) continue
    const clean = target.split('#')[0]
    if (clean === '') continue
    links.push(clean)
  }
  return links
}

test('文档相对链接全部指向存在的文件', () => {
  const missing = []
  for (const file of markdownFiles()) {
    for (const link of relativeLinks(file)) {
      const resolved = path.resolve(path.dirname(file), decodeURIComponent(link))
      if (!fs.existsSync(resolved)) missing.push(`${path.relative(repoRoot, file)} -> ${link}`)
    }
  }
  assert.deepEqual(missing, [], `以下文档链接失效：\n${missing.join('\n')}`)
})
