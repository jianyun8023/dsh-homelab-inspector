# Homelab Harness Web（阶段一基础 + 阶段二只读能力）

功能覆盖与验证边界见[全面验证计划](../docs/verification-plan.md)。
采集器已并入 `@homelab/harness` 插件（Phase 4）：Go Collector、`/v1` Unix Socket API、
collector 容器与 18400 回环桥接全部删除，历史留在 git。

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

`mise run dev` 构建插件并启动 Harness，采集引擎随插件加载。开发、桌面和容器使用同一份包内
`resources/`。首次启动将模板写入 `$DSH_HOME/nestwatch/workspace/inventory.yaml`，
以后的启动会同步脚本，保留用户配置。工作台保存校验通过的配置后，引擎重生成目标清单并热重载。

默认会执行真实只读巡检并刷新保护来源。只想查看界面时，同时关闭两项后台采集。手动巡检和手动刷新仍会访问设备。

```sh
NESTWATCH_DISABLE_SCHEDULER=1 NESTWATCH_DISABLE_PROTECTION_REFRESH=1 mise run dev
```

Harness 开发服务器监听回环地址；修改 `packages/harness/src/` 后，重新执行同一命令即可一键
重建 Browser Bundle 并重启 Harness（锁定版 dsh 的客户端 HMR 仍被 profile 禁用；dsh 0.2.1 的
配置监听器仍要求 Node 以 `--expose-internals` 启动）。开发态使用 dsh 默认完整 profile，
可由 agent 编辑 `web/`；生产 profile 固定为 `homelab-readonly`，装载巡检与可观测性 Homelab
只读工具和一个只读 `web_search` 工具。

dsh 0.1.5 起（0.2.1 保持）回环入口也需要 token 认证：开发/生产服务器启动时在日志打印
`dsh web: http://.../?token=...`，首次带 token 访问会写入 HttpOnly 会话 Cookie
（开发默认有效期 30 天，生产 profile 配置为 365 天），此后同浏览器直接访问裸地址
即可。Cookie 签名密钥持久化在 `$DSH_HOME/.credentials.yaml`，进程重启后已签发的
Cookie 继续有效，无需重新换取；只有 Cookie 过期、换浏览器或凭据卷被重置时才需要
再次取 token。token 本身随进程重启重新生成且不绑定 Host，裸地址访问只会得到 401。
浏览器验收与容器冒烟均按此流程取 token，未再保留免认证的回环假设。

## Harness 插件集成

`@homelab/harness` 使用 dsh 官方双端插件和 Typert Remote 链路。Host 的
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

引擎在宿主内维护 inventory 快照、串行队列和 SQLite（schema v6）。卸载时取消并等待在途采集结束，
再关闭数据库。执行不依赖模型会话，生产 Agent 无法直接调用上述服务。插件配置和 inventory 不保存密钥。

`@homelab/harness` 以标准 dsh bundle 安装：包内 `cordis.bundle.yml` 通过
`package.json` 的 `dsh.bundle.patch` 声明宿主插件与 `homelab-readonly` preset；
profile 的 `package.json` 在 `dsh.profile.bundles` 中按 `dsh-base` → `dsh-web-app` →
`@homelab/harness` 排序。启动脚本只创建 `$DSH_HOME/profiles/web` 并把包链接到
`node_modules`，不再复制插件文件；`cordis.prod.yml` 作为 profile 自己的 patch 层，
承载启用/禁用与部署配置，包括持久化目录 `dataDir` 和巡检超时。

### 分发为 bundle

```sh
mise exec -- pnpm --dir web --filter @homelab/harness build
mise exec -- node web/packages/harness/scripts/pack-bundle.js
```

产物 `web/dist/homelab-harness-<version>.tgz` 包含 `lib/`、`resources/`（默认 inventory、
`check.sh`、`lib/`、`checks/`）、`scripts/tplink-collector.js` 与 `cordis.bundle.yml`。
仓库锁定 DSH `0.3.0-rc.2`，插件声明的 `engines.dsh` 兼容范围为 `^0.3.0-rc.2`。
独立 profile 内的 pnpm 可能提示缺少 `@deepseek-ai/dsh*` peer 依赖，这些包由 DSH 宿主在加载时提供。
安装后无需源码仓库或 Docker。引擎把内置脚本同步到 `$DSH_HOME/nestwatch/workspace/`，
可在驾驶舱“巡检配置”页编辑清单。

- Web 界面：设置 → 插件 → 添加插件 → 选择该 tarball
- CLI：`dsh plugin --profile web add web/dist/homelab-harness-0.3.2.tgz`。桌面版也可以在完全退出应用后使用自带 CLI 和 `--profile desktop` 安装，再重新打开应用。

桌面环境须提供所选模块依赖的命令行工具和凭据。TP-Link 巡检使用包内 CLI 和宿主 PATH 上的 Node，
忽略外部 `NESTWATCH_TPLINK_COLLECTOR` 设置。所有 AP 共用 DSH 凭据引用 `NESTWATCH_TPLINK_PASSWORD`。
通过 DSH 的 `ctx.credentials.set` 保存或轮换，下一次巡检生效。DSH 托管值优先，未设置时按宿主的
环境变量和 dotenv 规则解析，已有 Compose 注入仍可使用。插件不读取旧部署目录或直接读写凭据文件。

生产只读边界由 composition 显式保证，而非假设：`cordis.prod.yml` 逐行禁用 base
profile 注册的 Shell（`tool-bash`/`tool-pwsh`/`shell-env`/sandbox）、文件与编辑
（`tool-fs`/`tool-fs-search`/`tool-skill`/`skill-filesystem`）、
Web Fetch 和 DeepSeek 专用搜索 provider（`web-search-deepseek`）、子 Agent、Agent Team 与后台作业
（`tool-subagent*`/`agent-team`/`tool-agent-team`/`subagent-*-in-process`/`tool-workflow`/`tool-jobs`）行，
并关闭默认随请求上报插件清单的 `plugin-package-inventory-deepseek`。dsh 0.2.1 起模型工具由
`dsh-agent-preset-registry` 的显式声明提供：host 层 `tool-web` 保持禁用，
`homelab-readonly` preset 以仅搜索配置恢复 `tool-web`（`web_search` 开启、
`web_fetch` 关闭），并通过包 id `@homelab/harness/tools` 引用 Homelab 工具，
不依赖镜像内绝对路径。生产 profile 同时禁用 `preset-standard`/`preset-chat`/`preset-ptc`/
`preset-minimal`/`preset-cordis` 并清空其插件清单，避免从 preset 切换面板提权。

采集引擎在宿主进程内执行子进程，这是相对独立 Collector 容器的边界变化：凭据目录只读
挂载给宿主、子进程只执行 inventory 白名单脚本、子进程能力不暴露为 Remote 或模型工具。
完整条款与缓解见 [AGENTS.md](../AGENTS.md) 的“宿主边界”一节。

生产和开发 profile 的搜索实现使用 dsh 自带的 DeepSeek 专用搜索 provider
（`web-search-deepseek`，provider id `deepseek-official`），通过 DeepSeek Anthropic 兼容
端点的 `web_search_20250305` 原生 server tool 获取结构化结果。它复用设置页 Models 中
存储的 `DEEPSEEK_API_KEY` 凭据引用，无需为搜索单独配置密钥；此前由
`@homelab/harness/web-search-anthropic` 插件承载 MiniMax 参数的方案已于 2026-09-19 移除。

NestWatch 自 0.3.0 起使用 DSH 原生主区工作台，通过 `sidebar.panellist` 与 `main` 注册。
左侧「巢巡」与插件等入口同级，默认展示设备列表；异常、站点、拓扑、硬盘、备份与同步、
DNS 和巡检历史通过紧凑导航切换。设备状态计数可直接筛选列表；节点详情在主区内打开，
宽屏左侧保留设备索引供连续切换，窄屏使用单栏并可返回设备列表。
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

## 生产部署前提

Compose 默认只发布 `127.0.0.1:3080`（`BIND_ADDR` 变量控制绑定地址）。
实测结论：纯 LAN HTTP 直连不可用——非 localhost 的 HTTP 源不是浏览器安全上下文，
`crypto.randomUUID`/`crypto.subtle` 缺失导致 dsh 连接握手失败，工作区、会话与 Agent
预设均无法加载，外部入口必须提供 TLS。

Harness 容器以只读根运行。dsh 0.2.1 的原生插件加载器默认把预编译二进制缓存到
`/tmp`，在只读根 + tmpfs 下会 mmap 失败；Compose 已设置
`NARB_DISABLE_NATIVE_CACHE=1`，直接从镜像内加载固定二进制。

典型入口：TLS 反代（示例中的 `lab-proxy` Nginx）终止 `https://harness.example.com` 并透传
WebSocket，再反代至部署主机的 harness:3080；部署主机运行目录的 `.env` 设
`BIND_ADDR=0.0.0.0` 使上游可达。配置参照
[Nginx 模板](deploy/nginx/harness.example.conf)（其中 Basic Auth 两行默认注释）。
trustedHosts 由 `NESTWATCH_TRUSTED_HOSTS` 配置（逗号分隔的精确域名/IP），
例如 `harness.example.com`；未配置时仅保留 dsh 原生回环入口。任何公网入口仍必须先补齐认证设计。

注意 dsh 0.2.1 的 token 认证同样作用于该入口：升级后首次打开
`https://harness.example.com` 会返回 401，需要从 harness 容器日志取
`?token=` 链接，将主机部分替换为 `https://harness.example.com/?token=...` 打开，
完成一次登录写入 Cookie（token 不绑定 Host，Cookie 会签发给请求携带的域名）。
此后同一浏览器直接访问裸域名即可：Cookie 有效期 365 天且随 `/data` 卷持久化，
harness 重启不失效；只有过期、换浏览器或 `/data` 卷重置时才需重新取 token。

### 单服务 Compose

生产 Compose（`web/docker-compose.yml`）只有两个服务：

- `harness`：NestWatch 宿主 + 插件内采集引擎，非 root（`10002:10001`）、只读根、
  `cap_drop: [ALL]`、`no-new-privileges`、`/tmp` tmpfs。
- `volume-init`：一次性把 `harness-data`（`/data`）与 `collector-data`
  （`/data/nestwatch`）chown 给 `10002:10001`，只保留 `CHOWN` capability。

卷与挂载：

| 挂载 | 内容 |
| --- | --- |
| `harness-data:/data` | `DSH_HOME`：配置、凭据、profiles、Cookie 签名密钥 |
| `collector-data:/data/nestwatch` | `NESTWATCH_DATA_DIR`：历史 `collector.db`（schema v6，升级直接复用） |
| `${SSH_DIR}:/home/harness/.ssh:ro` | 巡检私钥与 `known_hosts`（只读） |
| `${KUBECONFIG_FILE}:/home/harness/.kube/config:ro` | 只读 kubeconfig |

构建阶段将脚本和模板打包进插件。运行时镜像只需该插件包、DSH 和巡检工具链
（`bash`、`openssh-client`、`kubectl`、`jq`、`curl`、`dnsutils`）。
`NESTWATCH_DATA_DIR=/data/nestwatch` 复用已有数据卷。

生产镜像由 GitHub Actions 在同一提交通过 Verify 后发布到 GHCR，只发布
`ghcr.io/<owner>/dsh-homelab-inspector/harness`（`<owner>` 为仓库所有者）。生产 `.env` 必须显式设置 `HARNESS_IMAGE`，
选择实际的 `sha-<7位提交>` 标签或 `@sha256:` digest；示例中的 `sha-FIXME` 必须替换。
Compose 只校验变量非空，固定版本由部署配置负责。生产 Compose 只引用镜像，不含
`build` 配置；本地构建仅由 `web/docker-compose.build.yml` 显式覆盖启用。

部署主机不需要仓库代码。只保留一个运行目录（部署时必须显式设置
`NESTWATCH_DEPLOY_DIR`），其中有 `compose.yml` 和权限为 `0600` 的 `.env`；
SSH 目录与 kubeconfig 通过 `.env` 挂载，数据继续使用 Compose 命名卷。首次配置可参考
[通用环境变量示例](deploy/harness.env.example)。

镜像更新由 GitHub Actions 发布后另行拉取；`mise run deploy` 只负责把
`web/docker-compose.yml` 同步到部署主机、按 `deploy/harness.env.example`
增补 `.env` 中缺失的键（不覆盖已有值），然后 `docker compose up -d` 重建容器，
不再执行 verify 门禁或 GHCR 登录/拉取。需要完整验证门禁时单独执行 `mise run verify`。
目标主机 `NESTWATCH_DEPLOY_HOST` 与运行目录 `NESTWATCH_DEPLOY_DIR` 都必须显式设置，没有默认值，例如
`NESTWATCH_DEPLOY_HOST=deploy-host NESTWATCH_DEPLOY_DIR=/path/to/homelab-harness mise run deploy`。

部署前备份、镜像版本核对、恢复检查、失败回滚和 LKG 保留清单见
[部署、备份、升级与回滚 Runbook](../docs/ops-deployment-backup-upgrade-rollback.md)；其中明确区分
本机证据与待 Homelab 真机操作，本仓库不把备份/恢复演练伪装成已完成。

### SSH 与凭据

SSH 必须选择一种非交互方式：挂载无 passphrase 私钥，或把宿主 `SSH_AUTH_SOCK`
挂载进容器并传入同名环境变量。`known_hosts` 随 SSH 目录只读挂载；部署前先从可信网络
连接所有别名写入它。镜像全局启用 `BatchMode yes` 和 `StrictHostKeyChecking yes`，
未知主机将立即失败，禁止关闭 Host Key 校验。

采集引擎以 harness 用户（uid `10002`、gid `10001`）执行 `ssh` 与 `kubectl`，
所以 `SSH_DIR` 目录与私钥必须对该 uid 可读，否则 `ssh` 会因 owner/mode 校验拒绝使用：

```sh
sudo chown -R 10002:10001 /path/to/harness-ssh
sudo chmod 600 /path/to/harness-ssh/id_*
sudo chmod 644 /path/to/harness-ssh/known_hosts
```

不要用放宽权限或关闭主机密钥校验来绕过该检查。模型凭据（`DEEPSEEK_API_KEY`）与采集凭据
分开注入，Harness 不挂载 Docker Socket，也不再挂载整个仓库源码。

生产 Harness 不预置第三方模型；当前使用设置页配置的 DeepSeek 官方模型
（`deepseek-official`）。如需把密钥注入为环境变量，可写入部署主机运行目录的
`.env`（该文件不提交）：

```sh
DEEPSEEK_API_KEY=sk-...
```

密钥只注入 Harness 容器；未注入时由设置页存储的凭据解析。Web Search 同样复用该
`DEEPSEEK_API_KEY` 凭据引用。MiniMax Code Plan / MiniMax M3 预置已于 2026-09-19 移除。

0.2.1 的 web-server 拒绝通配地址；`scripts/start-prod.js` 探测容器第一个非回环
IPv4（可用 `NESTWATCH_BIND_ADDRESS` 覆盖）并通过 `--host` 注入 webStartup，
`cordis.prod.yml` 的 webserver 行原样透传该值。启动脚本同时将
`NESTWATCH_TRUSTED_HOSTS` 注入 connection 的 `trustedHosts` 白名单。回环 Host（localhost/127.0.0.1）
由 dsh 原生允许，开发无需加入列表。

## 验证

```sh
mise run build
mise run test
mise run test-ui
mise run docker-smoke
```

验证按变更范围分级，避免在开发态 Agent 会话内执行不必要的重验证：

- 每次代码改动：`mise run build` + `mise run test`（Harness 单元/边界/引擎测试、
  `web/tests/jsonl-contract.sh` 与 `tests/check-entrypoints.sh`）。
- 交互行为、布局或视觉结果变更时：追加 `mise run test-ui`；纯文案、样式微调可跳过。
  UI 验收同时关闭定时巡检与保护来源后台刷新，不触发真实设备巡检。
- Dockerfile、Compose、Host 信任或部署脚本变更时：追加 `mise run docker-smoke`；
  本机 Docker 不可用时记录为未验证。
- CI（`.github/workflows/verify.yml`）在 push 与 PR 时执行 `mise run verify-ci`：
  静态检查（全部 `check.sh` 与部署脚本的 `bash -n`）、build、test。浏览器验收依赖本机
  Chrome，不进 CI。
- `mise run verify` 是部署前完整门禁（verify-ci + test-ui），由人在部署前手动执行；
  `mise run deploy` 只同步 Compose 并重建容器，不执行 verify。开发态 Agent 的自主进化
  迭代流程见 [自主进化闭环](../docs/autonomous-evolution-loop.md)。

Docker 冒烟覆盖镜像构建、容器启动、token 登录、Host 信任栅栏 403，以及引擎真实启动
证据（读取引擎自己写的 `/data/nestwatch/collector.db`：schema v6 + 来自
`/data/nestwatch/workspace/inventory.yaml` 的 active 配置快照）。Typert Remote 只经 WebSocket `/api` 通道提供，
容器内没有可用的 HTTP RPC 入口，因此冒烟不直接调用 `homelab/engine-status`；Remote 契约由
`packages/harness/test/collector/engine.test.js` 覆盖。在 arm64 Docker 主机还会构建并实际
启动 `linux/amd64` 镜像（紧急调试可用 `DOCKER_SMOKE_SKIP_AMD64=1` 跳过）。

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
`NESTWATCH_PROMETHEUS_URL` 与 `NESTWATCH_LOKI_URL` 直连只读 API；数据源凭据只在 Harness
容器环境里。AI 默认先读取摘要，再用时间、字段/标签、数值或文本范围下钻原始数据。节点与
数据源的关联只来自 `inventory.yaml` 的显式 `observability` selector，引擎会验证 target 与
selector 的绑定，未登记的节点不会按地址自动猜测。Prometheus 摘要最长 365 天，Loki 趋势
最长 30 天、原始日志最长 6 小时；响应中的 `warnings`、`truncated` 和 `complete` 是完整性边界。
可选的 `NESTWATCH_GRAFANA_URL` 填 Grafana 根地址；配置后节点详情显示“在 Grafana Explore 打开”
链接，不配置则不显示该链接。

### 可视化巡检配置

驾驶舱“巡检配置”页可以编辑站点、节点（含坐标与可观测性 selector）、服务、巡检绑定、
保护任务与连线；保存时服务端校验、生成 `checks/*/*.conf` 并热重载，无效配置不落盘。
高级 YAML 编辑与“恢复默认”在同一个页面；AI 辅助会按当前 inventory 结构生成草稿，粘贴回
高级编辑器后仍需校验保存。配置写入是 NestWatch 内部状态，不改变生产 Agent 的只读工具集。

配置文件位于 `$DSH_HOME/nestwatch/workspace/inventory.yaml`（容器为
`/data/nestwatch/workspace/inventory.yaml`）；插件升级只刷新脚本，不覆盖用户配置。

### 调度开关

`disableScheduler: true` 或 `NESTWATCH_DISABLE_SCHEDULER=1` 都会关闭定时调度；`disableProtectionRefresh: true` 或 `NESTWATCH_DISABLE_PROTECTION_REFRESH=1` 关闭后台保护来源刷新。环境变量只加严
（显式 `false` 不能覆盖它）；关闭后手动 `run` 仍可用。UI 验收与只想看界面时用
`NESTWATCH_DISABLE_SCHEDULER=1 mise run dev`，不会触发真实设备巡检。

Go/TS 对拍资产（`packages/harness/scripts/collector-{oracle,parity}.js`、
`packages/harness/test/fixtures/collector-parity/` 与 `test/collector/parity.test.js`）保留
用于历史基线回归：Go 源码已在 Phase 4 删除，oracle 在缺源码或缺 Go 工具链时给出可读错误并
以非 0 退出，parity 测试据此 skip（明确原因，不当成通过）。对拍需要额外安装 Go 工具链并检出
Phase 3 之前的源码，默认 CI 与日常门禁不跑。
