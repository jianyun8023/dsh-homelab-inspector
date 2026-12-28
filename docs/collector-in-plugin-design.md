# 采集器并入 DSH 插件设计

> 历史记录：本文描述 NestWatch 把 Go 采集器并入插件的过程，其中的 schema v6、迁移路径、Go/TS 对拍资产与容器部署（Compose、镜像、容器冒烟与部署脚本）已不再适用。当前数据库与升级约定见 [AGENTS.md](../AGENTS.md) 与 [组件模型设计](component-model.md)，运行方式见 [DSH Desktop 运行手册](ops-deployment-backup-upgrade-rollback.md)。

状态：**已实施（Phase 0–4 完成）**。本文保留方案与决策记录；最终架构、验证范围与
未验证项见文末 §11，实施细节见 [collector-in-plugin-implementation.md](collector-in-plugin-implementation.md)。
当前对外 API 以 [collector-api.md](collector-api.md) 为准。

## 1. 目标

把现在独立运行的 Go Collector（独立进程、独立容器、Unix Socket API、18400 桥接）
变成 `dsh-homelab-inspector` 插件内部的一部分：安装/部署一个 DSH 插件即拥有采集、存储、
投影和 API，不再有第二个服务。

可验收的判断标准：

1. 删除 collector 容器、collector-socket 卷、`NESTWATCH_COLLECTOR_*` 环境变量和
   `collectorEndpoint` 设置后，驾驶舱、`homelab_*` 工具和 Agent 行为与现在等价。
2. 历史数据不丢：沿用现有 SQLite schema 版本与数据文件，升级路径连续。
3. 桌面版不需要任何额外进程、端口或 SSH 隧道即可工作。
4. 生产从两个容器收敛为一个，且仍保持非 root、只读根、cap_drop、凭据只读挂载。
5. 失败语义不变：引擎未就绪、inventory 无效、执行失败、无数据、stale 必须可区分，
   不能用缓存或 fixture 冒充正常。

非目标：不改变巡检脚本（`checks/*/check.sh` 仍是 Bash）、不改变 JSONL 契约、
不改变驾驶舱的展示语义、不给生产 Agent 增加 Shell/文件/设备写能力。

## 2. 现状与规模

```text
浏览器 → Browser Bundle → Typert Remote → Harness Host
       → collectorRequest → /v1 Unix Socket → Go Collector
       → inventory 白名单脚本 → SSH / kubectl / HTTP API
```

Go 源码（不含测试）约 9.1k 行，Shell 巡检 2.9k 行：

| 包 | 源码行 | 职责 |
| --- | --- | --- |
| `internal/store` | 1593 | SQLite（12 张表、schema v6、迁移、保留策略） |
| `internal/projection` | 1107 | overview / graph / protection 投影、历史分桶、回放 |
| `internal/protection` | 1346 | PBS / ArgoCD / Reflector / Scrutiny 来源 |
| `internal/api` | 1092 | `/v1` HTTP 路由、JSON 编解码、错误码 |
| `internal/observability` | 848 | Prometheus / Loki 类型化查询 |
| `internal/scrutiny` | 789 | Scrutiny API 客户端 |
| `internal/tplink` | 701 | TP-Link 本地 Web API（独立二进制） |
| `internal/config` | 513 | 配置与 inventory 快照、config version/digest |
| `internal/runner` | 469 | 队列、进程执行、超时、输出上限 |
| `internal/inventorygen` | 450 | 从 inventory 生成模块目标清单 |
| `internal/model` / `internal/inventory` / `internal/contract` | 995 | 共享模型、校验、JSONL 契约 |
| `internal/action` | 161 | 内部动作骨架，未接线 |

Go 测试约 5.4k 行，是当前契约的主要规格来源。桌面 dsh 宿主运行时实测为
Node 24.21.0（SQLite 3.53.4，`node:sqlite` 可用），生产镜像为 Node 24.24.0，
因此纯 TS 实现不需要原生模块。

上一轮为桌面版补的 `NESTWATCH_COLLECTOR_TCP_ADDR` 回环桥接与
`web/docker-compose.desktop.yml` 是本设计的临时补丁：方案落地后这些都会删除，
桌面插件直接在本进程内采集。

## 3. 必须保留的不变量

- JSONL marker-v2 契约、`checkId` 命名、退出码 0/1/2、文本输出兼容。
- Typert Remote 的方法名与返回结构（客户端与工具零改动）。
- SQLite 表结构与迁移版本连续；保留策略（明细 365 天、原始输出 30 天）。
- 投影真值语义：`stale`、`unmonitored`、显式 `error`、`runId`/`configVersion` 证据。
- inventory 单一来源；生成器语义与 `inventory-check`。
- 生产模型工具集：仍然只有 `homelab-readonly` preset。

## 4. 三种可行架构

| | A. 纯 TS 重写进插件 | B. 插件托管 Go 子进程 | C. Go 改 stdio RPC |
| --- | --- | --- | --- |
| 进程数 | 1（宿主）+ 巡检脚本 | 2（宿主 + collector） | 2 |
| 独立部署单元 | 无 | 无（插件启动/监督） | 无 |
| 桌面分发 | 只有 JS，随插件 tarball | 需要 3 个平台二进制（约 45MB） | 同 B |
| SQLite | `node:sqlite` | 原样保留 | 原样保留 |
| 重写量 | 约 9.1k 行 + 测试等价 | 生命周期/打包/平台矩阵 | 同 B + RPC 改造 |
| 测试复用 | 需把 Go 规格翻译成 node:test | 全部复用 | 全部复用 |
| 部署复杂度 | 单容器 | 单容器 | 单容器 |
| 主要风险 | 语义漂移、工期长 | 桌面二进制分发、仍是双进程 | 收益最小 |

结论：**终态选 A**。C 没有独立价值。B 只在“必须尽快去掉独立部署、但不接受重写”
时作为过渡；它会保留双进程和平台二进制，桌面体验仍不如 A。

## 5. 推荐路线：分阶段抵达 A

每个阶段都可以独立验收、独立回退。旧 Go 采集器在阶段 4 之前保持可用，
用于对拍和回退。

### Phase 0：基线与对拍框架（先做，1 个里程碑）

- 冻结 `/v1` 响应 golden：用真实/夹具 DB 生成每个端点的 JSON 快照。
- 建立“同一 SQLite 文件、两套引擎”对拍脚本：Go 写、TS 读；随后 TS 写、Go 读。
- 把 Go 测试里的关键 fixture（投影、异常、protection、history 分桶）导出成 JSON。

验收：对拍脚本能在 CI 跑通，输出差异可定位到字段。

### Phase 1：引擎骨架（只读路径）

- 插件内新增 `src/collector/`：`inventory`（解析+校验）、`store`（`node:sqlite`，
  schema v6 原样）、`contract`（JSONL）、`runner`（子进程+队列）、`config`（快照）。
- Typert Remote 的 `overview`、`inventory`、`graph`、`target`、`history`、`projection`
  改为调用引擎；HTTP 客户端 `collector-client.js` 保留但只用于“旧引擎”开关。
- 调度：启动补跑、小时边界、`RecoverInterrupted`。

验收：对拍 Phase 0 golden 全部一致；用真实 `checks/` 跑一次完整巡检，
落库结果与 Go 引擎逐行一致（含 `runId` 之外的字段）。

### Phase 2：投影与只读数据源

- `projection`（overview/graph/history/回放）、`scrutiny`（storage）、
  `observability`（metrics/logs 查询与完整性字段）。
- 保持 `warnings`、`truncated`、`complete` 语义。

验收：storage/observability 对拍一致；驾驶舱 `mise run test-ui` 通过。

### Phase 3：保护面与写入面

- `protection`（PBS/ArgoCD/Reflector/Scrutiny）、`anomaly` ack/unack、
  `config_snapshots`/`config_audit_events`、运行队列 API（`run`/`run-status`）。

验收：protection 投影与历史对拍一致；ack 语义与到期判定一致。

### Phase 4：收口（已完成）

- `tplink` 客户端与 `inventory-gen` 移植为 TS（`scripts/tplink-collector.js`、
  `scripts/inventory-gen.js`），`checks/tplink/check.sh` 改为调用 Node 助手。
- 删除 Go 模块、collector 镜像、socket 卷、`docker-compose.desktop.yml`、
  `NESTWATCH_COLLECTOR_*`、`collectorEndpoint` 设置与 18400 相关代码和文档。
- Compose 收敛为单服务；Dockerfile 合并工具链；AGENTS.md 边界条款重写。
- `src/index.ts` 删除 `engine` 开关与 `ENGINE_ROUTES` 的 http 分支，`apply()` 总是启动
  `CollectorEngine`，网关新增 `homelab/engine-status`；`src/collector-client.js` 与其测试删除。

验收：`mise run verify`、`mise run docker-smoke`、桌面实机安装验证（见 §11 的未验证项）。

### 建议的第一个 PR

只做 Phase 0 + Phase 1 的骨架，用开关控制，不改变生产默认行为：

1. `src/collector/` 落地 `store`（只读打开现有 DB）、`contract`、`runner`（可执行
   真实脚本但不接调度）、`inventory`。
2. 新增对拍脚本 `scripts/collector-parity.js`：同一 DB 文件，比较 Go `/v1` 响应与
   TS 引擎输出的 JSON。
3. 一个隐藏开关（例如 `NESTWATCH_ENGINE=ts`）让 Remote 走新引擎，默认仍走旧路径。
4. 不删任何 Go 代码、不改 Compose、不改客户端。

这样可以在真实数据上先验证 store/contract/runner 三个最容易出错的层，再决定后续阶段。

## 6. 关键技术设计

### 6.1 存储

- 使用 `node:sqlite` 的 `DatabaseSync`（桌面 Node 24.21 / 容器 Node 24.11 均可用，
  已实测建表读写、窗口函数、`strftime` 与 `PRAGMA foreign_keys`，现有保留策略 SQL
  可直接复用）。照搬 Go 侧 pragma：`foreign_keys=ON`、`busy_timeout=5000`、`journal_mode=WAL`。
- 保持现有表结构与 schema v6，迁移逻辑按现有顺序移植。
- 数据库位置：`DSH_HOME/nestwatch/collector.db`。生产把现有 `collector-data` 卷
  挂到 `/data/nestwatch`，历史无需导出导入。
- 单写者约束：一个数据目录只允许一个宿主实例；多实例共享目录会触发 SQLite 锁，
  在文档和启动检查中显式拒绝。
- 同步 API 会阻塞事件循环：先测量，长历史查询若影响 UI 轮询再迁到 `worker_threads`。
- 不新增 npm 依赖：`node:sqlite` 是内置模块，插件 tarball 仍然只有 JS。

### 6.2 巡检执行

- `child_process.spawn` 直接执行 `checks/<module>/check.sh --format=jsonl <targets>`。
- 保留 Go 侧行为：进程组（`detached` + 组信号）、16MB 输出上限、超时
  SIGTERM→2s→SIGKILL、串行队列、环境变量白名单（含模块阈值覆盖）。
- 生产 profile 禁用了 `shell-env`，因此这里不依赖 `ctx.shell`/`ctx.subprocess`，
  由宿主插件直接使用 Node 能力；这是安全边界变化的一部分（见 §7）。

### 6.3 API 与客户端

- 删除 HTTP 层：`/v1` 路由不再存在，Typert Remote 直接调用引擎。
- Remote 方法名与返回形状不变；`collector-client.js` 的 `collectorRequest` 在 Phase 4 删除。
- 新增只读诊断方法（例如 `engineStatus`）：数据目录、inventory 摘要、最近一次运行、
  下次计划、引擎错误；设置页用它替代“测试已保存连接”。

### 6.4 插件生命周期与配置

- `apply(ctx, config)` 内启动引擎，用 `ctx.effect` 注册关闭（停调度、杀子进程、
  关闭 DB）；异常必须让插件加载失败或进入明确的“引擎未就绪”状态，不能静默降级。
- 新配置项：`repoRoot`（默认 `NESTWATCH_REPO_ROOT` → 工作区根）、`dataDir`、
  `checkTimeout`、`disableScheduler`、`inventoryPath`（可选）。密钥仍走环境变量，
  不进配置文件。
- inventory 仍在启动时加载（保持“改 inventory 需重启”的现有语义）。

### 6.5 两种运行形态

- 桌面：插件随 tarball 分发引擎，`repoRoot` 指向仓库（含 `inventory.yaml`、
  `checks/`、`lib/`）；凭据使用当前用户的 SSH agent/kubeconfig。
- 容器：harness 镜像内置 `inventory.yaml`、`check.sh`、`lib/`、`checks/`，
  并补 `bash`、`openssh-client`、`kubectl`、`jq`、`curl`、`dnsutils`；
  凭据目录只读挂载，`HOME`/`KUBECONFIG` 指向挂载点。

> 实施结果：两种形态最终都改为插件自带资源 + 可写 `dataDir/workspace/`。仓库只提交虚构示例
> `inventory.example.yaml`，构建时打包为默认模板；真实站点配置位于 `workspace/inventory.yaml`，
> 不进入仓库。见 [inspection-config-design.md](inspection-config-design.md)。

### 6.6 失败语义与文案

“Collector 不可用”拆成可区分状态：引擎未启动、inventory 无效、数据库打不开、
巡检执行失败、无数据/未到采集时间。UI 继续拒绝用旧数据冒充当前正常。

## 7. 安全边界变化（需要明确批准）

AGENTS.md 现行条款是“SSH/kubeconfig 只提供给 Collector；Harness 不得挂载生产 SSH 凭据”。
采集器并入插件后，**Harness 宿主进程必然持有 SSH/kubeconfig 并执行子进程**，
这条边界必须重写。可行的缓解：

- 凭据单独目录只读挂载，只有引擎模块读取；模型工具不可达。
- 生产模型工具集不变（仍无 shell/文件/子 Agent），子进程能力不暴露为 RPC 或工具。
- 引擎只执行 inventory 白名单里的固定脚本，不接受模型传入的任意命令。
- 保留只读根、非 root、cap_drop、no-new-privileges。

如果不接受这条边界变化，就只能在 A 与 B 之外保留独立 Collector，本需求无法达成。

## 8. 风险与回退

| 风险 | 影响 | 应对 |
| --- | --- | --- |
| 投影/异常语义漂移 | 真值错误，最严重 | Phase 0 对拍 + golden；每阶段门禁 |
| SQLite 同步阻塞 | UI 轮询卡顿 | 先测量；必要时 worker_threads |
| 长巡检阻塞 | 宿主重启后状态恢复 | 复用 `RecoverInterrupted` 语义；进程组清理 |
| 插件升级/回滚 | 新 schema 不可逆 | 每版迁移事务化；回滚保留旧镜像一个版本 |
| 桌面凭据/工具链缺失 | 采集失败 | 启动自检，明确报“缺少 ssh/kubectl” |
| 单容器资源竞争 | 采集与 UI 互相影响 | 并发 1、输出上限、超时；必要时限流 |

回退策略：Phase 1–3 期间 Go 采集器与旧 Compose 保持可用；Phase 4 删码前，
保留一个使用旧镜像的发布版本和 DB 备份。

## 9. 工作量

按模块估算（单人，含测试与对拍）：

| 阶段 | 内容 | 规模 | 风险 |
| --- | --- | --- | --- |
| Phase 0 | 对拍框架 + golden | 小 | 低 |
| Phase 1 | inventory/store/runner/contract/config + 只读 Remote | 约 3.3k 行 TS | 中 |
| Phase 2 | projection/scrutiny/observability | 约 2.7k 行 TS | 高（投影语义） |
| Phase 3 | protection/anomaly/config 审计 | 约 2.4k 行 TS | 中 |
| Phase 4 | tplink/inventory-gen + 删 Go + 部署收口 | 约 1.2k 行 TS + 部署 | 中 |

总计约 9–10k 行 TS 与等价测试，接近重写一遍采集器。建议按阶段合并，每个阶段都
可部署、可回退。

## 10. 需要拍板的决策点

1. 终态是否接受“Harness 宿主持有 SSH/kubeconfig 与子进程能力”（§7）？
2. 是否接受 4 个阶段的工期，还是先做 B 过渡（仍双进程 + 平台二进制）？
3. `tplink` 与 `inventory-gen` 是否一起 TS 化（彻底删 Go），还是保留 Go 工具？
4. 数据库是否沿用现有 `collector-data` 卷（推荐），还是新建数据目录做一次性迁移？
5. 生产是否保留一个版本的双栈（Go 采集器 + 新引擎开关）用于回退？
6. 插件是否需要内置默认 `checks/` 与 `inventory.yaml`（可分发场景），
   还是只支持指向仓库根目录（当前桌面/自托管场景）？

## 11. 最终架构与验证状态（Phase 4 收口后）

### 已落地

```text
浏览器 → Harness Browser Bundle → Typert Remote（trusted-host 栅栏）
       → Harness Host 插件 dsh-homelab-inspector
           ├─ HomelabGateway（25 个 Remote 方法，含 engine-status）
           └─ CollectorEngine（Service: ctx.nestwatchCollector）
               ├─ SnapshotManager（inventory 加载 / 规范化 / 配置快照与审计）
               ├─ RunQueue + executor（串行、进程组、超时、输出上限）
               ├─ Store（node:sqlite，schema v6 与 v1→v6 迁移）
               ├─ projection（overview / graph / history / protection）
               └─ sources（Scrutiny、Prometheus/Loki、Protection、TP-Link）
       → checks/<module>/check.sh（inventory 白名单）
       → SSH / kubectl / 设备 HTTP API
```

- 单进程、单容器：Compose 只有 `harness` 与一次性 `volume-init`；`collector-data`
  卷挂到 `/data/nestwatch` 直接复用历史 DB。
- 无 HTTP 采集层：`/v1` 路由、Unix Socket、18400 桥接、`collectorEndpoint` 设置全部删除。
- 设置页只读展示 `homelab/engine-status`（状态、路径、inventory 摘要、最近 run、下次计划、错误）。
- 对拍资产保留（`scripts/collector-oracle.js`、`scripts/collector-parity.js`、
  `test/fixtures/collector-parity/`、`test/collector/parity.test.js`）：Go 源码删除后
  oracle 以可读错误退出，parity 测试显式 skip，不会伪装通过。

### 验证边界

- 已验证：Go/TS 对拍在删码前零差异；引擎/投影/store/来源模块测试全绿；
  `mise run build`、`mise run test`（含 JSONL 契约与根入口）、`mise run inventory-check`、
  `mise run verify-ci` 的静态检查部分通过。
- 未验证（交付时必须显式记录）：
  - `mise run docker-smoke`：需要可用 Docker daemon；本机无 daemon 时记为未验证。
  - `mise run test-ui`：需要本机 Chrome；不可用时记为未验证。
  - 桌面版实机安装 + 真实设备巡检：需要在装有 ssh/kubectl 与凭据的桌面机执行。
  - 生产部署主机升级：`collector-data` 卷复用、SSH 目录 uid 调整为 `10002:10001`
    后需在真机确认 ssh/kubectl 可用。
  - Prometheus/Loki/Scrutiny/Protection 的真实来源命中：只有配置齐全并实际查询才能确认。

