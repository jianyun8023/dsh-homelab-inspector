# ADR-0029：inventory 配置版本与运行时快照

- 状态：提案（对应 GitHub Issue #29）
- 日期：2026-08-30
- 决策范围：Collector 读取 `inventory.yaml`、校验派生目标清单、发布内存配置以及任务/API 的版本传播
- 后续实现：GitHub Issue #22（配置版本传播）及其依赖项
- 本 ADR 不做：热加载代码、生产部署变更、写操作、任意配置执行

## 摘要

Collector 当前在进程启动时读取一次 `inventory.yaml`，将同一份内存值传给队列、API、
Scrutiny、Protection 和可观测性客户端；运行中的任务没有配置版本标识。后续引入动态
加载前，必须先把“配置结构版本”和“配置内容版本”分开，并把一次成功校验的配置冻结为
不可变快照。

本 ADR 的核心决策如下：

1. `schemaVersion` 继续表示 YAML 结构版本；新增的 `configVersion` 是对规范化 inventory
   内容计算出的稳定、不透明版本，摘要使用完整 SHA-256。
2. inventory 是唯一声明来源。`checks/*/*.conf` 是由 inventory 生成的派生输入；加载时仍
   必须校验目标顺序和内容一致，派生文件不一致时拒绝发布候选配置。
3. 解析、校验和摘要计算全部成功后，才以一次原子指针替换发布快照。失败不会修改当前
   last-known-good（LKG）快照，也不会产生部分模块配置。
4. 入队时把当前快照版本写入 run；排队和运行中的 run 永远使用入队时版本，不能在执行
   中途切换到新配置。
5. `/v1/overview`、`/v1/inventory`、`/v1/graph` 以及 run 响应都返回配置元数据。没有
   观测证据或配置处于降级状态时，响应必须明确标注，不能将旧值伪装为当前健康状态。
6. 运行态 Agent 仍然只读。回滚是选择一份已审查的旧配置提交/快照并重新发布的部署动作，
   不是 API 暴露的写操作。

## 1. 当前已验证事实

以下结论来自当前源码和仓库文件；设计目标不视为已实现功能。

| 事实 | 代码/文件证据 | 对本 ADR 的影响 |
| --- | --- | --- |
| `inventory.yaml` 顶层含 `schemaVersion`、sites、nodes、edges、services、relations、checks、protectionJobs | `inventory.yaml`；`internal/model/types.go` 的 `Inventory` | 结构版本与内容版本必须独立；数组顺序是现有语义的一部分 |
| 当前结构版本只接受 `2`，YAML 使用 `KnownFields(true)` | `internal/inventory/inventory.go:24-43`、`:58-65` | 未知字段和不支持的 schema 必须阻断候选发布 |
| 加载时会比较 `checks[].targets` 与 conf 首列，顺序或成员不一致即报错 | `internal/inventory/inventory.go:127-133`、`:267-329` | 派生 conf 漂移不得被静默覆盖或部分接受 |
| Collector 启动只调用一次 `inventory.Load`，然后把值注入 Queue/API/Protection 等组件 | `cmd/collector/main.go:34-71` | 当前没有热加载；快照替换需要统一入口和不可变引用 |
| Queue 在 `Enqueue` 时创建 run，在 `run` 中按队列保存的 inventory 选择 binding | `internal/runner/queue.go:41-86`、`:131-218` | 版本必须在入队时捕获，不能仅在执行开始时读取全局当前值 |
| SQLite 的 runs 目前没有配置版本列；重启会将 queued/running 标记为 failed | `internal/store/store.go:25-54`、`:362-381` | #22 需要迁移字段，并保留 `collector_restarted` 语义 |
| overview/graph 由当前传入的 inventory 与数据库观测合成；无观测或过期观测分别是 unknown/stale | `internal/projection/projection.go:81-151`、`internal/projection/graph.go:62-117` | 配置元数据要与投影使用的同一快照绑定，不能单独读取另一版本 |
| `/v1/inventory` 当前直接序列化 `model.Inventory`，`/v1/overview` 与 `/v1/graph` 是独立响应 | `internal/api/server.go:93-112` | 新字段应采用向后兼容的附加元数据，避免贸然改变已有顶层结构 |
| 目标清单统一来源和 renderer 设计已在 ADR-0027 提出，生成器属于后续实现 | `docs/adr-0027-inventory-target-schema.md` | 本 ADR 假定“生成 conf 后仍做一致性校验”，不把生成器当作运行时命令 |

## 2. 术语和不变量

### 2.1 两种版本

- **结构版本（`schemaVersion`）**：由代码支持的整数（当前为 `2`）。它决定 YAML 字段、
  类型和校验规则。结构迁移必须显式改变该值并更新解析器。
- **内容版本（`configVersion`）**：由规范化 inventory 的内容摘要派生出的不透明字符串。
  同一内容得到同一版本；任一声明性字段、顺序或引用改变都会得到新版本。它不是递增计数器，
  不依赖机器时钟，也不由请求方提供。
- **摘要（`configDigest`）**：`sha256:<64 个小写十六进制字符>`。`configVersion` 使用
  `inventory-v<schemaVersion>-sha256-<64hex>` 格式，完整摘要嵌入版本，避免截断碰撞。例如：
  `inventory-v2-sha256-0123...cdef`。客户端不得解析尾部以外的内部编码，只做相等比较和展示。

### 2.2 快照

快照是一次通过完整解析和校验的不可变值：

```text
ConfigSnapshot {
  configVersion: string       # inventory-v2-sha256-...
  configDigest: string        # sha256:...
  schemaVersion: int           # 2
  inventory: Inventory         # 深拷贝/不可变引用
  source: {
    kind: "inventory-file"
    path: "inventory.yaml"    # 仓库相对路径，不向外暴露绝对路径
    revision: string|null      # 可选 git 提交或部署版本
  }
  loadedAt: RFC3339Nano
  publishedAt: RFC3339Nano
}
```

`loadedAt`/`publishedAt` 是审计信息，不参与摘要。快照中的数组顺序、显式空数组与当前
`normalizeObservability` 产生的稳定表示必须保持不变；发布后禁止原地修改 `inventory`。

### 2.3 健康真值边界

配置声明只说明资源、目标和关系存在，不说明它们健康。缺少最近观测、配置降级或来源错误
时，投影必须继续使用 `unknown`/`stale`/错误状态，绝不能因为存在 LKG 就显示 `ok`。

## 3. 版本来源与规范化摘要

### 3.1 输入边界

内容版本的唯一主输入是解析后的 `inventory.yaml` 模型。注释、空白和 YAML map 键的书写
顺序不影响摘要；sites、nodes、edges、services、relations、checks、protectionJobs 等
数组顺序属于配置语义，必须保留。check 的 `targets` 顺序尤其不能排序。

`checks/*/*.conf` 是派生文件，不作为第二个声明来源：加载器在计算摘要前读取每个 binding
指向的 conf，校验其目标成员/顺序与 inventory 一致。任一 conf 缺失、越界、解析失败或漂移，
候选配置即失败；不产生新版本，也不替换 LKG。#25 生成器写入的头部注释可包含版本和摘要，
但注释本身不参与语义比较。

巡检脚本、容器镜像、SSH/kubeconfig、Bearer token 等不是配置版本输入。脚本变更由代码版本
和 CI 管理；凭据绝不进入摘要、API 或审计字段。

### 3.2 `canonical-json-v1` 算法

为使 Go、生成器和未来工具得到相同版本，实现 #22 时固定以下算法并提供 golden fixture：

1. 使用与 `internal/inventory.Load` 相同的严格 YAML 解码和 schema 校验。
2. 应用当前的语义规范化（例如缺失的 Prometheus/Loki selector 表示为空数组），不填充
   运行时 `loadedAt` 等元数据。
3. 将模型编码为 UTF-8 canonical JSON：对象键按 Unicode 码点升序、无额外空白、数字使用
   JSON 最短表示；数组顺序保持输入顺序；字符串按 JSON 标准转义。
4. 对 canonical JSON 的字节计算 SHA-256，输出小写十六进制；`configDigest` 加上 `sha256:`
   前缀，`configVersion` 按上文格式拼接。

golden fixture 至少应覆盖：字段重排不改变摘要、数组重排改变摘要、注释变化不改变摘要、
selector 缺省与规范化空数组等价、任意业务字段变化产生新摘要。fixture 不包含真实凭据或
设备返回值。

### 3.3 版本比较和重复加载

- 完整 `configVersion` 字符串相等即内容相等；不做字典序新旧判断。
- 候选摘要与当前快照相同是幂等 no-op，可记录 `unchanged` 事件，不增加版本。
- 不允许调用方提交自定义版本或只提交截断摘要；部署版本/commit 只能作为 `source.revision`
  审计信息。

## 4. 解析、校验、发布和回滚状态机

状态仅描述配置生命周期，不是节点健康状态：

```text
empty ──load──> candidate ──validate──> validated ──publish──> active (LKG)
                                  │                         │
                                  └──reject─────────────────┘
active ──new candidate publish──> retired (旧快照，仅供运行中任务/审计)
active ──source failure──> active + degraded flag（保留 LKG）
```

### 4.1 加载与校验

候选加载必须按固定顺序执行：读取 repository-relative `inventory.yaml` → 严格解码 →
结构与引用校验 → 派生 conf 一致性校验 → renderer/路径/秘密扫描门禁（由 #25 提供）→
规范化摘要 → 构造不可变候选。任何一步失败都返回稳定错误码（至少包含 stage、module、
target 或 path），不得触发脚本执行或修改文件。

### 4.2 原子发布

发布器使用单写者互斥锁：校验可在锁外进行，获得锁后再次检查候选基线（防止旧候选覆盖较新
快照），然后一次性替换 `current` 指针并写入审计记录。读请求在开始时捕获一个指针，整个
响应使用同一快照，不能出现 inventory 版本与 graph/overview 版本不一致。

同一时刻最多一个发布操作；并发 reload 请求应合并相同摘要，较旧候选在发布前发现基线变化
后丢弃并记录 `superseded`。不存在“先发布部分模块、稍后补齐”的中间状态。

### 4.3 LKG 语义

- **进程内失败**：新文件缺失、语法错误、schema 不支持、目标清单漂移、摘要计算失败等，
  均保留当前 active 快照作为 LKG；现有 run 继续使用各自入队版本，新 run 是否允许入队由
  `configState` 决定（默认仅在 active 时允许）。
- **进程重启**：启动优先加载并校验当前源文件。若源文件无效，可从持久化的 LKG 快照恢复，
  但必须验证快照摘要、schema、来源路径和存储完整性；恢复后进入 `degraded`，禁止新 run 和
  自动调度，仅提供带错误信息的只读投影，直到源文件重新通过校验。若不存在可验证的 LKG，
  Collector 启动失败（fail closed）。
- LKG 不是“健康缓存”：旧快照的节点状态仍按其最近真实观测计算，过期或缺失观测不得提升
  为 OK；配置降级必须在 API 和日志中显式出现。

### 4.4 回滚边界

运行态没有 rollback/write API。回滚由人工选择已审查的旧 git 提交或快照导出物，在部署/发布
流程中作为一个完整 inventory+派生 conf 配对重新加载。回滚同样走全量校验和原子发布；不得只
回滚单个模块或手工编辑生成 conf。失败时继续保留发布前的 LKG。

## 5. 任务与快照一致性

### 5.1 入队

`POST /v1/runs` 校验请求时捕获当前 active snapshot，并把 `configVersion`（以及可选的
`configDigest`）写入 runs。队列内存 Job 同时保存该版本，避免仅依赖全局指针。入队响应和
后续 `GET /v1/runs/{id}` 都返回相同版本。

### 5.2 执行

执行器根据 Job 绑定的快照解析 module、target 和 conf 路径；run 的整个生命周期不读取新的
active 指针。发布新配置不会抢占或重启运行中的脚本。若旧快照所需派生文件已被清理，run 以
`config_snapshot_unavailable` 失败并保留审计信息，不改用新版本偷偷执行。

### 5.3 队列和重启恢复

- queued run 保留其版本；Collector 重启按既有规则将 queued/running 标记为
  `collector_restarted`，不自动换成新配置重试。
- degraded 状态下拒绝新 run（明确错误码 `config_degraded`），但允许查询历史 run、历史
  投影和当前 LKG 元数据。
- 运行结果、异常和 graph observation 通过 runId 间接关联 configVersion；后续存储迁移可在
  `runs`、`module_results` 查询中直接返回该字段，不修改既有 checkId 语义。

## 6. API 版本元数据契约

新增字段均为附加只读字段；保留现有业务字段和错误 envelope。所有响应中的 `config` 必须
来自同一个请求开始时捕获的快照。

```json
{
  "config": {
    "version": "inventory-v2-sha256-0123...cdef",
    "digest": "sha256:0123...cdef",
    "schemaVersion": 2,
    "state": "active",
    "loadedAt": "2026-08-30T08:00:00.000Z",
    "source": {"kind": "inventory-file", "path": "inventory.yaml", "revision": null},
    "error": null
  }
}
```

字段语义：`state` 为 `active`、`degraded` 或 `unavailable`；`error` 仅包含可定位的非秘密
错误码/摘要，不回显 token、私钥、完整环境变量或绝对路径。

- `/v1/overview`：在现有 `generatedAt/counts/nodes/running/queued/anomalies` 旁增加 `config`；
  running/queued 的 run 也带 `configVersion`。
- `/v1/inventory`：保留当前 sites/nodes/edges/services/relations/checks 等顶层字段，并附加
  `config`（不改成强制嵌套的 `{inventory: ...}`，避免现有 Harness 客户端破坏）。
- `/v1/graph`：增加同样的 `config`；声明资源和 observations 必须与该版本快照一致。
- `GET /v1/runs/{id}`、`POST /v1/runs`：增加 `configVersion` 和可选 `configDigest`。
- 历史接口：结果通过 run 的版本可追溯；历史投影不把历史版本伪装成当前 active，响应同时
  提供 `asOf` 与 run 的 `configVersion`（实现时若无法兼容可先只在 run 详情暴露）。

## 7. 并发、持久化与审计要求

### 7.1 持久化建议

#22 实现至少增加以下数据：

- `runs.config_version TEXT NOT NULL`（迁移旧数据时使用明确的 `legacy-unknown`，不得猜测）；
- `config_snapshots(version PRIMARY KEY, digest, schema_version, source_kind, source_path,
  source_revision, state, loaded_at, published_at, error_code, error_message)`；
- `collector_metadata.active_config_version` 指向当前发布版本。

快照表只存摘要、来源和审计元数据；若要支持重启 LKG，需另存经过摘要校验的规范化快照内容，
并限制权限。任何持久化内容都不得包含凭据或巡检原始输出。

### 7.2 审计事件

每次 `candidate_loaded`、`validated`、`published`、`rejected`、`degraded_recovery`、
`rollback_published` 记录：时间、旧/新版本、摘要、schemaVersion、来源 revision、结果、
错误码和发布序号。审计记录不可由运行态 Agent 修改；保留期限至少覆盖 365 天运行历史，
或由部署策略显式规定更长期限。错误信息须经过秘密过滤。

### 7.3 并发门禁

发布序列号单调递增，仅用于审计，不替代内容版本。检查以下竞态：重复加载同一摘要、两个
不同候选并发发布、发布期间 overview/inventory/graph 并发读取、run 入队与发布同时发生、
重启恢复与新源文件同时到达。测试必须证明每个响应内部版本一致，且不存在半组文件。

## 8. #22 实现验收标准

以下标准是可执行的后续实现契约：

1. 给定相同 inventory 的 canonical fixture，跨进程/重复加载得到相同完整 SHA-256；注释和
   map 键顺序变化不改变摘要，数组/业务字段变化改变摘要。
2. 不支持 schema、未知字段、未知资源、conf 漂移、路径越界、非法 renderer/URL 或秘密扫描
   失败时，候选不发布，active/LKG 版本和文件均保持不变，并返回稳定错误码。
3. 新版本发布是单次原子替换；并发读请求不会混用两个版本；相同摘要 reload 为幂等 no-op。
4. 手动和整点调度入队都记录 configVersion；更新配置后，已排队和运行中的 run 仍使用原版本，
   新入队 run 使用新版本；旧派生文件不可用时显式失败而不回退到新配置。
5. 进程重启可验证并恢复 LKG 时进入 degraded、禁止新 run/调度且 API 明示错误；无可验证 LKG
   时启动失败。恢复和失败均有审计事件。
6. overview、inventory、graph 以及 run API 返回 `config`/`configVersion`；同一响应的投影和
   元数据来自同一快照。旧 Harness 字段保持兼容。
7. SQLite 迁移、RecoverInterrupted、365 天 retention 和既有 checkId/runId 语义测试通过；
   不引入任何写操作端点或任意 Shell 能力。
8. 最小自动验证包括 `go test ./internal/...`、`go vet ./...`、canonical fixture 测试和 API
   兼容性测试；涉及仓库现有 Go/Node 集成时再运行 `mise run test` 与 `mise run build`。
   本 ADR 不要求真实设备巡检、Docker 部署或浏览器 UI 测试。

## 9. 待确认事项

- 持久化 LKG 的载体（SQLite 规范化 JSON、受限目录文件或两者）需要结合容器只读根文件系统
  和升级流程定稿。
- `source.revision` 是否由部署系统注入 git commit、镜像 digest 或发布编号；它只用于审计，
  不能成为内容版本的第二真相。
- `/v1/inventory` 的附加 `config` 字段是否需要在 Harness 生产 profile 中做严格 schema 声明，
  以及历史投影是否在首版直接携带版本元数据。
- 旧数据库 run 的 `config_version` 使用 `legacy-unknown` 后，历史 UI 如何展示“版本未知”需
  在 #22 实现验收中确认；不得回填推测版本。

## 10. 与其他 Issue 的边界

- #25 负责从 inventory 生成目标清单；本 ADR 只规定其输出必须在候选校验中被验证，并不修改
  renderer 或生成器实现。
- #22 负责字段、canonicalizer、快照管理、数据库迁移和 API 传播。
- #23 负责 Collector 不可用、无历史、超时和目标不可达的端到端证据；应额外覆盖 `degraded`
  配置状态下不伪造健康的断言。
- 服务/关系观测 Issue 可以独立开发，但其 observation 必须通过 runId 追溯到对应配置版本；
  不得为方便图投影而跳过快照绑定。


## 当前运行边界（2026-09-07）

Collector 在进程启动时加载一次配置，修改 inventory 后重启生效。生产没有热重载入口；
`ReloadFromSource` 仅用于内部生命周期测试。API 与保护来源的启动副本在此边界下保持一致。
未来若接入热重载，必须先让所有消费者按同一请求/刷新捕获同一快照，不能直接暴露该方法。
