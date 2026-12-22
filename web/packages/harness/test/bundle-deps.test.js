import test from 'node:test'
import assert from 'node:assert/strict'
import { runtimeDependencies, HOST_PROVIDED } from '../scripts/bundle-deps.js'
import { wrapClientBundle } from '../scripts/bundle-wrapper.js'

test('bundle 运行时依赖包含 cordis/yaml/schemastery，排除宿主提供的 dsh', () => {
  const dependencies = runtimeDependencies({
    dependencies: {
      '@deepseek-ai/cordis': '~4.2.0',
      '@deepseek-ai/dsh': '0.3.0-rc.2',
      '@deepseek-ai/dsh-tools': '0.3.0-rc.2',
      '@deepseek-ai/schemastery': '~3.20.0',
      yaml: '2.9.0',
      zod: '4.4.3'
    }
  })
  assert.deepEqual(dependencies, {
    '@deepseek-ai/cordis': '~4.2.0',
    '@deepseek-ai/schemastery': '~3.20.0',
    yaml: '2.9.0',
    zod: '4.4.3'
  })
  assert.ok(!HOST_PROVIDED.includes('@deepseek-ai/cordis'))
})

test('client bundle 包装不改变产物内容（跨行模板字符串）', () => {
  const bundled = 'const a = `line1\nline2`;'
  assert.ok(wrapClientBundle(bundled).includes(bundled), '包装不能逐行加缩进')
})
