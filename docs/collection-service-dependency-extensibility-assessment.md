# 采集、服务依赖与扩展性评估

> 评估日期：2026-08-29  
> 范围：当前 `inventory.yaml`、Go Collector、Bash/Go 采集模块、JSONL 契约及 DeepSeek Harness 驾驶舱。  
> 本文描述仓库当前实现和建议演进方向，不代表已完成对应改造，也不代表已连接全部真实设备完成服务发现。  
> 历史说明：文中的 Go Collector、Collector 镜像与容器部署均已删除；插件现在只在 DSH 宿主中运行，见 [DSH Desktop 运行手册](ops-deployment-backup-upgrade-rollback.md)。

## 结论

当前架构在“设备 + 巡检模块”层具备基本扩展能力，但在“服务 + 服务实例 + 依赖关系”层尚未形成足够抽象。

- 新增使用现有巡检模块的设备，通常不需要修改 Collector 核心或 Harness 通用页面。
- 新增巡检模块时，Collector 可以按 `checks/<module>/check.sh` 约定执行，不需要在 Go 队列中登记模块枚举。
- 页面可以根据 inventory 的 sites、nodes、edges 重新生成设备拓扑。
- 服务还不是一等实体。当前无法由采集结果可靠生成完整服务清单、服务 endpoint 和服务间依赖图。
- inventory 是配置驱动的，但不是运行时热加载的。生产环境中的 inventory 和采集脚本还被打包进 Collector 镜像。
- 要实现“新增设备或服务时尽量不修改 Collector 和 Harness”，首要工作不是热加载，而是建立结构化的 Service、Relation 和 observation 契约。

## 当前架构事实

### 设备与巡检绑定

当前核心 inventory 模型包含：

- `sites`
- `nodes`
- `edges`
- `checks`
- `protectionJobs`

`Node` 表示 Collector 目标，`CheckBinding` 将模块绑定到目标。Collector 从 inventory 选择 binding，并按约定执行：

```text
checks/<module>/check.sh --format=jsonl [target]
```

因此 Go 队列并未写死 `openwrt`、`docker`、`dns` 等模块名称。只要模块满足目录、可执行文件和 JSONL 契约，Collector 核心可以直接调度。

相关实现：

- `internal/model/types.go`（Go Collector 已在 Phase 4 删除，仅作历史引用）
- `internal/inventory/inventory.go`（同上，历史引用）
- `internal/runner/queue.go`（同上，历史引用）

### 双份目标配置

目标同时存在于：

- `inventory.yaml` 的 `checks[].targets`
- 对应模块的 `hosts.conf`、`clusters.conf`、`servers.conf` 等文件

Collector 启动时要求两边的目标列表及顺序完全一致。这能阻止 inventory 与脚本执行范围漂移，但仍然形成两份需要同步维护的配置源。

### JSONL 只表达检查结果

当前 JSONL 契约支持：

- `module_start`
- `target_start`
- `check`
- `note`
- `target_end`
- `module_end`

`check` 只有 `checkId`、`status`、`label`、`message` 等健康检查字段。它不能表达：

- 服务实例
- 服务 endpoint
- 宿主关系
- 上下游依赖
- 动态发现的工作负载
- 一条关系自身的观测状态

相关实现：

- [`lib/check-jsonl.sh`](../lib/check-jsonl.sh)
- `internal/contract/jsonl.go`（同上，历史引用）
- `internal/projection/projection.go`（同上，历史引用）

### 当前服务信息是聚合字符串

现有脚本可以读取部分服务状态，但大多将结果压缩为健康检查消息：

- Docker 模块保存运行/总容器数，只有异常容器名称进入检查项。
- Gateway 模块会读取 Nginx backend、upstream 和 server name，但最终保存为正常/异常数量和异常摘要。
- Kubernetes 模块主要保存节点、Pod、PVC、Argo CD Application 等聚合状态。
- OpenWrt、DNS、Home Assistant 等模块会检查已知服务，但不会输出统一的服务实体。

这些数据足以回答“某项检查是否正常”，不足以回答“某设备当前完整运行哪些服务，以及服务之间是什么关系”。

### 可观测性 selector 不是服务注册表

`nodes[].observability` 将节点显式绑定到 Prometheus/Loki selector。selector 中可能包含 `service_name`、`container`、`namespace` 等标签，但其用途是限制只读查询范围，而不是注册服务实体。

因此不能根据 selector 自动推断完整服务清单，也不能把拓扑相邻当成因果依赖。相关边界见 [`docs/collector-api.md`](collector-api.md)。

## 抽象能力评估

### 已具备的抽象

1. **采集调度与模块实现分离**  
   Collector 只负责选择白名单 binding、执行脚本、校验 JSONL、持久化和投影。

2. **设备定义与状态投影分离**  
   inventory 提供节点和关系的静态定义，SQLite 中的实际巡检结果提供状态与时间证据。

3. **展示组件与 Collector API 分离**  
   Harness 组件只消费 projection store 提供的数据，不直接访问 Collector。

4. **未知模块可以降级展示**  
   通用节点详情能展示新的 module/check；没有前端映射的模块使用默认图标和原始模块名称。

### 不足的抽象

1. **Node 混合了设备、虚拟机、集群和逻辑服务**  
   例如物理宿主、LXC/VM、Kubernetes 集群和 Scrutiny 逻辑服务都被放入同一种 Node 类型。

2. **巡检模块被用来推断资源类型**  
   前端图标和名称仍按 module 硬编码，module 既表示采集方法，又被当成设备/领域类型。

3. **Edge 语义不足**  
   当前 edge 只有 `from`、`to`、`kind`、`label`，无法表达 protocol、port、service endpoint、关系来源、最近观测时间和证据。

4. **缺少服务生命周期与状态模型**  
   无法区分“已声明但未采集”“动态发现”“已消失”“未知”“过期”和“健康”。

5. **根级工具仍有模块硬编码**  
   Collector 可以从 inventory 调度新模块，但根级 [`check.sh`](../check.sh) 和 [`Makefile`](../Makefile) 仍需人工添加模块入口。

## 动态变更能力评估

当前的“动态”是数据驱动渲染，不是运行时配置热更新。

### Collector

Collector 启动时读取一次 inventory，并将同一份内存快照传给：

- Runner Queue
- API Server
- Scrutiny source
- Protection Collector
- Observability context

当前没有 inventory watcher、reload API 或原子配置切换机制。

### 生产部署

当时的 collector Dockerfile（Phase 4 已删除，容器部署随后也整体移除）将以下内容直接复制进镜像：

- `inventory.yaml`
- 根 `check.sh`
- `lib/`
- `checks/`

容器根文件系统为只读。因此配置或采集脚本变更需要重新构建镜像并重启 Collector。

### Harness 浏览器端

Projection store 会周期刷新 overview，但 inventory 只在 store 启动时获取一次。即使 Collector 已加载新 inventory，保持打开状态的页面也不会自动感知配置版本变化，需要重新获取 inventory 或重新打开页面。

相关实现：[`web/packages/harness/src/client/projection-store.js`](../web/packages/harness/src/client/projection-store.js)。

## 页面关系重建能力

### 已支持

Harness 会将 inventory 中的 nodes 和 edges 转换为 React Flow 模型：

- site 自动形成分组框。
- `virtual` edge 被解释为宿主与来宾的嵌套关系。
- 其他 edge 渲染为可见连线。
- `wireguard` 和 `dns` 有专用视觉样式。
- 未识别的 edge kind 仍可按普通关系显示。

因此，只要新增的是设备节点和设备边，通用拓扑页面通常无需修改。

相关实现：

- [`web/packages/harness/src/client/topology-model.js`](../web/packages/harness/src/client/topology-model.js)
- [`web/packages/harness/src/client/components/Topology.jsx`](../web/packages/harness/src/client/components/Topology.jsx)

### 尚不支持

- 服务不是拓扑节点。
- 容器、systemd unit、Kubernetes workload、Nginx upstream 不会自动加入拓扑。
- edge 状态来自两端节点状态聚合，不代表该依赖链路本身已经实测。
- 专用页面及导航仍由 Harness 代码硬编码，新增领域不会自动生成专用页面。
- x/y 仍是 inventory 人工提供的逻辑坐标，前端只负责缩放和碰撞消解，不负责完整自动布局。

## 新增资源时的当前改动面

### 新增使用已有模块的设备

例如新增一台 Docker 主机，通常需要：

1. 在 `inventory.yaml` 增加 node。
2. 在 `checks[].targets` 增加绑定。
3. 同步修改对应 `hosts.conf`。
4. 按需增加 edge 和 observability selector。
5. 重建并重启 Collector。
6. 重新加载 Harness inventory。

一般不需要修改 Collector Go 核心或 Harness 通用节点/拓扑组件。

### 新增全新巡检模块

通常需要：

1. 新增 `checks/<module>/check.sh` 和目标配置。
2. 增加 inventory binding。
3. 如果脚本需要新二进制，修改 Collector 镜像依赖。
4. 修改根 `check.sh` 和 Makefile，保证本地全量入口包含该模块。
5. 如果需要友好名称和图标，修改 Harness module 映射。
6. 如果需要专用页面，修改 Harness 导航、projection store 和组件。

Collector 队列本身通常无需修改。

### 在现有设备上新增服务

如果只需要增加一项健康检查，修改模块脚本并输出新的稳定 checkId 即可，通用节点详情会自动显示。

如果需要把服务显示为独立节点，并展示 endpoint、宿主和依赖关系，当前必须修改 inventory schema、Go model、持久化、projection/API 和 Harness 拓扑。

## 建议目标模型

建议保留现有只读白名单和脚本边界，不把任意 Shell 命令开放为配置。最小目标模型包含四类概念：

```yaml
nodes:
  - id: lab-docker
    name: Docker Host
    kind: device
    site: main

services:
  - id: scrutiny-web
    name: Scrutiny Web
    kind: web
    runsOn: lab-docker
    endpoints:
      - { protocol: https, host: smart.example.com, port: 443 }

relations:
  - from: lab-proxy
    to: scrutiny-web
    kind: routes_to
  - from: scrutiny-web
    to: scrutiny-db
    kind: depends_on
    protocol: http

collectors:
  - id: docker-services
    driver: script
    module: docker
    targets: [lab-docker]
```

其中：

- `nodes` 描述受管设备、集群或明确的计算目标。
- `services` 描述稳定服务身份及部署实例。
- `relations` 描述 `runs_on`、`depends_on`、`routes_to`、`backs_up`、`syncs_to` 等关系。
- `collectors` 描述允许使用的白名单采集驱动及其绑定，不接受任意命令字符串。

## 声明真值与观测真值

服务图需要区分两种来源：

### 声明真值

由 inventory 人工登记，表示预期存在的节点、服务、endpoint 和依赖。配置存在不能直接等价为运行正常。

### 观测真值

由 SSH、Docker、Kubernetes、Nginx、HTTP API 等只读采集器产生，表示某次 run 实际发现的服务实例和关系。

建议为结构化采集增加类似事件：

- `service_observed`
- `endpoint_observed`
- `relation_observed`
- `service_status`

每条 observation 至少关联：

- 稳定资源 ID
- `runId`
- `observedAt`
- 来源 collector/module
- 状态或事实
- 可审计证据

声明存在但没有最近观测证据的服务应显示为 `unknown` 或 `stale`，不得显示为 OK。

## 建议页面契约

Collector 已提供统一图投影 `GET /v1/graph`（`internal/api/server.go`）：

```text
declared nodes/services/relations
  + latest observed service/relation state
  + stale/unknown projection
  + runId/observedAt/evidence
  -> generic resource graph
```

Harness 使用通用 Resource Node 和 Relation Edge 渲染：

- 未知资源类型使用默认图标，不阻塞展示。
- 专用领域页面作为可选增强，不作为新资源接入的前置条件。
- 新设备使用已有 collector 时只修改配置。
- 新服务能被已有 Docker/systemd/Kubernetes/Nginx provider 识别时，不修改 Collector 核心和 Harness。
- 新厂商协议只新增受控 collector/provider，通用页面继续消费统一图契约。

## 动态配置的后续方向

服务模型完成后，再考虑配置动态加载：

1. 将 inventory 与采集实现镜像分离，以只读 volume 挂载配置。
2. 增加显式配置版本。
3. 加载新配置时先完整解析和校验，再原子替换内存快照。
4. 校验失败时保留最后一份有效配置，不让 Collector 进入半更新状态。
5. 排队任务记录所使用的配置版本；运行中的任务不切换配置。
6. overview 返回配置版本，Harness 在版本变化时重新请求 inventory/graph。
7. 生产运行态 Agent 仍保持只读，配置更新继续由受控部署流程完成。

动态加载只能降低配置发布成本，不能替代 Service/Relation 契约。

## 建议实施优先级

### P0：服务与关系成为一等契约

- 定义 Service、Endpoint、Relation 和 observation 模型。
- 明确声明与观测的合并、stale 和删除语义。
- 扩展 JSONL 或新增结构化采集输出契约。
- ~~增加服务/关系持久化和图投影 API。~~（已实现：`/v1/graph`、`graph_observations` 表、`PersistModule` 内 observation 持久化。）
- ~~Harness 增加通用资源图渲染。~~（已实现：`components/Topology.jsx` 使用 `@xyflow/react`。）

### P1：消除模块元数据硬编码

- 为巡检模块增加受控 manifest，声明模块名称、展示名称、默认图标和采集驱动。
- 根级全量巡检从 manifest 或 inventory 生成模块列表。
- Harness 对未知模块保持默认展示，专用组件通过可选 renderer 注册。
- 减少 inventory targets 与模块 conf 的重复来源。

### P2：安全的配置动态加载

- 配置与镜像分离。
- 增加校验后原子切换和配置版本传播。
- Harness 自动感知版本并刷新 graph。

## 最终边界

目标不应是“新增任何东西都永远零代码修改”，而应形成清晰边界：

| 变更类型 | 目标改动面 |
| --- | --- |
| 使用已有采集驱动新增设备 | 只改配置 |
| 使用已有发现能力新增服务 | 只改配置，或由观测自动出现 |
| 新增通用服务关系 | 只改配置 |
| 新厂商协议或新认证方式 | 新增受控 collector/provider，Collector 核心不改 |
| 新服务类型 | 通用页面直接展示，专用页面可选 |
| 新的写操作能力 | 必须单独设计、审批和审计，不由本扩展模型自动开放 |

达到这一边界后，NestWatch 才能摆脱对当前 Homelab 设备命名、模块枚举和页面专用组件的强绑定，同时保留现有白名单、只读真值和审计安全边界。
