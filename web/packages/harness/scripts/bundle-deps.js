/**
 * 可分发 bundle 的运行时依赖推导。
 *
 * `@deepseek-ai/dsh*` 由宿主提供（peerDependencies），目标 profile 已安装同版本；
 * 其余运行时依赖（`yaml`、`schemastery`、`@deepseek-ai/cordis`）必须随 tarball 安装，
 * 否则插件在干净 profile 里加载失败。Cordis 的服务识别使用 `Symbol.for` 全局符号，
 * 与宿主各自一份实例兼容。
 */
export const HOST_PROVIDED = [
  '@deepseek-ai/dsh'
]

export function runtimeDependencies(source) {
  const dependencies = source?.dependencies ?? {}
  const result = {}
  for (const [name, version] of Object.entries(dependencies)) {
    if (HOST_PROVIDED.some((host) => name === host || name.startsWith(`${host}-`))) continue
    result[name] = version
  }
  return result
}
