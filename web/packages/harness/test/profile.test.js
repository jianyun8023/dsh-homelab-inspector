import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { prepareProfile, PROFILE_BUNDLES } from '../scripts/profile.js'

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'homelab-profile-'))
}

test('prepareProfile 生成标准 bundle profile 与包符号链接', () => {
  const dshHome = tempHome()
  const packageRoot = path.resolve(import.meta.dirname, '..')
  prepareProfile({ dshHome, packageRoot, patchSource: 'trustedHosts: []\n' })

  const profileDir = path.join(dshHome, 'profiles/web')
  const manifest = JSON.parse(fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8'))
  assert.deepEqual(manifest.dsh.profile.bundles, PROFILE_BUNDLES)
  assert.deepEqual(PROFILE_BUNDLES, ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-homelab-inspector'])
  assert.equal(manifest.dependencies['dsh-homelab-inspector'], `link:${packageRoot}`)
  assert.equal(fs.readlinkSync(path.join(profileDir, 'node_modules/dsh-homelab-inspector')), packageRoot)
  assert.equal(fs.readFileSync(path.join(profileDir, 'cordis.patch.yml'), 'utf8'), 'trustedHosts: []\n')
})

test('prepareProfile 重复执行会替换旧插件目录并保留 profile 覆盖', () => {
  const dshHome = tempHome()
  const packageRoot = path.resolve(import.meta.dirname, '..')
  const stale = path.join(dshHome, 'profiles/web/node_modules/dsh-homelab-inspector')
  fs.mkdirSync(stale, { recursive: true })
  fs.writeFileSync(path.join(stale, 'stale.txt'), 'old copy')

  prepareProfile({ dshHome, packageRoot, patchSource: 'first\n' })
  prepareProfile({ dshHome, packageRoot, patchSource: 'second\n' })

  assert.equal(fs.existsSync(path.join(stale, 'stale.txt')), false)
  assert.equal(fs.readlinkSync(stale), packageRoot)
  assert.equal(fs.readFileSync(path.join(dshHome, 'profiles/web/cordis.patch.yml'), 'utf8'), 'second\n')
})

test('包声明 dsh.bundle.patch 与 engines.dsh，核心声明独立于 profile 覆盖', () => {
  const packageRoot = path.resolve(import.meta.dirname, '..')
  const manifest = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8'))
  assert.equal(manifest.dsh.bundle.patch, './cordis.bundle.yml')
  // DSH 用 semver.satisfies 检查 engines.dsh；0.x 的 `^` 会拒绝下一个 minor，
  // 所以只设下限，下限为构建和测试所用的 DSH 版本。
  assert.equal(manifest.engines.dsh, `>=${manifest.dependencies['@deepseek-ai/dsh']}`)
  assert.ok(manifest.files.includes('cordis.bundle.yml'))

  const bundle = fs.readFileSync(path.join(packageRoot, 'cordis.bundle.yml'), 'utf8')
  assert.match(bundle, /- id: homelab-harness\n\s+name: 'dsh-homelab-inspector'/m)
  assert.match(bundle, /- id: preset-homelab-readonly\n\s+name: '@deepseek-ai\/dsh-agent-preset'/m)
  // 部署环境的启用/禁用覆盖留在 profile，不进入产品 bundle。
  assert.doesNotMatch(bundle, /disabled: true|trustedHosts|webserver|agent-preset-registry/)
  assert.doesNotMatch(fs.readFileSync(path.join(packageRoot, 'cordis.dev.yml'), 'utf8'), /id: homelab-harness/)
})
