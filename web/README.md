# Homelab Harness Web（阶段一基础 + 阶段二只读能力）

功能覆盖与验证边界见[全面验证计划](../docs/verification-plan.md)。
采集器已并入 `dsh-homelab-inspector` 插件（Phase 4）：Go Collector、`/v1` Unix Socket API、
collector 容器与 18400 回环桥接全部删除，历史留在 git。容器部署（Compose、镜像与部署脚本）
也已删除：插件只在 DSH 宿主中运行，生产是 DSH Desktop 的 `desktop` profile。

截图或 DEMO fixture 只证明布局/交互，不代表 Homelab 当前健康；所有设备状态必须以带时间、
runId、checkId 和原始输出的实际采集为准。验证证据与站点记录保存在私有配置库。

拓扑布线的需求、寻路迁移与压力案例见[拓扑布线说明](../docs/topology-routing.md)。
`mise run test-topology` 可单独验证当前 inventory 和极端布局，不触发设备采集。

## 本地启动

```sh
mise install
mise run install
mise run dev
```

`mise run dev` 构建插件并启动 Harness，采集引擎随插件加载。开发、DSH Desktop 和 DSH Web 使用同一份
包内 `resources/`。首次启动将模板写入 `$DSH_HOME/nestwatch/workspace/inventory.yaml`，
以后的启动会同步脚本，保留用户配置。工作台保存校验通过的配置后，引擎重生成目标清单并热重载。
开发时 `DSH_HOME` 默认为 `web/packages/harness/.dsh`（已被 `.gitignore` 忽略）。

默认会执行真实只读巡检并刷新保护来源。只想查看界面时，同时关闭两项后台采集。手动巡检和手动刷新仍会访问设备。

```sh
NESTWATCH_DISABLE_SCHEDULER=1 NESTWATCH_DISABLE_PROTECTION_REFRESH=1 mise run dev
```

Harness 开发服务器监听回环地址；修改 `packages/harness/src/` 后，重新执行同一命令即可一键
重建 Browser Bundle 并重启 Harness（锁定版 dsh 的客户端 HMR 仍被 profile 禁用；dsh 0.2.1 的
配置监听器仍要求 Node 以 `--expose-internals` 启动）。开发 profile 由 `dsh-base`、`dsh-web-app`
与本插件组成，默认 preset 保留完整工具，可由 agent 编辑 `web/`；`homelab-readonly` preset 只装载
巡检与可观测性 Homelab 只读工具和一个只读 `web_search` 工具。

dsh 0.1.5 起（0.2.1 保持）回环入口也需要 token 认证：`mise run dev` 或 `dsh web` 启动时在日志打印
`dsh web: http://.../?token=...`，首次带 token 访问会写入 HttpOnly 会话 Cookie
（默认有效期 30 天），此后同浏览器直接访问裸地址即可。Cookie 签名密钥持久化在
`$DSH_HOME/.credentials.yaml`，进程重启后已签发的 Cookie 继续有效，无需重新换取；只有 Cookie
过期、换浏览器或该文件被重置时才需要再次取 token。token 本身随进程重启重新生成且不绑定 Host，
裸地址访问只会得到 401。浏览器验收按此流程取 token，未再保留免认证的回环假设。

## Harness 插件集成

`dsh-homelab-inspector` 使用 dsh 官方双端插件和 Typert Remote 链路。Host 的
`HomelabGateway` 继承 `TypertRemoteService`，每个 Remote 方法直接委托插件内引擎
`ctx.nestwatchCollector`（没有 HTTP/Unix Socket 中转）；构建时由
`@deepseek-ai/dsh-typert-generator` 生成 `./typert` 与 `./remote` 产物，Host 侧由
typert-loader 登记严格契约，Browser 侧通过 `ctx.remote.$mount()` 挂载后消费
`remote.homelab`。`/api` 只由 dsh API Gateway 注册 `trusted-host` 拦截器，业务插件
不再直接调用 `connection.rpc.intercept()`。

插件 `apply()` 通过 `ctx.plugin` 挂载 `CollectorEngine`，由 `dsh-base` 注入以下宿主服务。

| 宿主能力 | 采集用途 |
| --- | --- |
| `ctx.timeout`、`ctx.interval` | 整点巡检、脚本超时、每 15 分钟刷新保护来源、每天执行保留策略。插件卸载时取消定时回调。 |
| `ctx.subprocess.spawn` | 执行白名单巡检脚本和保护来源的固定 SSH、kubectl 命令。宿主管理进程组和终止信号。 |
| `ctx.credentials.resolve` | TP-Link 巡检开始时解析固定凭据引用，只向该模块的子进程注入密码。 |

引擎在宿主内维护 inventory 快照、串行队列和 SQLite（schema `homelab-inspector` v1）。卸载时取消并等待在途采集结束，
再关闭数据库。执行不依赖模型会话，生产 Agent 无法直接调用上述服务。插件配置和 inventory 不保存密钥。

`dsh-homelab-inspector` 以标准 dsh bundle 安装：包内 `cordis.bundle.yml` 通过
`package.json` 的 `dsh.bundle.patch` 声明宿主插件与 `homelab-readonly`、`homelab-config-draft`
两个 preset。开发时 `scripts/dev.js` 在 `$DSH_HOME/profiles/web` 写入 profile 的 `package.json`
（`dsh.profile.bundles` 按 `dsh-base` → `dsh-web-app` → `dsh-homelab-inspector` 排序），把包链接到
`node_modules`，再用 `cordis.dev.yml` 加上已保存的插件配置生成 profile 自己的 patch 层
`cordis.patch.yml`。安装到 DSH Desktop 或 DSH Web 时由 `dsh plugin add` 维护目标 profile，
插件不附带额外的 profile 补丁。

### 分发为 bundle

```sh
mise run build
mise run package
```

产物 `web/dist/dsh-homelab-inspector-<version>.tgz` 包含 `lib/`、`resources/`（示例 inventory、
`check.sh`、`lib/`、`checks/`，不含任何 `.conf`）、`scripts/tplink-collector.js`、`cordis.bundle.yml`、
README 与 LICENSE。`pack-bundle.js` 生成分发用的 `package.json`；源码 `package.json` 保持 `private`，
防止把工作区清单误发布。`check-package.js` 解开 tgz，检查导出入口、bundle patch、运行时资源和相对导入
都已打包，裸导入都已声明，没有 `.conf`，没有 `private`，`engines.dsh` 是范围而非固定版本，
`@deepseek-ai/dsh*` 不在 `dependencies` 中，`repository.url` 指向 GitHub 仓库。
仓库锁定 DSH `0.4.0-rc.1` 构建和测试，插件声明的 `engines.dsh` 为 `>=0.4.0-rc.1`，不设上限。
DSH 安装和启动时用 `semver.satisfies` 检查这个范围；0.x 的 `^` 会拒绝下一个 minor，所以不使用 `^`。
0.4 起 Cordis 的 timer 服务键为 `std:timer`，插件不再支持 DSH 0.3。
`@deepseek-ai/dsh*` 由 DSH 宿主在加载时提供，分发包把它们声明为与 `engines.dsh` 同范围的可选 peer。
安装后不需要源码仓库。引擎把内置脚本同步到 `$DSH_HOME/nestwatch/workspace/`，
可在驾驶舱“巡检配置”页编辑清单。安装方式见下文“安装到 DSH”。

Agent 的只读边界由插件 bundle 中的 `homelab-readonly` preset 提供。dsh 0.2.1 起模型工具由
`dsh-agent-preset-registry` 的显式声明提供：该 preset 只挂 persona、以仅搜索配置启用的 `tool-web`
（`web_search` 开启、`web_fetch` 关闭），以及通过包 id `dsh-homelab-inspector/tools` 引用的 Homelab
只读工具；没有 Shell、文件、编辑、Web Fetch、子 Agent 或后台作业。`homelab-config-draft` preset
只挂 persona。这不是整机锁定：用户 profile 里的其它 preset 仍有完整工具，做 Homelab 运维时应选择
`homelab-readonly`。旧的生产 profile 逐行禁用 base 工具并隐藏其它 preset，已随容器部署删除。

采集引擎在宿主进程内执行子进程：宿主以当前用户身份使用 `~/.ssh` 与 kubeconfig，子进程只执行
插件内固定的白名单脚本和命令，子进程能力不暴露为 Remote 或模型工具。完整条款与缓解见
[AGENTS.md](../AGENTS.md) 的“宿主边界”一节。

开发 profile（`cordis.dev.yml`）的搜索实现使用 dsh 自带的 DeepSeek 专用搜索 provider
（`web-search-deepseek`，provider id `deepseek-official`），通过 DeepSeek Anthropic 兼容
端点的 `web_search_20250305` 原生 server tool 获取结构化结果。它复用设置页 Models 中
存储的 `DEEPSEEK_API_KEY` 凭据引用，无需为搜索单独配置密钥。DSH Desktop 与 DSH Web 的搜索
provider 由所在 profile 决定，插件 bundle 不覆盖。此前由 `dsh-homelab-inspector/web-search-anthropic`
插件承载 MiniMax 参数的方案已于 2026-09-19 移除。

NestWatch 自 0.3.0 起使用 DSH 原生主区工作台，通过 `sidebar.panellist` 与 `main` 注册。
左侧「巢巡」与插件等入口同级，默认展示设备列表。工作台有设备、巡检、拓扑、硬盘、备份与同步、DNS 和巡检配置七个独立入口。
窄屏下，备份与同步、DNS 和巡检配置收在「更多」中。

- 「设备」可切换「设备列表」和「按站点」，两种视图共用搜索、站点、健康状态和数据新鲜度筛选。
- 「巡检」可切换「未恢复异常」和「巡检历史」。趋势图按时间段统计结果条数，一次巡检可能对应多条结果。
- Home Assistant Core 出现更新警告时，未恢复异常和设备详情提供「前往升级」。按钮打开对应设备的 `/config/updates`，安装由用户在 Home Assistant 中确认。裸主机默认使用 HTTP 端口 8123，也可在节点地址填写完整的 HTTP(S) 站点地址。升级后可点「复查模块」核对结果。
- 「DNS」分开展示登记链路和各节点最近一次对应模块的实采结果，点「设备详情」可核对完整检查项。
- 节点详情在主区内打开。宽屏左侧保留设备索引，窄屏使用单栏。返回时回到原来的视图。


保留 DSH 原生左栏和窗口框架，「返回对话」不改变当前会话；工作台离开后停止投影轮询。
当前页面与节点身份保存在当前浏览器窗口的 sessionStorage，再次进入时恢复；刷新后的默认页面遵循 DSH 原生行为。
节点详情的「在对话中分析」把证据追加到 `homelab-readonly` 会话草稿，保留已有草稿，不自动发送。

聊天中的 `homelab_*` 工具卡片展示当次记录、运行编号、时间、完整性警告与可展开原始证据；
“查看当前”打开实时主区工作台，不改写旧工具结果。`homelab_run_check` 返回入队凭据，
Agent 可用 `homelab_run_status` 跟踪执行状态；执行完成不代表设备健康。

“设置 → NestWatch”现在只读展示采集引擎的真实状态（`homelab/engine-status`）：
引擎状态（`starting`/`ready`/`failed`/`disabled`）、`repoRoot`/`dataDir`/数据库与
inventory 路径、inventory 摘要（version/digest/active 或 degraded/节点/目标/模块数）、最近一次 run、
下次计划时间与引擎错误，并提供“刷新状态”按钮。设置页不再保存 Collector 地址，
也不提供生产权限或设备写操作开关。运行时的 `repoRoot` 指向数据目录内的 `workspace/`。
插件配置 `repoRoot` 或 `NESTWATCH_REPO_ROOT` 只影响 inventory 模板的基准目录，
`inventoryPath` 可显式指定首次初始化和重置使用的模板。外部模板目录不能替换巡检脚本。

驾驶舱的 Backup & Sync 页面读取引擎的 protection 只读投影，展示保护范围、
对象级执行结果、计划/实际时间、证据、缺口和恢复验证。配置存在或控制器 Healthy 不会替代
执行证据；未接入来源和未做恢复演练分别保持 `unknown` 与 `never_verified`。契约、来源核对和
未覆盖风险见 [保护控制面文档](../docs/protection-control-plane.md)。

工作台主题跟随 Harness 外观设置（设置 → General → Appearance，支持 light/dark/system）：
插件消费宿主 `ctx.theme` 解析后的 `light`/`dark` 并订阅 `theme/change`，不维护自己的偏好存储，
同时消费宿主颜色、字体与字号令牌，不重复提供主题切换入口，内容按主区宽度响应布局。

## 安装到 DSH

插件只在 DSH 宿主中运行，没有容器部署，也没有独立的采集服务。生产是 DSH Desktop 的 `desktop`
profile。备份、升级、回滚与从旧版本切换的完整步骤见
[DSH Desktop 部署、备份、升级与回滚](../docs/ops-deployment-backup-upgrade-rollback.md)。

### DSH Desktop

完全退出应用后，用应用自带的 CLI 从 npm 安装，再重新打开应用。以后可以在 DSH 的 **插件** 页更新：

```sh
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" plugin --profile desktop add dsh-homelab-inspector
```

验证本地构建时把包名换成 `web/dist/dsh-homelab-inspector-<version>.tgz` 的绝对路径；从 tgz 安装的插件
没有应用内更新。也可以在应用的 设置 → 插件 → 添加插件 中输入包名或选择 tarball。CLI 安装时会读取 profile 中的所有插件；
如果其中有链接到受 macOS 隐私保护目录（如“文稿”）的本地插件，终端需要先在 系统设置 → 隐私与安全性 →
文件与文件夹 中获得访问权限，否则会报 `EPERM` 并中止，profile 不变。

### DSH Web

```sh
dsh plugin --profile web add dsh-homelab-inspector
```

也可以在 Web 界面的 设置 → 插件 → 添加插件 中输入包名或选择 tarball。登录按上文的 token 流程。非 localhost 的
HTTP 源不是浏览器安全上下文，`crypto.randomUUID`/`crypto.subtle` 缺失会导致 dsh 连接握手失败。
本仓库不提供 LAN 或公网入口方案，任何对外入口都必须先完成 TLS 与认证设计。

### 数据目录

数据目录为 `$DSH_HOME/nestwatch`（默认 `~/.dsh/nestwatch`，可用 `NESTWATCH_DATA_DIR` 改变），
包含 `collector.db`（schema `homelab-inspector` v1）与 `workspace/`（`inventory.yaml`、生成的
`checks/*/*.conf`、手写忽略规则）。首次启动用包内示例清单初始化 workspace；之后在驾驶舱
“巡检配置”页编辑，或修改 `workspace/inventory.yaml` 后重启应用。插件升级只刷新脚本，不覆盖用户配置。

本版本不兼容 NestWatch 旧库：数据目录中有旧的 `collector.db` 时，引擎报错并停止，不升级、不删除。
切换步骤见运行手册的“从 NestWatch 旧版本切换”。

### 环境变量

插件从 DSH 宿主进程的环境读取 `NESTWATCH_PROMETHEUS_URL`、`NESTWATCH_PROMETHEUS_BEARER_TOKEN`、
`NESTWATCH_LOKI_URL`、`NESTWATCH_LOKI_BEARER_TOKEN`、`NESTWATCH_LOKI_TENANT_ID`、
`NESTWATCH_GRAFANA_URL`、`NESTWATCH_DISABLE_SCHEDULER`、`NESTWATCH_DISABLE_PROTECTION_REFRESH`
与 `NESTWATCH_DATA_DIR`。DSH 启动时加载 `$DSH_HOME/.env`（如 `~/.dsh/.env`），只补充尚未设置的变量；
修改后要重启应用。各变量含义见运行手册。

### 宿主工具、SSH 与凭据

宿主机需要巡检脚本用到的命令行工具：`bash`、`ssh`、`kubectl`、`jq`、`curl`、`dig`，以及 PATH 上的
`node`（TP-Link 采集 CLI 使用）。

SSH 使用当前用户的 `~/.ssh` 配置与 `known_hosts`。巡检脚本与保护来源固定带 `BatchMode=yes` 和
`StrictHostKeyChecking=yes`，未知主机会立即失败；首次使用前从终端连接每个 alias，人工核对并写入
主机密钥。私钥必须能非交互使用。禁止关闭主机密钥校验。kubectl 使用当前用户的 kubeconfig。

TP-Link 巡检使用包内 CLI 和宿主 PATH 上的 Node，忽略外部 `NESTWATCH_TPLINK_COLLECTOR` 设置。
所有 AP 共用 DSH 凭据引用 `NESTWATCH_TPLINK_PASSWORD`，通过 DSH 的 `ctx.credentials.set` 保存或轮换，
下一次巡检生效。DSH 凭据服务中的值优先，未设置时回退到环境变量与 dotenv。插件不读取旧部署目录，
也不直接读写凭据文件。

模型凭据（如 `DEEPSEEK_API_KEY`）由 DSH 设置页管理，与采集凭据分开。MiniMax Code Plan /
MiniMax M3 预置已于 2026-09-19 移除。

## 验证

```sh
mise run build
mise run test
mise run test-ui
```

验证按变更范围分级，避免在开发态 Agent 会话内执行不必要的重验证：

- 每次代码改动：`mise run build` + `mise run test`（Harness 单元/边界/引擎测试、
  `web/tests/jsonl-contract.sh` 与 `tests/check-entrypoints.sh`）。
- 交互行为、布局或视觉结果变更时：追加 `mise run test-ui`；纯文案、样式微调可跳过。
  UI 验收同时关闭定时巡检与保护来源后台刷新，不触发真实设备巡检。
- CI（`.github/workflows/verify.yml`）在 push 与 PR 时执行 `mise run verify-ci`：
  静态检查（根 `check.sh`、`checks/*/check.sh`、`lib/*.sh`、`scripts/*.sh` 的 `bash -n`）、
  站点数据扫描、build、test，以及 `mise run package`（打包并检查打包内容）。浏览器验收依赖本机 Chrome，不进 CI。
- `mise run verify` 是安装到生产 profile 前的完整门禁（verify-ci + test-ui），由人手动执行；
  安装与升级没有自动化命令，也不会代跑门禁。开发态 Agent 的自主进化迭代流程见
  [自主进化闭环](../docs/autonomous-evolution-loop.md)。

### 发布新版本

先在本机跑完 `mise run verify`，再改版本号、提交并推送标签：

```sh
# 修改 web/packages/harness/package.json 的 version，例如 0.5.2 或 0.6.0-rc.1
git commit -am "chore(release): 0.5.2"
git tag v0.5.2
git push origin main v0.5.2
```

Release 工作流（`.github/workflows/release.yml`）核对标签与版本一致，重跑 `mise run verify-ci`
（含打包检查），用 npm 可信发布（trusted publishing，不需要 token）把 `web/dist/` 里的 tgz 发布到 npm，
再把同一个文件发到 GitHub Release。正式版打 `latest` 标签，DSH 只把它当作更新；带 `-` 的版本
（如 `0.6.0-rc.1`）打 `next` 标签，并在 GitHub 上标为预发布。重跑工作流时，npm 上已有的版本会跳过。

npm 上的可信发布者配置为本仓库的 `release.yml`（npmjs.com 包页
**Settings → Trusted Publisher**）。改仓库名或工作流文件名时要同步改这个配置，否则发布会失败。

阶段二的异常确认和只读趋势分桶已经实现；`history` 返回最多 365 天窗口、服务端稳定时间桶、
`complete`/`truncated`/计数元数据及 run/check/config 证据，Time Machine 使用该结果绘制趋势并保留
run 级回放。Issue #48 已先落地只读诊断的可测试内部边界（`src/diagnosis.js`）：它规范化当前
异常的 `runId`/`observedAt`/`checkId`/`configVersion` 与已登记摘要，强制逐条证据引用，并按
异常周期复用会话；无模型或模型失败只返回 disabled/degraded，不影响其他只读能力。由于当前
Host 尚无安全的“当前模型配置”辅助调用入口，本次不把该边界接入生产 preset 或 Remote；真实
模型接线需另行完成 Host 权限、凭据和取消语义验证；真实模型会话尚未执行。契约见
`../docs/diagnosis-contract.md`。Action Executor 也只有未接线的内部类型骨架。

Harness 生产只读工具还提供 `homelab_observability_context`、`homelab_metrics_read`、
`homelab_logs_read`、`homelab_storage_overview` 和 `homelab_storage_read`。引擎通过
`NESTWATCH_PROMETHEUS_URL` 与 `NESTWATCH_LOKI_URL` 直连只读 API；数据源凭据只在 DSH
宿主进程环境里。AI 默认先读取摘要，再用时间、字段/标签、数值或文本范围下钻原始数据。节点与
数据源的关联只来自 `inventory.yaml` 的显式 `observability` selector，引擎会验证 target 与
selector 的绑定，未登记的节点不会按地址自动猜测。Prometheus 摘要最长 365 天，Loki 趋势
最长 30 天、原始日志最长 6 小时；响应中的 `warnings`、`truncated` 和 `complete` 是完整性边界。
可选的 `NESTWATCH_GRAFANA_URL` 填 Grafana 根地址；配置后节点详情显示“在 Grafana Explore 打开”
链接，不配置则不显示该链接。

### 可视化巡检配置

驾驶舱“巡检配置”页按站点与设备、服务与集群、数据保护组织。可以从设备详情或拓扑打开对应设备。在接入向导中一起添加组件、关系与保护任务。任务表单支持专属参数、RPO、保留策略和覆盖范围。

先查看变更，核对连接、覆盖范围等影响，再应用。引擎重新校验配置、生成清单并热重载。应用本身不连接设备。高级 YAML 支持导入、导出、比较历史和载入插件示例。所有候选都先进入草稿，AI 草稿会话无工具权限。详见[配置工作区与恢复](../docs/inspection-config-design.md)。

配置文件位于 `$DSH_HOME/nestwatch/workspace/inventory.yaml`；插件升级只刷新脚本，不覆盖用户配置。

### 调度开关

`disableScheduler: true` 或 `NESTWATCH_DISABLE_SCHEDULER=1` 都会关闭定时调度；`disableProtectionRefresh: true` 或 `NESTWATCH_DISABLE_PROTECTION_REFRESH=1` 关闭后台保护来源刷新。环境变量只加严
（显式 `false` 不能覆盖它）；关闭后手动 `run` 仍可用。UI 验收与只想看界面时用
`NESTWATCH_DISABLE_SCHEDULER=1 mise run dev`，不会触发真实设备巡检。

Go 采集器与 Go/TS 对拍资产已删除，历史保留在旧仓库。
