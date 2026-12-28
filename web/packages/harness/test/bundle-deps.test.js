import test from 'node:test'
import assert from 'node:assert/strict'
import { hostPeerDependencies, runtimeDependencies, HOST_PROVIDED } from '../scripts/bundle-deps.js'
import { wrapClientBundle } from '../scripts/bundle-wrapper.js'

const source = {
  engines: { dsh: '>=0.4.0-rc.1' },
  dependencies: {
    '@deepseek-ai/cordis': '~4.3.0',
    '@deepseek-ai/dsh': '0.4.0-rc.1',
    '@deepseek-ai/dsh-tools': '0.4.0-rc.1',
    '@deepseek-ai/schemastery': '~3.21.0',
    yaml: '2.9.0',
    zod: '4.4.3'
  }
}

test('bundle 运行时依赖包含 cordis/yaml/schemastery，排除宿主提供的 dsh', () => {
  assert.deepEqual(runtimeDependencies(source), {
    '@deepseek-ai/cordis': '~4.3.0',
    '@deepseek-ai/schemastery': '~3.21.0',
    yaml: '2.9.0',
    zod: '4.4.3'
  })
  assert.ok(!HOST_PROVIDED.includes('@deepseek-ai/cordis'))
})

test('宿主 dsh 包按 engines.dsh 范围声明为可选 peer，不固定开发所用版本', () => {
  assert.deepEqual(hostPeerDependencies(source), {
    peerDependencies: {
      '@deepseek-ai/dsh': '>=0.4.0-rc.1',
      '@deepseek-ai/dsh-tools': '>=0.4.0-rc.1'
    },
    peerDependenciesMeta: {
      '@deepseek-ai/dsh': { optional: true },
      '@deepseek-ai/dsh-tools': { optional: true }
    }
  })
  assert.throws(() => hostPeerDependencies({ ...source, engines: {} }), /engines\.dsh/)
})

test('client bundle 包装不改变产物内容（跨行模板字符串）', () => {
  const bundled = 'const a = `line1\nline2`;'
  assert.ok(wrapClientBundle(bundled).includes(bundled), '包装不能逐行加缩进')
})
