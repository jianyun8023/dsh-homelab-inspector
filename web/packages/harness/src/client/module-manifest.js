// 受控的巡检模块元数据。这里是 Harness 展示层的静态输入，构建时会随
// Browser Bundle 内联；它不提供动态配置或任何执行权限。
const entries = [
  { module: 'openwrt', label: 'OpenWrt', icon: 'R', driver: 'ssh' },
  { module: 'pve', label: 'Proxmox VE', icon: 'PX', driver: 'ssh' },
  { module: 'dsm', label: 'Synology DSM', icon: 'DS', driver: 'ssh' },
  { module: 'fnos', label: 'fnOS', icon: 'FN', driver: 'ssh' },
  { module: 'k8s', label: 'Kubernetes', icon: 'K3', driver: 'kubectl' },
  { module: 'tplink', label: 'TP-LINK AP', icon: 'AP', driver: 'http' },
  { module: 'dns', label: 'AdGuard DNS', icon: 'DNS', driver: 'ssh' },
  { module: 'gateway', label: 'Gateway', icon: 'GW', driver: 'ssh' },
  { module: 'hass', label: 'Home Assistant', icon: 'HA', driver: 'ssh' },
  { module: 'ups', label: 'UPS / NUT', icon: 'UPS', driver: 'ssh' },
  { module: 'scrutiny', label: 'Scrutiny', icon: 'SMART', driver: 'http' }
]

export const MODULE_MANIFEST = Object.freeze(entries.map((entry) => Object.freeze(entry)))

const manifestByModule = new Map(MODULE_MANIFEST.map((entry) => [entry.module, entry]))

export function moduleMetadata(module = '') {
  if (typeof module !== 'string') return null
  return manifestByModule.get(module) || null
}
