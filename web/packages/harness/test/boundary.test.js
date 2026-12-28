import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

// 自主进化边界守护：UI Agent 只应迭代展示层。组件只能从 projection store
// 经 props 消费投影；RPC 白名单（homelab-api）、store 工厂与 Collector/契约层
// 不得进入组件依赖，任何网络访问必须经过 homelab-api。
const clientDir = new URL('../src/client/', import.meta.url)
const componentsDir = new URL('./components/', clientDir)

const ALLOWED_COMPONENT_IMPORTS = new Set([
  'react',
  'react-dom',
  '@mantine/core',
  '@mantine/hooks',
  '@tabler/icons-react',
  '@xyflow/react'
])

function listSources(dir) {
  return fs.readdirSync(dir)
    .filter((name) => name.endsWith('.js') || name.endsWith('.jsx'))
    .map((name) => new URL(name, dir))
}

test('展示组件只依赖声明的 UI 库与 client 内部展示模块', () => {
  const files = listSources(componentsDir)
  assert.ok(files.length > 0, '应存在展示组件')
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8')
    const specifiers = [...source.matchAll(/^import[\s\S]*?from '([^']+)'/gm)].map((match) => match[1])
    for (const specifier of specifiers) {
      if (specifier.startsWith('.')) {
        assert.doesNotMatch(specifier, /homelab-api|projection-store|collector-client|typert/,
          `${file.pathname}: 组件不得触碰 RPC 白名单、store 工厂或契约层 (${specifier})`)
      } else {
        assert.ok(ALLOWED_COMPONENT_IMPORTS.has(specifier), `${file.pathname}: 未声明的组件依赖 ${specifier}`)
      }
    }
  }
})

test('client 不绕过 homelab-api 直连网络或 Collector', () => {
  for (const file of [...listSources(clientDir), ...listSources(componentsDir)]) {
    if (file.pathname.endsWith('demo-fixture.js')) continue
    const source = fs.readFileSync(file, 'utf8')
    assert.doesNotMatch(source, /collector-client/, `${file.pathname}: 不得引用 collector-client`)
    if (file.pathname.endsWith('homelab-api.js')) continue
    assert.doesNotMatch(source, /\bfetch\(|new WebSocket|XMLHttpRequest/,
      `${file.pathname}: 网络访问必须经过 homelab-api 白名单`)
  }
})

test('客户端只能导入组件注册表的展示数据，注册表展示数据不依赖任何模块', () => {
  for (const name of ['components', 'relations']) {
    const registry = fs.readFileSync(new URL('../src/registry/' + name + '.js', import.meta.url), 'utf8')
    assert.doesNotMatch(registry, /^import\b/m, name + ' 必须是纯数据')
  }
  for (const file of [...listSources(clientDir), ...listSources(componentsDir)]) {
    const source = fs.readFileSync(file, 'utf8')
    for (const [, specifier] of source.matchAll(/^import[\s\S]*?from '([^']+)'/gm)) {
      if (!specifier.includes('registry/')) continue
      assert.match(specifier, /registry\/(components|relations)\.js$/, `${file.pathname}: 客户端不得导入 ${specifier}`)
    }
  }
})
