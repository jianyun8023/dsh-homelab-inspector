// 编辑器选项与服务端变更复核共用。已有自定义类型仍可保留。
export const EDGE_KINDS = Object.freeze([
  'lan', 'wireguard', 'host', 'virtual', 'dns', 'ingress', 'storage', 'cluster-member'
])
export const RELATION_KINDS = Object.freeze(['hosts'])
