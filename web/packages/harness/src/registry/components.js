/**
 * 组件注册表的展示数据：每类服务、中间件或系统一项。
 *
 * 这是客户端与服务端共用的纯数据，不导入任何模块，也不包含执行能力。采集相关的声明
 * （巡检设置、保护 provider 规则）在服务端的 `runtime.ts`，以同一组 id 对应；
 * `test/registry.test.js` 保证两边一致。
 */

/** @typedef {'ssh' | 'kubectl' | 'http'} ComponentAccess */
/** @typedef {'node' | 'service'} ComponentAttach */

/**
 * @typedef {object} ComponentManifest
 * @property {string} id 组件 id，同时是巡检模块名、`checks/<id>/` 目录名与 checkId 前缀
 * @property {string} label 展示名称
 * @property {string} icon 图标键，由展示层映射到具体图标
 * @property {ComponentAccess} access 采集访问方式
 * @property {ReadonlyArray<ComponentAttach>} attach 可以声明该组件的 inventory 资源类型
 */

/**
 * 顺序即巡检绑定的推导顺序：全量巡检按此顺序执行各组件，目标清单按 inventory 中的出现顺序。
 * @type {ReadonlyArray<Readonly<ComponentManifest>>}
 */
export const COMPONENTS = Object.freeze([
  { id: 'openwrt', label: 'OpenWrt', icon: 'router', access: 'ssh', attach: ['node'] },
  { id: 'proxmox-ve', label: 'Proxmox VE', icon: 'server', access: 'ssh', attach: ['node'] },
  { id: 'fnos', label: 'fnOS', icon: 'database', access: 'ssh', attach: ['node'] },
  { id: 'dsm', label: 'Synology DSM', icon: 'database', access: 'ssh', attach: ['node'] },
  { id: 'scrutiny', label: 'Scrutiny', icon: 'heart-rate', access: 'http', attach: ['service'] },
  { id: 'kubernetes', label: 'Kubernetes', icon: 'box', access: 'kubectl', attach: ['node'] },
  { id: 'adguard-home', label: 'AdGuard Home', icon: 'shield', access: 'ssh', attach: ['node'] },
  { id: 'nginx', label: 'Nginx', icon: 'network', access: 'ssh', attach: ['node'] },
  { id: 'home-assistant', label: 'Home Assistant', icon: 'home', access: 'ssh', attach: ['node'] },
  { id: 'nut', label: 'NUT UPS', icon: 'battery', access: 'ssh', attach: ['node'] },
  { id: 'tplink', label: 'TP-LINK AP', icon: 'access-point', access: 'http', attach: ['node'] },
  { id: 'argocd', label: 'Argo CD', icon: 'git', access: 'kubectl', attach: ['node'] },
  { id: 'reflector', label: 'Reflector', icon: 'copy', access: 'kubectl', attach: ['node'] }
].map((entry) => Object.freeze({ ...entry, attach: Object.freeze(entry.attach) })))

const byId = new Map(COMPONENTS.map((entry) => [entry.id, entry]))

/**
 * 按 id 查找组件；未登记时返回 `null`，调用方负责显示为未知，不做猜测。
 * @param {unknown} id
 * @returns {Readonly<ComponentManifest> | null}
 */
export function componentById(id) {
  return typeof id === 'string' ? byId.get(id) ?? null : null
}
