import test from 'node:test'
import assert from 'node:assert/strict'
import { hostPeerDependencies, repositoryMetadata, runtimeDependencies, HOST_PROVIDED } from '../scripts/bundle-deps.js'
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

test('仓库字段从 GITHUB_REPOSITORY 或 origin 推导，格式满足 npm provenance', () => {
  const expected = {
    homepage: 'https://github.com/example-owner/example-repo#readme',
    bugs: { url: 'https://github.com/example-owner/example-repo/issues' },
    repository: { type: 'git', url: 'git+https://github.com/example-owner/example-repo.git', directory: 'web/packages/harness' }
  }
  for (const remote of [
    'example-owner/example-repo',
    'https://github.com/example-owner/example-repo.git\n',
    'https://github.com/example-owner/example-repo',
    'git@github.com:example-owner/example-repo.git'
  ]) {
    assert.deepEqual(repositoryMetadata(remote, 'web/packages/harness'), expected, remote)
  }
  assert.throws(() => repositoryMetadata('https://git.example.com/example-owner/example-repo.git', 'x'), /GitHub/)
})

test('client bundle 包装不改变产物内容（跨行模板字符串）', () => {
  const bundled = 'const a = `line1\nline2`;'
  assert.ok(wrapClientBundle(bundled).includes(bundled), '包装不能逐行加缩进')
})
