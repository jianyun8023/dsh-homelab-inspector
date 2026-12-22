import * as React from 'react'
import {
  IconAccessPoint, IconBatteryCharging, IconBox, IconDatabase, IconDeviceDesktop,
  IconHeartRateMonitor, IconHome, IconNetwork, IconRouter, IconServer, IconShieldCheck
} from '@tabler/icons-react'

const icons = {
  openwrt: IconRouter, gateway: IconNetwork, tplink: IconAccessPoint,
  pve: IconServer, dsm: IconDatabase, fnos: IconDatabase, k8s: IconBox,
  dns: IconShieldCheck, hass: IconHome, ups: IconBatteryCharging, scrutiny: IconHeartRateMonitor
}

export function DeviceIcon({ modules = [], size = 20 }) {
  const module = modules[0]
  const Icon = Object.hasOwn(icons, module) ? icons[module] : IconDeviceDesktop
  return <span className="nw-list-icon" data-module={module} aria-hidden="true"><Icon size={size} stroke={1.8} /></span>
}
