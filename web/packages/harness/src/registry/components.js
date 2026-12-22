/**
 * 组件注册表的展示数据：每类服务、中间件或系统一项。
 *
 * 这是客户端与服务端共用的纯数据，不导入任何模块，也不包含执行能力。采集相关的声明
 * （巡检设置、保护 provider 规则）在服务端的 `runtime.ts`，以同一组 id 对应；
 * `test/registry.test.js` 保证两边一致。
 */

/** @typedef {'ssh' | 'kubectl' | 'http'} ComponentAccess */

/**
 * @typedef {object} ComponentManifest
 * @property {string} id 组件 id，同时是巡检模块名、`checks/<id>/` 目录名与 checkId 前缀
 * @property {string} label 展示名称
 * @property {string} badge 列表中的短徽标
 * @property {string} icon 图标键，由展示层映射到具体图标
 * @property {ComponentAccess} access 采集访问方式
 */

/** @type {ReadonlyArray<Readonly<ComponentManifest>>} */
export const COMPONENTS = Object.freeze([
  { id: 'openwrt', label: 'OpenWrt', badge: 'R', icon: 'router', access: 'ssh' },
  { id: 'proxmox-ve', label: 'Proxmox VE', badge: 'PX', icon: 'server', access: 'ssh' },
  { id: 'dsm', label: 'Synology DSM', badge: 'DS', icon: 'database', access: 'ssh' },
  { id: 'fnos', label: 'fnOS', badge: 'FN', icon: 'database', access: 'ssh' },
  { id: 'kubernetes', label: 'Kubernetes', badge: 'K3', icon: 'box', access: 'kubectl' },
  { id: 'tplink', label: 'TP-LINK AP', badge: 'AP', icon: 'access-point', access: 'http' },
  { id: 'adguard-home', label: 'AdGuard Home', badge: 'DNS', icon: 'shield', access: 'ssh' },
  { id: 'nginx', label: 'Nginx', badge: 'GW', icon: 'network', access: 'ssh' },
  { id: 'home-assistant', label: 'Home Assistant', badge: 'HA', icon: 'home', access: 'ssh' },
  { id: 'nut', label: 'NUT UPS', badge: 'UPS', icon: 'battery', access: 'ssh' },
  { id: 'scrutiny', label: 'Scrutiny', badge: 'SMART', icon: 'heart-rate', access: 'http' },
  { id: 'argocd', label: 'Argo CD', badge: 'CD', icon: 'git', access: 'kubectl' },
  { id: 'reflector', label: 'Reflector', badge: 'RF', icon: 'copy', access: 'kubectl' }
].map((entry) => Object.freeze(entry)))

const byId = new Map(COMPONENTS.map((entry) => [entry.id, entry]))

/**
 * 按 id 查找组件；未登记时返回 `null`，调用方负责显示为未知，不做猜测。
 * @param {unknown} id
 * @returns {Readonly<ComponentManifest> | null}
 */
export function componentById(id) {
  return typeof id === 'string' ? byId.get(id) ?? null : null
}
