import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { checkPackage } from '../scripts/check-package.js'

const manifest = {
  name: 'dsh-homelab-inspector',
  version: '1.2.3',
  repository: { type: 'git', url: 'git+https://github.com/example/dsh-homelab-inspector.git' },
  exports: { '.': { types: './lib/index.d.ts', default: './lib/index.js' } },
  dsh: { bundle: { patch: './cordis.bundle.yml' } },
  engines: { dsh: '>=0.4.0-rc.1' },
  peerDependencies: { '@deepseek-ai/dsh-tools': '>=0.4.0-rc.1' },
  dependencies: { yaml: '2.9.0' }
}

const files = {
  'lib/index.js': "import { parse } from 'yaml'\nimport { defineTool } from '@deepseek-ai/dsh-tools'\nexport * from './collector/engine.js'\nconst text = 'copy from \"elsewhere\"'\n",
  'lib/index.d.ts': 'export {}\n',
  'lib/collector/engine.js': 'export const engine = 1\n',
  'lib/client.js': "require('react')\n",
  'cordis.bundle.yml': '- insert: []\n',
  'resources/inventory.yaml': 'version: 3\n',
  'resources/check.sh': '#!/usr/bin/env bash\n',
  'scripts/tplink-collector.js': "import fs from 'node:fs'\n"
}

function fixture({ pkg = manifest, extra = {}, omit = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-check-package-'))
  for (const [file, content] of Object.entries({ ...files, ...extra })) {
    if (omit.includes(file)) continue
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
    fs.writeFileSync(path.join(root, file), content)
  }
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify(pkg))
  return root
}

test('完整的分发包没有问题；字符串里的 from 和浏览器 bundle 不当作导入', () => {
  assert.deepEqual(checkPackage(fixture()), [])
})

test('缺少导出目标、相对导入或运行时资源时报错', () => {
  const problems = checkPackage(fixture({ omit: ['lib/collector/engine.js', 'lib/index.d.ts', 'resources/check.sh'] }))
  assert.ok(problems.some((line) => line.includes('lib/collector/engine.js') && line.includes('lib/index.js 导入')))
  assert.ok(problems.some((line) => line.includes('lib/index.d.ts') && line.includes('exports')))
  assert.ok(problems.some((line) => line.includes('resources/check.sh')))
})

test('站点配置、未声明的裸导入与 dsh 包作为普通依赖时报错', () => {
  const pkg = { ...manifest, dependencies: { yaml: '2.9.0', '@deepseek-ai/dsh-web': '0.4.0-rc.1' } }
  const problems = checkPackage(fixture({
    pkg,
    extra: { 'resources/checks/openwrt/targets.conf': 'lab-router 192.0.2.1\n', 'lib/extra.js': "import x from 'left-pad'\n" }
  }))
  assert.ok(problems.some((line) => line.includes('targets.conf')))
  assert.ok(problems.some((line) => line.includes('left-pad')))
  assert.ok(problems.some((line) => line.includes('@deepseek-ai/dsh-web') && line.includes('peerDependency')))
})

test('private、固定的 engines.dsh 与缺少 repository 时不能发布', () => {
  const pkg = { ...manifest, private: true, engines: { dsh: '0.4.0-rc.1' } }
  delete pkg.repository
  const problems = checkPackage(fixture({ pkg }))
  assert.ok(problems.some((line) => line.includes('private')))
  assert.ok(problems.some((line) => line.includes('engines.dsh 0.4.0-rc.1')))
  assert.ok(problems.some((line) => line.includes('repository.url')))
})
