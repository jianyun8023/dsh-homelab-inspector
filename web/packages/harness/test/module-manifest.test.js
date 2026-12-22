import test from 'node:test'
import assert from 'node:assert/strict'
import { MODULE_MANIFEST, moduleMetadata } from '../src/client/module-manifest.js'
import { moduleIcon, moduleLabel } from '../src/client/utils.js'

test('manifest 为每个巡检模块提供受控展示与驱动元数据', () => {
  assert.equal(MODULE_MANIFEST.length, 11)
  assert.deepEqual(MODULE_MANIFEST.map(({ module }) => module), [
    'openwrt', 'pve', 'dsm', 'fnos', 'k8s', 'tplink',
    'dns', 'gateway', 'hass', 'ups', 'scrutiny'
  ])
  for (const entry of MODULE_MANIFEST) {
    assert.equal(typeof entry.module, 'string')
    assert.equal(typeof entry.label, 'string')
    assert.equal(typeof entry.icon, 'string')
    assert.equal(typeof entry.driver, 'string')
    assert.ok(entry.module)
    assert.ok(entry.label)
    assert.ok(entry.icon)
    assert.ok(entry.driver)
  }
  assert.equal(moduleMetadata('k8s').driver, 'kubectl')
  assert.equal(moduleMetadata('tplink').driver, 'http')
})

test('module 展示逻辑消费 manifest，未知模块安全降级', () => {
  assert.equal(moduleIcon('pve'), 'PX')
  assert.equal(moduleLabel('pve'), 'Proxmox VE')
  assert.equal(moduleIcon('future-module'), 'NW')
  assert.equal(moduleLabel('future-module'), 'future-module')
  assert.equal(moduleIcon(null), 'NW')
  assert.equal(moduleLabel(''), '未绑定模块')
  assert.equal(moduleMetadata('future-module'), null)
})
