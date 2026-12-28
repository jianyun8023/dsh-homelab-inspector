/**
 * 可分发 bundle 的运行时依赖推导。
 *
 * `@deepseek-ai/dsh*` 由运行中的 DSH 提供（peerDependencies，见 `hostPeerDependencies`）；
 * 其余运行时依赖（`yaml`、`schemastery`、`@deepseek-ai/cordis`）必须随 tarball 安装，
 * 否则插件在干净 profile 里加载失败。Cordis 的服务识别使用 `Symbol.for` 全局符号，
 * 与宿主各自一份实例兼容。
 */
export const HOST_PROVIDED = [
  '@deepseek-ai/dsh'
]

function hostProvided(name) {
  return HOST_PROVIDED.some((host) => name === host || name.startsWith(`${host}-`))
}

export function runtimeDependencies(source) {
  const dependencies = source?.dependencies ?? {}
  const result = {}
  for (const [name, version] of Object.entries(dependencies)) {
    if (hostProvided(name)) continue
    result[name] = version
  }
  return result
}

/**
 * npm 包页链接与 provenance 需要的仓库字段。仓库地址在打包时从 CI 的 `GITHUB_REPOSITORY`
 * （`owner/repo`）或 `git remote get-url origin` 推导，不写进入库文件（站点数据扫描的私有黑名单
 * 可能包含账号名）。npm provenance 要求 `repository.url` 与发布所在的 GitHub 仓库一致。
 */
export function repositoryMetadata(remote, directory) {
  const match = /^(?:git\+)?(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)?([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(remote?.trim() ?? '')
  if (!match) throw new Error(`无法从 ${JSON.stringify(remote)} 推导 GitHub 仓库`)
  const web = `https://github.com/${match[1]}/${match[2]}`
  return {
    homepage: `${web}#readme`,
    bugs: { url: `${web}/issues` },
    repository: { type: 'git', url: `git+${web}.git`, directory }
  }
}

/**
 * 宿主提供的 dsh 包：版本范围与 `engines.dsh` 相同，并标为可选。
 * 运行中的 DSH 自带这些包，profile 的 node_modules 里没有副本；固定版本或必选
 * peer 会让 pnpm 在每次 DSH 升级后报告缺失或冲突。DSH 只按 `engines.dsh` 判断兼容。
 */
export function hostPeerDependencies(source) {
  const range = source?.engines?.dsh
  if (typeof range !== 'string' || range.trim() === '') throw new Error('package.json 缺少 engines.dsh')
  const names = Object.keys(source?.dependencies ?? {}).filter(hostProvided).sort()
  if (!names.includes('@deepseek-ai/dsh')) throw new Error('package.json 缺少 @deepseek-ai/dsh 依赖')
  return {
    peerDependencies: Object.fromEntries(names.map((name) => [name, range])),
    peerDependenciesMeta: Object.fromEntries(names.map((name) => [name, { optional: true }]))
  }
}
