# dsh-homelab-inspector 仓库协作指南

本文件记录 Agent 在仓库中工作的长期约定、代码入口和验证要求。设计与运维说明放在 `docs/`，不在这里维护 TODO 或重复历史报告。这是公开仓库：真实站点清单、部署快照和带环境信息的验收证据保存在私有配置库，不进入本仓库。

产品内部名称仍为 NestWatch（巢巡）：环境变量前缀 `NESTWATCH_*`、数据目录 `$DSH_HOME/nestwatch` 与插件行 id `homelab-harness` 为兼容已有部署保持不变。npm 包名为 `dsh-homelab-inspector`（0.5.1 起，此前为 `@homelab/harness`）。

## 工作约定

- 优先使用中文。需要查找 API 或框架文档时使用 Context7。
- 修改前检查 `git status`，读取相关实现、调用方和测试；保留工作区已有改动，只处理当前任务所需内容。
- 判断已实现能力以源码、配置和测试为准；方案中的目标、预留类型或数据库表不等于已接线功能。
- 不确定就明确说明。未实际连接设备并执行采集，不得声称 Homelab 当前正常或异常；本地测试、fixture 和历史截图只证明各自覆盖的行为。
- 沿用现有分层与实现方式；只处理真实错误路径，不添加假想兜底、兼容层或预留抽象。测试必须能证明或证伪本次改动涉及的行为。
- Node 和 pnpm 通过 `mise` 使用，版本以 `mise.toml` 和 `mise.lock` 为准。需要 Python 辅助工具时使用 `uv`，不使用系统 Python、pip 或 conda 管理环境。
- Go 不是仓库工具链的一部分：采集器已并入插件，Go 源码与 Go/TS 对拍资产均已删除，历史留在旧仓库。

## 项目目标与权限边界

本项目（NestWatch）是以 DeepSeek Harness 为宿主的 Homelab 外部管控中枢，以插件形式安装进 DSH（生产为 DSH Desktop 的 `desktop` profile），采集、存储、投影与界面全部在 DSH 宿主进程内运行，没有容器部署或独立采集服务。优先完成“观察真实状态 → 诊断 → 触发只读巡检 → 验证结果 → 保留审计依据”的闭环，以及开发态 Agent 产生可审查变更的自主进化闭环。驾驶舱和视觉迭代应服务于这些目标或明确的运维需求。

- **运维 Agent**：使用插件 bundle（`web/packages/harness/cordis.bundle.yml`）中的 `homelab-readonly` preset，只有 persona、仅搜索的 Web Search 和已登记的 Homelab 只读工具。不得加入 Shell、文件编辑、Web Fetch、子 Agent、Agent Team 或后台作业能力；边界由该 preset 与 `test/harness.test.js` 的 preset 测试维护。这是 preset 级边界而不是整机锁定：用户 profile 中的其它 preset 仍有完整工具，Homelab 运维会话必须选择 `homelab-readonly`。bundle 只声明宿主插件与两个受限 preset，不得禁用或改写宿主的其它插件。
- **开发态 Agent**：在仓库中修改代码，使用 `cordis.dev.yml` 开发配置。Harness 自主迭代须完成构建、测试及必要的浏览器验证，默认止于可审查变更，不包含自行部署生产。
- **基础设施写操作**：重启服务、修改设备配置、恢复备份和自动修复尚未授权。扩展前须先设计并获得用户确认，包含类型化动作与目标白名单、审批、前置条件、超时、幂等、执行后验证、审计及回退；不得暴露任意 Shell 作为生产控制接口。
- **人工确认入口**：驾驶舱可以确认/取消确认异常，这是 NestWatch 内部状态更新，不改变原始异常级别和健康真值，也不代表允许设备写操作；生产 Agent 不得获得该确认工具。
- `web/packages/harness/src/diagnosis.js` 只有诊断契约，不是已上线的生产模型诊断入口。

### 宿主边界

插件运行在 DSH 宿主进程内（DSH Desktop 以登录用户身份运行），**宿主进程持有 SSH 私钥、kubeconfig 和子进程执行能力**：引擎执行 `checks/<组件>/check.sh` 与固定的只读备份命令，由它们调用 `ssh` / `kubectl` / 设备 HTTP API，使用当前用户的 `~/.ssh` 与 kubeconfig。没有容器隔离，因此下列约束必须同时成立：

- 子进程只执行插件内固定的脚本：由 inventory 组件推导出的 `checks/<组件>/check.sh`，以及 `src/collector/sources/backups.ts` 中按 provider 固定的只读备份脚本。参数只来自 inventory 校验过的 module/target，以及经 `src/collector/protection-params.ts` 按 provider 严格校验的 `protectionJobs[].params` 与覆盖对象 id；这些值以位置参数（`set -- '<quoted>'`）或 argv 传入，不拼进脚本正文。SSH alias 与 kubectl context 必须匹配 `SOURCE_PATTERN`，不能以 `-` 开头。不存在接受模型传入任意命令的接口。
- SSH 一律 `BatchMode=yes` 与 `StrictHostKeyChecking=yes`：巡检脚本把这两个选项放在可覆盖的 `SSH_OPTS` 之前（ssh 取第一次出现的值），备份来源由 `sshArgs` 固定传入；用户 `~/.ssh/config` 与 `SSH_OPTS` 都不能放宽。`test/registry.test.js` 守护该约束。
- 凭据不经模型、RPC 或浏览器可达：TP-Link 密码经 DSH 凭据服务只注入 TP-Link 脚本，其它脚本按组件环境变量白名单运行。
- `homelab-readonly` preset 的工具集只有 Homelab 只读工具与 Web Search；子进程能力不暴露为 Typert Remote 或 Agent 工具，网关只提供只读投影、只读诊断和只读巡检入队。

如果将来要突破以上任一条（例如把子进程或凭据读取暴露给模型、允许任意命令、在其它 preset 中挂载 Homelab 工具），必须先重新设计并取得用户确认。

## 架构与代码入口

```text
浏览器 → Harness Browser Bundle → Typert Remote（trusted-host 栅栏）
       → Harness Host 插件：dsh-homelab-inspector
           ├─ HomelabGateway：Remote → CollectorEngine（无 HTTP/Socket 中转）
           └─ CollectorEngine：调度 / 队列 / SQLite / 投影 / 来源采集
       → inventory 白名单巡检脚本（checks/<module>/check.sh）
       → SSH / kubectl / 设备 HTTP API
       → Scrutiny、Prometheus/Loki、Backup & Sync 来源
```

Node.js 负责 Harness Host、Typert Remote、采集引擎、存储、投影与界面；Bash/POSIX sh 负责异构设备巡检。`/v1` Unix Socket API、Go Collector、collector 容器与容器部署（Compose、镜像、生产 profile）都已删除，历史留在旧仓库。

| 路径 | 职责 / 修改入口 |
| --- | --- |
| `check.sh`、`Makefile`、`lib/check-modules.sh` | 经插件的 `inventory-gen.js --modules` 推导巡检组件与执行顺序（需先 `mise run build`），汇总最差退出码 |
| `checks/<组件>/` | 组件巡检脚本 `check.sh`、README、手写忽略规则示例 `*.conf.example`；目标清单 `*.conf` 由 inventory 生成，不入库 |
| `lib/check-output.sh`、`lib/check-jsonl.sh` | 文本输出、稳定检查标识与 JSONL 适配 |
| `inventory.example.yaml` | 虚构的示例清单（RFC 5737 地址、example.com），用于测试、演示与插件默认模板；真实 `inventory.yaml` 不入库 |
| `scripts/scan-site-data.sh` | 扫描待入库文件中的私网地址、私钥与私有黑名单（`NESTWATCH_SITE_DENYLIST`）命中 |
| `web/packages/harness/src/index.ts`、`src/types.ts` | Typert Remote 网关（`engine-status` 等 25 个方法）、请求/响应类型 |
| `web/packages/harness/src/collector/engine.ts`、`contracts.ts`、`config.ts` | 引擎生命周期与对外方法、Remote 契约类型、路径/超时解析 |
| `web/packages/harness/src/collector/{inventory,contract,config-snapshot}.ts` | inventory 解析与规范化、JSONL v2 契约、配置快照与审计 |
| `web/packages/harness/src/collector/{store,runner,executor}.ts` | SQLite（schema `homelab-inspector` v1）、巡检队列、子进程执行 |
| `web/packages/harness/src/collector/projection/` | overview / graph / history / protection 投影 |
| `web/packages/harness/src/collector/sources/` | Scrutiny、Prometheus/Loki、Protection、备份来源（`backups.ts`）、TP-Link 采集 |
| `web/packages/harness/src/registry/` | 组件注册表：`components.js`（展示数据，客户端共用）、`runtime.ts`（巡检设置与 provider 规则）、`sources.ts`（provider 与实现绑定）；设计见 `docs/component-model.md` |
| `web/packages/harness/src/collector/protection-params.ts` | 按注册表规则校验保护任务的 provider、`params`、覆盖对象与计划 |
| `web/packages/harness/src/collector/inventorygen.ts`、`scripts/inventory-gen.js` | 从 inventory 生成或校验模块目标清单 |
| `web/packages/harness/scripts/tplink-collector.js` | TP-Link 本地 Web API 采集 CLI |
| `web/packages/harness/src/tools.ts` | 运行态 Agent 工具登记 |
| `web/packages/harness/src/client/` | React 驾驶舱、projection store、RPC 白名单与展示组件 |
| `web/packages/harness/test/`、`scripts/browser-acceptance.js` | Harness 单元/边界测试、采集引擎测试与浏览器验收 |
| `tests/`、`web/tests/` | 根巡检入口与 JSONL 契约测试 |
| `web/packages/harness/scripts/pack-bundle.js`、`bundle-deps.js` | 生成分发用 `package.json` 并打包 `web/dist/dsh-homelab-inspector-<version>.tgz`（npm 与 GitHub Release 发布的就是它） |
| `web/packages/harness/scripts/check-package.js` | 检查 tgz：入口、bundle patch、资源、导入、无 `.conf`、`engines.dsh` 为范围、dsh 包只作 peer、`repository.url` |
| `.github/workflows/release.yml` | `v*` 标签：跑 verify-ci 与打包检查，用 npm 可信发布发布 tgz 并创建 GitHub Release |
| `docs/` | 设计与运维说明（示例使用虚构站点） |

## 修改规则

### 巡检与 inventory

- 站点数据不入库：不得提交真实 IP、主机别名、域名、账户、云盘/任务名或设备型号。测试、演示与文档统一使用 `inventory.example.yaml` 的虚构名称，地址用 RFC 5737（`192.0.2.0/24`、`198.51.100.0/24`、`203.0.113.0/24`），域名用 `example.com`。提交前运行 `scripts/scan-site-data.sh`（CI 门禁包含它）；有私有黑名单时设置 `NESTWATCH_SITE_DENYLIST`。
- 本地根入口巡检使用仓库根的 `inventory.yaml`（被 `.gitignore` 忽略，可从示例复制或链接私有配置库），生成的 `checks/*/*.conf` 与手写忽略规则同样被忽略。测试不得依赖它们：需要清单时读取 `inventory.example.yaml`，需要 conf 时在临时目录生成。
- inventory 为 schema v3：节点与服务用 `components` 声明运行的系统，巡检目标由此推导，没有手写的 `checks`。调整目标时先修改 inventory 中的 `components`，运行 `mise run inventory-dry-run` 查看生成内容，再按任务需要运行 `mise run inventory-write`，最后运行 `mise run inventory-check` 检查语义一致性。
- 目标清单按模块 renderer 生成，不假定所有 `.conf` 都是同一种两列表格；TP-Link 和 Scrutiny 有各自字段语义。忽略规则等非目标配置不属于生成器输出。
- 每类系统是注册表中的一个组件。新增或修改组件时，在 `registry/components.js` 与 `registry/runtime.ts` 各登记一处，巡检脚本放在 `checks/<组件 id>/`，provider 实现由 `registry/sources.ts` 绑定；执行器、生成器、校验和界面都从注册表派生，不得在别处另建按系统硬编码的表。`test/registry.test.js` 保证各处一致；不要在根入口再维护一份固定模块列表。
- 新增或修改备份来源时，远端脚本固定写在 `sources/backups.ts`；站点差异只能新增 `registry/runtime.ts` 中该 provider 声明的字段，配格式校验，并在 `test/collector/backups.test.js` 覆盖“值只经位置参数传入、脚本正文不含参数值、非法值不启动子进程”。
- 本地巡检脚本兼容 Bash 3.2，禁止关联数组；远端脚本兼容 POSIX sh（BusyBox ash / Debian dash）。远端 Shell 采集每个目标使用一次 `ssh "$host" 'sh -s'`，输出 `KEY=VALUE` 并以 `COLLECT_DONE=1` 结束。
- Shell 使用 2 空格缩进和 snake_case 变量；阈值允许环境变量覆盖。需要在循环中累计 `mark`/`bump` 状态时使用进程替换，避免管道子 Shell 丢失状态。
- 保持文本/ANSI、`--format=jsonl` 和退出码兼容：`0` OK、`1` WARN、`2` FAIL/不可达/执行异常。某模块 WARN/FAIL 不得阻止后续模块执行。
- 保持稳定 `checkId`、事件顺序、显式 `error` 和退出码一致性；有实际处理价值的条件才告警，信息数据使用说明行。

### 采集引擎与 Harness

- 引擎是 `dsh-homelab-inspector` 插件的一部分：`apply()` 总是启动 `CollectorEngine`，网关 Remote 方法直接委托 `ctx.nestwatchCollector`。不存在 HTTP/Socket 采集路径、`engine` 迁移开关或 `collectorEndpoint` 设置。
- 配置只走插件 `Config` 与环境变量：`repoRoot`/`NESTWATCH_REPO_ROOT`、`dataDir`/`NESTWATCH_DATA_DIR`、`inventoryPath`（仅插件配置，默认 `<repoRoot>/inventory.yaml`）、`checkTimeoutSeconds`、`disableScheduler`、`disableProtectionRefresh`/`NESTWATCH_DISABLE_PROTECTION_REFRESH`、`NESTWATCH_GRAFANA_URL`（可选，节点详情的 Grafana Explore 跳转）与数据源凭据。密钥只走环境变量，不进配置文件、日志或错误信息。
- 调度开关：插件配置 `disableScheduler: true` 或环境变量 `NESTWATCH_DISABLE_SCHEDULER=1` 都会关闭调度；环境变量只加严，显式 `false` 不能覆盖它（`src/collector/config.ts` 与 `test/collector-config.test.js` 覆盖该行为）。
- 数据展示和诊断保留 `runId`、采集时间、`checkId`、`configVersion` 等证据；明确区分当前投影、历史数据、stale、缺失与采集失败，不能将无数据默认成正常。引擎错误用显式错误（`EngineUnavailableError`、`EngineRequestError`）表达，不静默返回空数据。
- 数据库不兼容 NestWatch 旧库，也不附带迁移：`store.ts` 只接受 schema 标识 `homelab-inspector` 与当前版本，遇到其它库显式报错并停止，不升级、不删除。修改持久化模型前先与用户确认是否需要迁移；需要时在 `store.ts` 中按版本新增迁移并补测试，不得静默重建或删除已有库。
- 可观测性查询使用 inventory 中的显式 selector 绑定，不按地址猜测节点关联；保留 `warnings`、`truncated`、`complete` 等完整性信息。
- 展示组件通过 props 消费 projection store 的投影，网络调用统一经过 `src/client/homelab-api.js` 白名单；组件不得直接访问引擎、store 工厂或 Typert 产物。边界测试位于 `test/boundary.test.js`（相对 Harness 包）。
- 设置页只读展示 `homelab/engine-status` 的真实状态（引擎状态、路径、inventory 摘要、最近 run、下次计划、错误），不再保存连接地址。
- 插件自带巡检资源：包内 `resources/`（由 `inventory.example.yaml` 生成的默认 `inventory.yaml`、`check.sh`、`lib/`、`checks/`，不含任何 `.conf`）由 `scripts/sync-resources.js` 在构建时生成；手写忽略规则放在 `workspace/checks/<module>/`；引擎启动同步到 `dataDir/workspace/`，用户配置写 `workspace/inventory.yaml`，生成的 `checks/*/*.conf` 也在 workspace，升级不覆盖用户配置。
- 可视化配置走 `config-read`/`config-validate`/`config-save`/`config-reset` 四个 Remote：只由驾驶舱 UI 调用，不注册为 Agent 工具；保存时校验、原子写入、重生成 conf 并热重载，无效配置不落盘。
- AI 草稿使用无工具 preset `homelab-config-draft`（只挂 persona），只生成文本草稿、不写文件；草稿仍需用户粘贴到高级 YAML 校验后保存。
- UI 迭代不得为展示便利破坏引擎、JSONL 或 inventory 契约；派生逻辑放在组件之外，并按真实行为测试。
- Typert 和 Browser Bundle 由包内构建脚本生成到 `web/packages/harness/lib/`；修改源码后重新构建，不直接编辑生成产物。

## 命令与验证

在仓库根目录运行：

| 命令 | 用途 |
| --- | --- |
| `mise install`、`mise run install` | 安装锁定工具链和 Web 依赖 |
| `mise run dev` | 启动 Harness 开发环境（采集引擎随插件启动，会执行采集任务） |
| `mise run build` | TypeScript、Typert、Browser Bundle 与采集引擎产物 |
| `mise run test` | Harness 单元/边界测试、JSONL 契约与根巡检入口测试 |
| `mise run inventory-dry-run` / `inventory-write` / `inventory-check` | 预览 / 写入 / 校验目标清单（依赖 `mise run build` 产物） |
| `mise run test-ui` | Playwright 桌面与手机验收；依赖本机 Chrome，可用 `PLAYWRIGHT_CHROME_PATH` 指定 |
| `mise run scan-site-data` | 站点数据与密钥扫描 |
| `mise run package` | 打包到 `web/dist/` 并运行 `check-package.js`（依赖 `mise run build` 产物） |
| `mise run verify-ci` | 静态检查、站点数据扫描、build、test、package；不含浏览器验收 |
| `mise run verify` | 部署前完整门禁：静态检查、站点数据扫描、build、test、package、test-ui |
| `make check` / `make openwrt-check` | 真实全量 / 单模块巡检 |
| `./checks/openwrt/check.sh lab-router` | 真实单目标巡检；加 `--format=jsonl` 可验证 JSONL 模式 |

按改动范围验证：

- **纯文档**：核对路径、命令、事实依据与 diff，不必运行构建或设备巡检。
- **采集引擎、共享契约或 Harness**：至少运行 `mise run build` 和 `mise run test`。
- **UI 交互、布局或视觉结果**：追加 `mise run test-ui`，新增交互应补充对应桌面/手机断言。
- **插件打包或安装配置**（`package.json` 的 `files`/`dsh`/`engines` 字段、`cordis.bundle.yml`、`scripts/pack-bundle.js`、`bundle-deps.js`、`check-package.js`、`sync-resources.js`）：运行 `mise run package` 检查 tarball 内容，并在 DSH Desktop 中安装验证引擎启动；无法安装时记录为未验证。`engines.dsh` 只设下限（构建和测试所用的 DSH 版本），不用 `^`：DSH 用 `semver.satisfies` 检查它，0.x 的 `^` 会拒绝下一个 minor。
- **巡检脚本**：对修改脚本执行 `bash -n`；对模块清单全部真实目标验证文本/JSONL；临时调整阈值验证 WARN/FAIL，并确认根入口不会短路。设备不可达或无法执行时，明确列出未验证项，不能用 fixture 替代真机结论。
- **inventory / 生成器**：先 `mise run build`（生成 `lib/collector`），再执行 `mise run inventory-check`。

CI 配置以 `.github/workflows/verify.yml` 与 `release.yml` 为准，不发布镜像。发布只经 `v*` 标签触发 `release.yml`（版本号须与 `web/packages/harness/package.json` 一致），推送标签前先跑 `mise run verify`；不要从本机手动 `npm publish`，首次发布引导除外。安装到 DSH Desktop 前先跑完整门禁 `mise run verify`；验证失败不得安装。常规迭代无需额外生成报告和截图归档，按里程碑或用户要求记录证据即可。

## 凭据与部署

- 不提交密钥、密码、模型凭据、kubeconfig 或含秘密的输出；inventory 只存声明性配置。
- 部署方式只有插件 bundle：完全退出 DSH Desktop，用应用自带 CLI `dsh plugin --profile desktop add dsh-homelab-inspector` 从 npm 安装（以后可在插件页更新）；验证未发布的构建时用 `mise run package` 打包，再 `add <tgz 绝对路径>`。不使用 Docker、Compose 或镜像。
- 数据在 `$DSH_HOME/nestwatch`（默认 `~/.dsh/nestwatch`）：`collector.db` 与 `workspace/`。数据库不兼容 NestWatch 旧库；从旧版本切换时退出应用，把旧目录整个移走备份，再把转换好的配置放进新 `workspace/`。不得删除用户数据目录。
- TP-Link 密码用 DSH 凭据引用 `NESTWATCH_TPLINK_PASSWORD`；Prometheus/Loki/Grafana 与调度开关等设置从宿主进程环境读取，DSH 启动时会加载 `$DSH_HOME/.env`。模型凭据由 DSH 自身管理，与采集凭据分开。
- 宿主机需要巡检脚本用到的 `bash`、`ssh`、`kubectl`、`jq`、`curl`、`dig` 与 PATH 上的 `node`；SSH 使用当前用户的配置与 `known_hosts`，不得为了让巡检通过而关闭主机密钥校验。
- DSH Web 入口默认只监听本机；非 localhost 浏览器入口需要 TLS，不得直接向公网暴露，任何公网入口必须先完成认证设计。具体主机、地址与历史证据查阅私有配置库，不能从配置推断当前部署状态。

## 文档导航与交付

- [web/README.md](web/README.md)：本地运行、Harness 集成、配置与部署说明。
- [docs/collector-api.md](docs/collector-api.md)：插件内采集引擎的 Remote API 与语义；变更时与实现核对。
- [docs/collector-in-plugin-design.md](docs/collector-in-plugin-design.md)、[docs/collector-in-plugin-implementation.md](docs/collector-in-plugin-implementation.md)：并入插件的设计与实施记录（已实施）。
- [docs/collector-in-plugin-review.md](docs/collector-in-plugin-review.md)：多角度复核与遗留问题（本地边界）。
- [docs/inspection-config-design.md](docs/inspection-config-design.md)：插件自带巡检与可视化配置设计。
- [docs/verification-plan.md](docs/verification-plan.md)：全面验证计划与覆盖矩阵（含未覆盖项与前置条件）。
- [docs/autonomous-evolution-loop.md](docs/autonomous-evolution-loop.md)：开发态 UI 迭代与证据归档。
- [docs/dns-control-plane.md](docs/dns-control-plane.md)、[docs/protection-control-plane.md](docs/protection-control-plane.md)：领域语义与采集依据。
- [docs/ops-deployment-backup-upgrade-rollback.md](docs/ops-deployment-backup-upgrade-rollback.md)：DSH Desktop 安装、备份、升级和回滚流程。

提交使用 Conventional Commits，例如 `fix(collector): preserve anomalies on target error`。交付或 PR 说明实际修改、已执行验证、未执行的实时检查及原因；只有验证完成才能登记为完成，且保留本地、fixture 或真机证据的环境边界。
