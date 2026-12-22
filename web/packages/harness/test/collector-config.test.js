import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { bundledResourcesRoot, resolveEngineSettings } from '../lib/collector/config.js'

const emptyEnv = {}

test('显式配置优先于环境变量', () => {
  const settings = resolveEngineSettings(
    { repoRoot: '/srv/nestwatch', dataDir: '/srv/data', checkTimeoutSeconds: 90, disableScheduler: true },
    { NESTWATCH_REPO_ROOT: '/env/repo', NESTWATCH_DATA_DIR: '/env/data', NESTWATCH_DISABLE_SCHEDULER: '1' },
    '/cwd'
  )
  assert.equal(settings.repoRoot, '/srv/nestwatch')
  assert.equal(settings.dataDir, '/srv/data')
  assert.equal(settings.databasePath, '/srv/data/collector.db')
  assert.equal(settings.inventoryPath, '/srv/nestwatch/inventory.yaml')
  assert.equal(settings.checkTimeoutMs, 90_000)
  assert.equal(settings.disableScheduler, true)
})

test('环境变量与 DSH_HOME 作为回退', () => {
  const settings = resolveEngineSettings({}, { DSH_HOME: '/data', NESTWATCH_REPO_ROOT: '/srv/nestwatch' }, '/cwd')
  assert.equal(settings.repoRoot, '/srv/nestwatch')
  assert.equal(settings.dataDir, '/data/nestwatch')
  assert.equal(settings.databasePath, '/data/nestwatch/collector.db')
})

test('外部 inventory 模板和额外配置均不能更换包内巡检代码', () => {
  const settings = resolveEngineSettings({ repoRoot: '/inventory', bundledRoot: '/external' }, { DSH_HOME: '/home/u/.dsh' }, '/workspace')
  assert.equal(settings.inventoryPath, '/inventory/inventory.yaml')
  assert.equal(settings.bundledRoot, bundledResourcesRoot())
  assert.equal(settings.workspaceDir, '/home/u/.dsh/nestwatch/workspace')
})

test('默认资源独立于 DSH 当前工作目录', () => {
  const settings = resolveEngineSettings({}, { DSH_HOME: '/home/u/.dsh' }, '/workspace/repo')
  assert.equal(settings.repoRoot, bundledResourcesRoot())
  assert.equal(settings.inventoryPath, path.join(bundledResourcesRoot(), 'inventory.yaml'))
  assert.equal(settings.dataDir, '/home/u/.dsh/nestwatch')
  assert.equal(settings.checkTimeoutMs, 180_000)
  assert.equal(settings.disableScheduler, false)
})

test('相对路径按 cwd 解析，inventory 可单独覆盖', () => {
  const settings = resolveEngineSettings({ repoRoot: 'repo', inventoryPath: '/etc/nestwatch/inventory.yaml' }, emptyEnv, '/workspace')
  assert.equal(settings.repoRoot, path.resolve('/workspace', 'repo'))
  assert.equal(settings.inventoryPath, '/etc/nestwatch/inventory.yaml')
})

test('NESTWATCH_DISABLE_SCHEDULER 只加严、不被显式 false 覆盖', () => {
  const enabled = resolveEngineSettings({}, { NESTWATCH_DISABLE_SCHEDULER: '1' }, '/workspace')
  assert.equal(enabled.disableScheduler, true)
  const explicitFalse = resolveEngineSettings({ disableScheduler: false }, { NESTWATCH_DISABLE_SCHEDULER: '1' }, '/workspace')
  assert.equal(explicitFalse.disableScheduler, true)
  const explicitTrue = resolveEngineSettings({ disableScheduler: true }, {}, '/workspace')
  assert.equal(explicitTrue.disableScheduler, true)
  const off = resolveEngineSettings({}, {}, '/workspace')
  assert.equal(off.disableScheduler, false)
})

test('NESTWATCH_DISABLE_PROTECTION_REFRESH 只加严', () => {
  assert.equal(resolveEngineSettings({}, { NESTWATCH_DISABLE_PROTECTION_REFRESH: '1' }, '/workspace').disableProtectionRefresh, true)
  assert.equal(resolveEngineSettings({ disableProtectionRefresh: false }, { NESTWATCH_DISABLE_PROTECTION_REFRESH: '1' }, '/workspace').disableProtectionRefresh, true)
  assert.equal(resolveEngineSettings({}, {}, '/workspace').disableProtectionRefresh, false)
})

test('非法超时被拒绝', () => {
  assert.throws(() => resolveEngineSettings({ checkTimeoutSeconds: 0 }, emptyEnv, '/workspace'), /checkTimeoutSeconds/)
  assert.throws(() => resolveEngineSettings({ checkTimeoutSeconds: Number.NaN }, emptyEnv, '/workspace'), /checkTimeoutSeconds/)
})
