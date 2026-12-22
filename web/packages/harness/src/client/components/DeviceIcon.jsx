import * as React from 'react'
import {
  IconAccessPoint, IconBatteryCharging, IconBox, IconCopy, IconDatabase, IconDeviceDesktop, IconGitBranch,
  IconHeartRateMonitor, IconHome, IconNetwork, IconRouter, IconServer, IconShieldCheck
} from '@tabler/icons-react'
import { componentById } from '../../registry/components.js'

// 组件注册表只给出图标键；这里把键映射到图标库，未登记的组件显示为通用设备。
const icons = {
  router: IconRouter, network: IconNetwork, 'access-point': IconAccessPoint, server: IconServer,
  database: IconDatabase, box: IconBox, shield: IconShieldCheck, home: IconHome, battery: IconBatteryCharging,
  'heart-rate': IconHeartRateMonitor, git: IconGitBranch, copy: IconCopy
}

export function DeviceIcon({ modules = [], size = 20 }) {
  const module = modules[0]
  const key = componentById(module)?.icon
  const Icon = key !== undefined && Object.hasOwn(icons, key) ? icons[key] : IconDeviceDesktop
  return <span className="nw-list-icon" data-module={module} aria-hidden="true"><Icon size={size} stroke={1.8} /></span>
}
