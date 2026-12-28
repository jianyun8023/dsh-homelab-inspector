# 采集器并入插件：实施计划与模块契约

> 历史记录：本文描述 NestWatch 把 Go 采集器并入插件的过程，其中的 schema v6、迁移路径、Go/TS 对拍资产与容器部署（Compose、镜像、容器冒烟与部署脚本）已不再适用。当前数据库与升级约定见 [AGENTS.md](../AGENTS.md) 与 [组件模型设计](component-model.md)，运行方式见 [DSH Desktop 运行手册](ops-deployment-backup-upgrade-rollback.md)。

状态：**已实施（Phase 0–4 完成，Go 采集器已删除）**。本文保留模块契约与验收约定；
最终架构、验证范围与未验证项见 §6，对外 API 见 [collector-api.md](collector-api.md)。

配套设计见 [collector-in-plugin-design.md](collector-in-plugin-design.md)。本文是实施期
的单一约定：项目规范、模块契约、迁移开关、验收标准与任务边界。

## 1. 项目规范（DSH 插件标准）

引擎是 `dsh-homelab-inspector` 插件的一部分，不是新包：

- 入口仍是 `src/index.ts` 的 `name` / `Config` / `apply`；引擎以 Cordis Service 挂载：
  `CollectorEngine extends Service`，`super(ctx, 'nestwatchCollector')`，并用
  `declare module '@deepseek-ai/cordis'` 合并 `ctx.nestwatchCollector`。
- 生命周期用 `ctx.effect(() => disposer)`：启动调度/队列，卸载时停调度、终止子进程、关库。
- 配置用 `@deepseek-ai/schemastery`，新增字段全部有默认值；密钥只走环境变量，不进配置。
- 迁移期开关（Phase 4 已删除）：最终 `apply()` 总是启动引擎，网关直接委托 `ctx.nestwatchCollector`。
- 不新增 npm 依赖：SQLite 用 `node:sqlite`，HTTP 用全局 `fetch`。
- 新源码放 `src/collector/`，`tsconfig.json` 的 `include` 已加 `src/collector/**/*.ts`，
  构建产物在 `lib/collector/`；`package.json` 的 `files` 已包含 `lib/collector/**`。
- 测试放 `test/collector/*.test.js`，导入构建产物（`../lib/collector/*.js`），
  用 `node:test` + `node:assert/strict`；`pnpm --filter dsh-homelab-inspector test` 会先构建。
- 注释与错误消息用中文，标识符用英文；只处理真实错误路径，不加假想兜底。
- 时间统一 UTC ISO 字符串；数据库时间列按字符串比较。

## 2. 模块契约

每个模块必须与对应 Go 源保持同名语义；TS 函数名用 camelCase，参数顺序保持一致。
所有模块只依赖 `model.ts` / `contracts.ts` / `../types.ts`，不互相依赖实现细节。

### 2.1 `inventory.ts` ← `internal/inventory`、`internal/model`、`internal/config` 的规范化

```ts
export interface LoadedInventory {
  inventory: Inventory
  canonical: string          // canonical-json-v1：对象键排序、数组保序、无 HTML 转义
  digest: string             // "sha256:<hex>"
  version: string            // "inventory-v<schema>-sha256-<hex>"
  targetCount: number
  moduleCount: number
}

export function loadInventory(repoRoot: string, inventoryPath?: string): LoadedInventory
export function validateSnapshot(repoRoot: string, value: Inventory): Inventory
export function canonicalInventory(value: Inventory): string
export function modulesForTarget(inventory: Inventory, target: string): string[]
export function validateRunRequest(request: RunRequest, inventory: Inventory): void
```

- `canonicalInventory` 必须与 Go `CanonicalInventory` 一致：先按 Go 结构体的
  `omitempty` 规则序列化（空字符串/0/false/空数组/空对象省略），再按键排序。
  用 Go 生成的 golden digest 做回归测试。
- 校验语义照搬：schemaVersion、节点/站点/服务/关系/连线的引用完整性、observability
  selector 非空且是 `map[string]string`、`checks[].conf` 必须位于仓库内且 targets 与
  `*.conf` 一致（`Load` 校验，`LoadForGeneration` 允许派生漂移）。

### 2.2 `contract.ts` ← `internal/contract`

```ts
export interface ContractError extends Error { code: string }
export function parseJsonl(raw: string, expectedModule: string, expectedTargets: string[], processExitCode: number): ParsedModule
```

- marker-v2：`module_start`、`target_start`、`check`、`observation`、`target_end`、
  `module_end`；`collectorTarget` 顺序与 `expectedTargets` 一致；重复 checkId 判失败；
  缺 `COLLECT_DONE`/协议错误/目标不匹配必须报明确错误，不能吞掉。
- 退出码 0/1/2 与 `module_end` 状态一致性、`target.error` 归类不依赖文本。
- 直接移植 `internal/contract/jsonl_test.go` 的用例（含 gateway/k8s 观测、无效时间、
  旧协议拒绝、target 错误分类）。

### 2.3 `store.ts` ← `internal/store`

```ts
export class Store {
  static open(filename: string): Store
  close(): void
  publishConfigSnapshot(record: ConfigSnapshotRecord, event: ConfigAuditEvent): void
  markConfigDegraded(version: string, errorCode: string, errorMessage: string, event: ConfigAuditEvent): void
  recordConfigAudit(event: ConfigAuditEvent): void
  activeConfigSnapshot(): ConfigSnapshotRecord | null
  configAuditEvents(): ConfigAuditEvent[]
  recoverInterrupted(now: Date): void
  createRun(source: RunSource, request: RunRequest, now: Date, configVersion: string): number
  startRun(id: number, now: Date): void
  finishRun(id: number, status: RunStatus, error: string | null, valid: boolean, now: Date): void
  persistModule(runId: number, module: string, parsed: ParsedModule, rawOutput: string, exitCode: number, now: Date): boolean
  persistModuleFailure(runId: number, module: string, targets: string[], exitCode: number, code: string, rawOutput: string, now: Date): void
  latestGraphObservations(now: Date): GraphObservation[]
  hasRecentValidResult(since: Date): boolean
  applyRetention(now: Date): void
  persistProtectionObservation(observation: ProtectionObservation): void
  protectionJobStates(): Map<string, ProtectionJobState>
  latestProtectionExecution(jobId: string): ProtectionExecution | null
  protectionExecutions(jobId: string, since: Date, limit: number): ProtectionExecution[]
  protectionExecution(executionId: string): ProtectionExecution | null
  protectionRecoveryVerifications(jobId: string | null, since: Date, limit: number): ProtectionRecoveryVerification[]
  persistRecoveryVerification(item: ProtectionRecoveryVerification): void
  getRun(id: number): Run | null
  runningRun(): Run | null
  queuedRuns(): Run[]
  latestTarget(module: string, target: string): { result: TargetResult; rawOutput: string | null } | null
  latestTargetAt(module: string, target: string, at: Date): TargetResult | null
  checks(runId: number, module: string, target: string): CheckResult[]
  openAnomalies(): Anomaly[]
  openAnomaliesAt(at: Date): Anomaly[]
  getAnomaly(id: number): Anomaly | null
  ackAnomaly(id: number, expiresAt: Date | null, note: string | null, now: Date): boolean
  unackAnomaly(id: number): boolean
  historyWindow(module: string | null, target: string | null, since: Date, end: Date, limit: number): HistoryResult[]
  historyBuckets(module: string | null, target: string | null, since: Date, end: Date, bucketSeconds: number): HistoryBucket[]
  protectionExecutionCount(jobId: string, since: Date): number
}
```

- schema 与迁移逐字照搬 `internal/store/store.go`（v6，含 2–6 各次迁移与
  `collector_metadata.schema_id`）。pragma：`foreign_keys=ON`、`busy_timeout=5000`、
  `journal_mode=WAL`。
- 事务边界、`persistModule` 的异常开闭（occurrence）语义、ack 到期判定、保留策略 SQL
  全部照搬，不允许简化。
- 落库类型（`GraphObservation`、`ConfigSnapshotRecord`、`ConfigAuditEvent`、`Endpoint`）
  统一在 `model.ts` 定义，`store.ts` 直接导入；投影层从 `model.ts` 取类型。
- 时间精度：Go 写纳秒、JS `Date` 只有毫秒；写入按毫秒格式化，读取原样返回库内字符串。
- `historyWindow().checks` 在 Go 里可能为 nil，TS 返回 `[]`；对拍时归一化该字段。
- 测试移植 `store_test.go`、`retention_test.go`、`protection_test.go`、`history.go`
  相关用例（可用临时目录 + 真实 SQLite）。

### 2.4 `config-snapshot.ts` ← `internal/config/snapshot.go`

```ts
export interface Snapshot { metadata: ConfigMetadata; inventory: Inventory }
export class SnapshotManager {
  constructor(repoRoot: string, store: Store, clock?: () => Date)
  current(): Snapshot
  currentSnapshot(): { metadata: ConfigMetadata; inventory: Inventory; ok: boolean }
  currentInventory(): Inventory | null
  currentInventorySnapshot(): { version: string; inventory: Inventory } | null
  reloadFromSource(): Snapshot
}
```

- 首次加载：校验 → canonical → digest/version → 写入 `config_snapshots` + 审计事件；
  失败时保留上一个可用快照并记录 `degraded`，不得把错误 inventory 当成当前配置。
- 从库恢复：`restore(record)` 解析 canonical JSON（未知字段拒绝）。

### 2.5 `executor.ts` ← `internal/runner/executor.go`

```ts
export interface Execution { stdout: string; stderr: string; exitCode: number; timedOut: boolean; canceled: boolean; startError: Error | null }
export function executeScript(file: string, args: string[], timeoutMs: number, signal?: AbortSignal): Promise<Execution>
export function scriptEnv(file: string, env?: NodeJS.ProcessEnv): Record<string, string>
```

- `spawn(file, args, { detached: true, env: scriptEnv(file) })`；超时 SIGTERM 进程组，
  2 秒后 SIGKILL；stdout/stderr 各截断到 16 MiB；`signal` 取消同样走进程组。
- env 白名单逐字照搬 `allowedEnvPrefixes` + `moduleEnvPrefixes`。

### 2.6 `runner.ts` ← `internal/runner/queue.go`

```ts
export class RunQueue {
  constructor(store: Store, snapshots: SnapshotManager, repoRoot: string, timeoutMs: number, executor?: Executor)
  start(): void
  enqueue(request: RunRequest, source: RunSource): Promise<Enqueued>
  close(): Promise<void>
}
export function validateRequest(request: RunRequest, inventory: Inventory): void
```

- 串行执行；`Enqueued { id, position, configVersion }`；重复调度去重
  （`ErrScheduledDuplicate` → `scheduled_duplicate`）；队列关闭后拒绝新任务；
  每个 module 结果写 `persistModule`，脚本级失败写 `persistModuleFailure`。

### 2.7 `projection/` ← `internal/projection`

```ts
// projection/overview.ts
export function buildOverview(store: Store, inventory: Inventory, now: Date, config: ConfigMetadata): Overview
export function buildOverviewWithConfig(...)
export function buildProjectionAt(store: Store, inventory: Inventory, asOf: Date): Overview
export function buildNodeDetail(store: Store, inventory: Inventory, nodeId: string): NodeDetail | null
export function buildHistoryWindow(store: Store, module: string | null, target: string | null, since: Date, end: Date, bucketSeconds: number, limit: number): HistoryResponse
export function presentAnomaly(value: Anomaly, now: Date): AnomalyDTO
export function presentRun(value: Run): RunDTO
// projection/graph.ts
export function buildGraph(store: Store, inventory: Inventory, now: Date, config: ConfigMetadata): Graph
// projection/protection.ts
export function buildProtectionOverview(store: Store, inventory: Inventory, now: Date, window: string): ProtectionOverview
export function buildProtectionDetail(...): ProtectionDetail | null
export function buildProtectionExecution(store: Store, executionId: string): ProtectionExecution | null
```

- 输出形状以 `src/types.ts` 为准；`stale`、`unmonitored`、`unknown`、`truncated`、
  `complete` 语义与 Go 完全一致；无数据不得显示为正常。
- 移植 `internal/projection/*_test.go` 的断言（用真实 SQLite 夹具）。

### 2.8 `sources/` ← `internal/scrutiny`、`internal/observability`、`internal/protection`

```ts
// sources/scrutiny.ts
export class ScrutinyClient { overview(duration: string): Promise<StorageOverview>; device(source: string, id: string): Promise<StorageDeviceDetail | null>; read(request: StorageReadRequest): Promise<StorageReadResult> }
// sources/observability.ts
export class ObservabilityClient { constructor(config: { prometheusUrl?: string; prometheusBearerToken?: string; lokiUrl?: string; lokiBearerToken?: string; lokiTenantId?: string }); metricsRead(request): Promise<MetricsReadResult>; logsRead(request): Promise<LogsReadResult> }
// sources/protection.ts
export class ProtectionCollector { constructor(store: Store, inventory: Inventory, sources: Record<string, ProtectionSource>, clock?: () => Date); refresh(): Promise<void> }
```

- 上游超时、请求体上限、selector 校验、`warnings`/`truncated`/`complete` 与 Go 一致。
- Protection 传输层按 Go 源照搬，不要新造 HTTP 端点或凭据：PBS 走
  `ssh <source> pvesh get ...`，ArgoCD 走 `kubectl get applications.argoproj.io -o json`，
  Reflector 走短生命周期 `kubectl proxy` + 私有 Unix Socket + metadata 分页（拒绝全量回退），
  Scrutiny 复用 `sources/scrutiny.ts`；CommandRunner/kubectl runner 可注入便于测试。

### 2.9 `sources/tplink.ts` ← `internal/tplink`

```ts
export class TplinkClient { constructor(options: { password: string; timeoutMs?: number }); collect(address: string): Promise<string> }
```

- 保持 `KEY=VALUE` 输出与 `COLLECT_DONE=1` 结束；`checks/tplink/check.sh` 改为优先调用
  `node scripts/tplink-collector.js`。

### 2.10 `inventorygen.ts` ← `internal/inventorygen`

```ts
export function renderTargets(inventory: Inventory, repoRoot: string): Map<string, string>
export function check(repoRoot: string): Promise<number>   // 0 一致，1 漂移/错误
export function write(repoRoot: string): Promise<number>
```

- 按模块 renderer 渲染 `checks/<module>/*.conf`；`--check` 语义与退出码照搬。
- CLI 入口 `scripts/inventory-gen.js`，`mise run inventory-*` 任务改指向它。

### 2.11 `engine.ts`

把以上模块接成 `CollectorEngine`：

- 启动：解析设置 → 打开 store → 加载/发布 inventory 快照 → 创建 queue/来源 → 启动调度
  （`disableScheduler` 时跳过）→ protection 刷新（15 分钟）→ 保留策略（启动 + 每 24h）。
- 对外 API 委托 projection/sources/store；`engineStatus()` 返回真实状态。
- 卸载：停调度、`queue.close()`、终止子进程、关库。

## 3. 接线（Phase 4 收口后）

- `apply()` 总是 `ctx.plugin(CollectorEngine, resolveEngineSettings(config))`；
  不存在 `engine` 迁移开关，也不存在 HTTP/Unix Socket 采集路径。
- `HomelabGateway` 的 25 个 Remote 方法（含新增 `homelab/engine-status`）直接委托
  `ctx.nestwatchCollector`；`request()` 只把旧 `/v1` 时代的 endpoint 名映射到同名方法，
  供 Agent 工具调用，无传输分支。
- `collectorEndpoint` 配置项、`src/collector-client.js`、`ENGINE_ROUTES` 的 http 分支与
  对应测试已删除；`EngineStatus` 通过公共 `./types` 子路径导出以满足 Typert 边界要求。
- 配置项：`repoRoot`、`dataDir`、`inventoryPath`、`checkTimeoutSeconds`、
  `disableScheduler`；路径未配置时回落 `NESTWATCH_REPO_ROOT` / `NESTWATCH_DATA_DIR` /
  `DSH_HOME`。生产 `cordis.prod.yml` 显式给出 `dataDir: /data/nestwatch`、180 秒与
  `disableScheduler: false`；巡检资源来自插件包，真实 inventory 位于 `dataDir/workspace/`（见 Phase 5）。

## 4. 对拍与验收

1. **模块测试**：每个模块移植对应 Go 测试，`pnpm --filter dsh-homelab-inspector test` 通过。
2. **对拍（parity）**：`scripts/collector-oracle.js` 用 Go Collector 在夹具仓库上跑一次
   真实巡检并导出所有端点 JSON 与 SQLite 行；`scripts/collector-parity.js` 让 TS 引擎
   读取同一个 DB 输出同样 JSON，归一化 `generatedAt` 后必须完全一致。
3. **端到端**：`mise run dev`（引擎随插件启动）或测试夹具里跑通
   run → store → overview/history/graph/target/projection。
4. **部署**：Phase 4 后 `mise run build`、`mise run test`、`mise run docker-smoke`、
   `mise run test-ui` 全绿。
5. 未验证项必须显式记录，不得用 fixture 结论代替真机。

## 5. 任务拆分与写入范围

| 任务 | 写入范围 | 依赖 |
| --- | --- | --- |
| 基础层：inventory/contract/store/config-snapshot | `src/collector/{inventory,contract,store,config-snapshot}.ts`、`test/collector/{inventory,contract,store,config-snapshot}.test.js` | 无 |
| 执行与队列：executor/runner | `src/collector/{executor,runner}.ts`、`test/collector/{executor,runner}.test.js` | 基础层 store API |
| 投影：projection/* | `src/collector/projection/`、`test/collector/projection*.test.js` | 基础层 store API |
| 来源：scrutiny/observability/protection | `src/collector/sources/`、`test/collector/sources*.test.js` | 基础层 store API（protection） |
| TP-Link 与生成器 | `src/collector/sources/tplink.ts`、`src/collector/inventorygen.ts`、`scripts/{tplink-collector,inventory-gen}.js`、`checks/tplink/check.sh` | inventory API |
| 对拍 | `scripts/collector-{oracle,parity}.js`、`test/fixtures/collector-parity/` | Go 采集器（临时） |
| 集成与部署 | `src/index.ts`、`src/collector/engine.ts`、`src/client/`、`web/deploy/`、`web/docker-compose.yml`、`docs/`、`AGENTS.md` | 全部模块 |

## 6. 完成定义（Phase 4，已达成）

- ✅ `engine` 开关与 `http` 路径删除；Go 模块（`internal/`、`cmd/`、`go.mod`、`go.sum`）、
  collector 镜像、`collector-socket` 卷、`web/docker-compose.desktop.yml`、
  `NESTWATCH_COLLECTOR_*` 全部删除（git 历史保留）。
- ✅ 生产 Compose 单服务（`harness` + 一次性 `volume-init`）；harness 镜像内置
  默认 inventory 模板/`check.sh`/`lib/`/`checks/` 与 bash、openssh-client、kubectl、jq、
  curl、dnsutils；凭据只读挂载；`collector-data` 挂 `/data/nestwatch` 复用历史 DB。
- ✅ `mise run build`、`mise run test`（436 项，含 JSONL 契约与根入口）、
  `mise run inventory-check` 通过；Go/TS 对拍在删码前差异为零。
- ✅ 文档与 AGENTS.md 边界条款更新：宿主持有 SSH/kubeconfig 与子进程能力的缓解条款。

### 已修复的契约问题

- `NESTWATCH_DISABLE_SCHEDULER=1` 曾被 `Config` 的默认值 `false` 覆盖：已改为
  `input.disableScheduler === true || env.NESTWATCH_DISABLE_SCHEDULER === '1'`，环境变量
  只加严；`test/collector-config.test.js` 覆盖“显式 false + env=1 仍关闭调度”。

### Phase 5：插件自带巡检与可视化配置（2026-12-05）

- **资源自包含**：`scripts/sync-resources.js` 在构建时把仓库根的虚构示例
  `inventory.example.yaml` 打包为默认模板 `resources/inventory.yaml`，连同 `check.sh`、`lib/`、
  `checks/`（不含 `checks/*/*.conf`）复制到包内 `resources/`，随 tarball 分发；`harness.Dockerfile`
  构建阶段也复制同样资源，使镜像与 tarball 都能独立运行。真实站点清单不进入仓库和插件包。
- **可写 workspace**：`src/collector/workspace.ts` 在启动时把脚本同步到
  `dataDir/workspace/`，首次用模板初始化 `workspace/inventory.yaml`，生成的
  `checks/*/*.conf` 也写 workspace；手写忽略规则（`checks/fnos/systemd-ignore.conf`、
  `checks/scrutiny/ignored-devices.conf`）放在 workspace 对应目录，仓库只提供 `*.conf.example`。
  升级只刷新脚本，不覆盖用户配置。
- **配置 API**：`config-read`/`config-validate`/`config-save`/`config-reset` 四个 Remote，
  保存时校验、原子写入、重生成 conf、`SnapshotManager.reloadFromSource()` 热重载；
  无效配置不落盘，失败恢复原文件与 conf。写接口只由驾驶舱 UI 调用，不注册为 Agent 工具。
- **驾驶舱**：新增“巡检配置”页（表单 + 高级 YAML + 恢复默认 + AI 辅助草稿），
  覆盖站点/节点/服务/巡检绑定/可观测性 selector/保护任务/连线。
- **AI 草稿**：专用 preset `homelab-config-draft`（只挂 persona、不挂任何工具）打开会话，
  提示词携带当前 inventory 与变更描述；草稿需用户按发送后生成、粘贴回高级 YAML 校验保存，
  缺失字段以 TODO 占位。浏览器端验收（ego lite + Chrome/magpie）已执行，报告保存在私有配置库。
- **测试**：`workspace.test.js`（初始化/保存/回滚/重置）、engine 配置读写热重载用例、
  config-model 纯函数与 config API 解包用例；浏览器验收新增真实引擎下的配置页场景。
- **修复**：`scripts/build-client.js` 原先把 esbuild 产物逐行加缩进再塞进模块加载器，
  会改变跨行模板字符串内容，导致 `yaml` 解析器在浏览器里卡死；已抽出
  `scripts/bundle-wrapper.js` 原样拼接，并补包装单测。

### 事件记录：一次未预期的真实只读巡检

- **触发**：`mise run test-ui` 的 live 场景启动真实 dev server 时，`NESTWATCH_DISABLE_SCHEDULER=1`
  被 `Config.disableScheduler` 的 schemastery 默认值 `false` 覆盖，引擎启动补跑因此入队并执行了
  一次真实只读巡检。
- **范围**：inventory 登记的全部 target / 11 个模块（OpenWrt、PVE、k3s 网关、TP-Link、
  Scrutiny、UPS 等）；全部是只读 `check.sh`，没有执行任何设备写操作、配置变更或部署。
- **结果**：该次采集结果只代表那次未授权采集的瞬时状态，不作为 Homelab 当前健康结论；
  原始设备输出没有写入仓库，事件记录保存在私有配置库。
- **修复**：`src/collector/config.ts` 改为环境变量只加严（`disableScheduler` 显式 `false` 不能
  覆盖 `NESTWATCH_DISABLE_SCHEDULER=1`），并由 `test/collector-config.test.js` 覆盖；
  `scripts/browser-acceptance.js` 强制 `NESTWATCH_DISABLE_SCHEDULER=1` 与
  `NESTWATCH_DISABLE_PROTECTION_REFRESH=1`（放在外部 `...env` 之后），live 场景只读投影。
- **剩余边界**：关闭调度不会阻止手动 `run`，也不会阻止保护来源刷新；后者由
  `NESTWATCH_DISABLE_PROTECTION_REFRESH=1` 单独关闭。

### 未验证项（交付时显式保留）

- `mise run docker-smoke`：需要可用 Docker daemon。本机 daemon 未运行时记为未验证，
  不得用 fixture 结论替代；冒烟脚本本身已改为单服务 + 引擎 schema v6 断言。
- `mise run test-ui`：2026-12-04 已在本地通过（开发态，强制 `NESTWATCH_DISABLE_SCHEDULER=1`
  与 `NESTWATCH_DISABLE_PROTECTION_REFRESH=1`，真实 inventory 只读投影、不触发设备巡检或
  保护来源刷新）；不同 Chrome/桌面环境仍需单独记录。
- 桌面版实机安装、真实设备巡检与生产部署主机升级：需在有凭据的真机执行，
  包括 SSH 目录 uid 调整为 `10002:10001` 后的 ssh/kubectl 连通性。
- Go/TS 对拍：Go 源码删除后无法复跑，历史 golden 仅作结构回归。
