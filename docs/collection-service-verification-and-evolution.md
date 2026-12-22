# 采集与服务扩展性评估：核实结果与演进方向

> 核实日期：2026-08-29  
> 对象文档：[collection-service-dependency-extensibility-assessment.md](collection-service-dependency-extensibility-assessment.md)  
> 方法：对照当前源码逐条核实评估文档的事实性声明，并在此基础上修订演进方向。  
> 本文不含未验证的推断；所有结论均附代码证据。  
> 历史说明：文中引用的 Go 源码、Collector 镜像与 Compose 文件均已删除；插件现在只在 DSH 宿主中运行，见 [DSH Desktop 运行手册](ops-deployment-backup-upgrade-rollback.md)。

## 核实结论总览

评估文档的事实性声明经逐条核实**全部成立**，总体结论（“设备 + 巡检模块”层具备基本扩展能力，“服务 + 实例 + 依赖”层缺少抽象）与代码现状一致。核实中发现 5 处需要补充或修正的细节，见“偏差与修正”一节。

## 逐条核实结果

### Go Collector 与 inventory

| # | 评估文档声明 | 结论 | 证据 |
| --- | --- | --- | --- |
| 1 | inventory 核心模型为 sites、nodes、edges、checks、protectionJobs 五类 | 属实 | `internal/model/types.go:68-75` `Inventory` 恰好含这五个 YAML 字段，与 `inventory.yaml` 顶层键一致 |
| 2 | Collector 按 `checks/<module>/check.sh --format=jsonl [target]` 约定执行，Go 队列无模块枚举 | 属实 | `internal/runner/queue.go:172-177` 拼参数与脚本路径；`:229-238` binding 全部来自 `q.inventory.Checks`；全仓库无模块名字面量枚举（例外见偏差 1） |
| 3 | 双份目标配置，启动时要求两边目标列表及顺序完全一致 | 属实（不一致即拒绝启动） | `internal/inventory/inventory.go:127-133` 按顺序逐字节比对，不符返回 `module %s inventory does not match %s`；`cmd/collector/main.go:37-40` Load 失败直接退出 |
| 4 | JSONL 事件为 module_start/target_start/check/note/target_end/module_end 六类，check 无服务实体字段 | 属实 | `lib/check-jsonl.sh:30-93`；`internal/contract/jsonl.go:54-123` default 拒绝未知类型；check 字段为 collectorTarget/checkId/status/label/message |
| 5 | nodes[].observability 是显式 selector 绑定，用于限制只读查询范围 | 属实 | `internal/model/types.go:41-53`；`docs/collector-api.md:62-63` Collector 拒绝未登记 selector、不接受任意查询表达式 |
| 6 | Collector 启动时读取一次 inventory，同一快照传给 Queue/API/Scrutiny/Protection/Observability，无热重载 | 属实 | `cmd/collector/main.go:37` 单次 Load，`:55-71` 依次注入各组件；全仓库无 watcher/reload/SIGHUP 代码 |
| 7 | inventory.yaml、check.sh、lib/、checks/ 打进 Collector 镜像，容器根文件系统只读 | 属实 | 当时的 collector Dockerfile 第 23–26 行；生产 Compose 文件第 21 行 `read_only: true`（均已删除） |
| 8 | Edge 只有 from、to、kind、label | 属实 | `internal/model/types.go:55-60`，恰好四字段 |
| 9 | Node 混合物理宿主、虚拟客体、集群和逻辑服务 | 属实 | 核实时的站点 `inventory.yaml`：PVE 宿主与 OpenWrt（物理）、fnOS 等经 `kind: virtual` edge 挂在 PVE 下、k3s 集群（address 为网段）、Scrutiny 逻辑服务（address 为域名）；对应示例见 `inventory.example.yaml` 的 `lab-pve`/`lab-router`、`lab-nas`、`k3s`、`smart` |
| 10 | x/y 坐标由 inventory 人工提供 | 属实 | `internal/model/types.go:39-40` `X/Y int`；`inventory.yaml` 每个节点手写 `x:`/`y:` |

### Harness 前端

| # | 评估文档声明 | 结论 | 证据 |
| --- | --- | --- | --- |
| 11 | overview 周期刷新，inventory 只在 store 启动时获取一次 | 属实 | `web/packages/harness/src/client/projection-store.js:234-237`：`start()` 只调一次 `refreshInventory`，定时器仅刷新 overview；`refreshInventory` 导出但无任何组件调用 |
| 12 | site 分组框、virtual edge 嵌套、wireguard/dns 专用样式、未知 edge kind 降级显示 | 属实 | `topology-model.js:82-91`（virtual 剔除并建 hostGuests）、`:120-146`（siteGroup）、`Topology.jsx:91-99`（edge-wg/edge-dns 样式，未知 kind 兜底 `edge-${worst}`） |
| 13 | module 图标和名称硬编码，未知模块降级为默认图标和原始名称 | 属实 | `web/packages/harness/src/client/utils.js:38-46`：`moduleIcon` 硬编码 12 个模块，未知返回 `'NW'`；`moduleLabel` 未知返回原始模块名 |
| 14 | x/y 仅缩放 + 碰撞消解，无完整自动布局 | 属实 | `topology-model.js:8-9` X/Y_SCALE、`:46-66` 逐对下推碰撞消解；无 force/层次布局算法 |
| 15 | 专用页面及导航硬编码 | 属实 | `components/Cockpit.jsx:55-63` `NAV_ITEMS` 硬编码 7 项（overview/sites/nodes/network/protection/storage/dns），另有 time 页在 `:450-457` 硬编码路由分发 |
| 16 | 组件只消费 projection store，不直接访问 Collector | 属实 | `components/` 中对 `homelab-api` 零直接引用；`homelab-api.js:24` 白名单 switch，未登记端点直接 throw |
| 17 | 当前无 `/v1/graph` 类图投影接口，`/v1/graph` 属建议 | 属实 | `homelab-api.js:5-23` 现有 19 个端点与 `internal/api/server.go:93-129` 路由清单中均无 graph |

### Bash 巡检脚本与根级入口

| # | 评估文档声明 | 结论 | 证据 |
| --- | --- | --- | --- |
| 18 | Docker 模块只存运行/总数聚合，仅异常容器进检查项 | 属实 | `checks/docker/check.sh:133` `"docker" "${drun}/${dtot} 容器运行中"`；`:137-143` 仅异常容器逐个 `mark` |
| 19 | Gateway 模块读取 backend/upstream/server name，最终只存数量与异常摘要 | 属实 | `checks/nginx/check.sh:64-103` 采集，`:200-245` 输出均为 `N up / M down` 或异常名单 |
| 20 | kubernetes 模块只存节点/Pod/PVC/Argo CD 聚合状态 | 属实 | `checks/kubernetes/check.sh:62-64,126,138-150` 全部为聚合 mark |
| 21 | OpenWrt/DNS/HASS 检查已知服务但不输出统一服务实体 | 属实 | `checks/openwrt/check.sh:264-344`、`checks/adguard-home/check.sh:120-161`、`checks/home-assistant/check.sh:126-157` 均只产出 check 项 |
| 22 | 根 check.sh 和 Makefile 模块列表硬编码 | 属实 | `check.sh:9` `MODULES="openwrt pve fnos dsm scrutiny k8s dns docker gateway hass ups tplink"`；`Makefile` 每模块一条 `<module>-check` target |
| 23 | 模块目标清单为 hosts.conf/clusters.conf/servers.conf 等 | 基本属实，实际更复杂 | 见偏差 2 |
| 24 | inventory.yaml 的 checks[] 绑定 module 到 targets | 属实 | `inventory.yaml:154-167`，每项含 `module`、`conf`、`targets` 三键 |

## 偏差与修正

核实中发现的 5 处细节，不影响评估文档总体结论，但影响演进设计：

1. **“按约定即可调度”有一个隐藏前提，且存在第二处模块硬编码。**  
   新模块被调度的前提不只是满足目录/可执行/JSONL 契约，还必须登记进 `inventory.yaml` 的 `checks[]` 并通过 Load 时的 conf 双份一致性校验（`internal/inventory/inventory.go:127-133`），校验失败 Collector 拒绝启动。另外 `internal/scrutiny/client.go:92` 写死了 `inventory.Binding("scrutiny")`——评估文档“不足的抽象”第 5 条只提到根 `check.sh` 和 `Makefile`，漏掉了 Scrutiny 采集源这处模块名硬编码。

2. **模块目标清单实际有五种文件名、三种首列语义。**  
   `hosts.conf`（docker/dsm/fnos/gateway/hass/openwrt/pve/tplink，共 8 个）、`clusters.conf`（k8s）、`servers.conf`（dns）、`instances.conf`（scrutiny）、`ups.conf`（ups）。首列分别是 ssh-alias、kubectl-context、服务名+URL 等不同语义；tplink 还是三列（alias/描述/IP）。另有辅助配置 `fnos/systemd-ignore.conf`、`scrutiny/ignored-devices.conf`。评估文档只举例三种文件名，低估了“消除双份配置”这一项的复杂度。

3. **check 事件还携带 `collectorTarget` 字段**（`lib/check-jsonl.sh:45`），checkId 构成为 `module.target.check_key`。演进为结构化 observation 契约时，这两个字段是现有 checkId 稳定性和投影逻辑的兼容基点。

4. **前端布局职责比“只缩放和碰撞消解”多一点**：机箱内来宾的网格平铺位置由前端计算（`topology-model.js:158-162`），图级坐标仍完全来自 inventory。

5. **Harness 当前 RPC 端点为 19 个**（overview/inventory/observability-context/metrics-read/logs-read/target/history/storage 系列/protection 系列/run/run-status/projection/ack-anomaly/unack-anomaly），均经 `homelab-api.js` 白名单 switch。新增 `/v1/graph` 时需要同步扩展这层白名单，这不是自动的。

## 修订后的演进方向

沿用原评估的三段优先级，按核实结果修正内容。

### P0：服务与关系成为一等契约（不变，补充兼容基点）

- 定义 Service、Endpoint、Relation 和 observation 模型；明确声明与观测的合并、stale、删除语义。
- 扩展 JSONL 或新增结构化采集输出契约（`service_observed`/`endpoint_observed`/`relation_observed`/`service_status`）。**修正**：新契约必须以现有 checkId 构成（`module.target.check_key`）和 `collectorTarget` 字段为兼容基点，不得破坏现有投影与异常登记的 checkId 稳定性。
- 增加服务/关系持久化和图投影 API（`/v1/graph`）。**修正**：同步扩展 `homelab-api.js` 白名单和 `boundary.test.js` 守护，否则前端无法消费。
- Harness 增加通用资源图渲染，未知资源类型默认图标降级。

### P1：消除模块与元数据硬编码（按核实结果扩大范围）

- 为巡检模块增加受控 manifest，声明模块名称、展示名称、默认图标和采集驱动；Harness 的 `moduleIcon`/`moduleLabel`（`utils.js:38-46`）改为消费 manifest 而非硬编码。
- 根 `check.sh` 的 `MODULES` 和 `Makefile` 的 `<module>-check` target 改为从 manifest 或 inventory 生成。
- **新增**：消除 `internal/scrutiny/client.go:92` 的 `Binding("scrutiny")` 硬编码，使 Scrutiny 采集源与其他模块一样由配置驱动。
- **修正**：收敛双份配置前先统一清单格式。当前五种 conf 文件名、三种首列语义、至多三列的现状（见偏差 2）意味着“减少重复来源”不是简单去掉一边，而是要先定义统一的目标清单 schema（或让 conf 由 inventory 单向生成），再决定保留哪一侧作为唯一来源。建议方向：inventory 为唯一来源，模块 conf 由构建/部署流程生成并继续做一致性校验。

### P2：安全的配置动态加载（不变）

- inventory 与采集实现镜像分离，只读 volume 挂载；显式配置版本；校验后原子替换内存快照，失败保留最后有效配置。
- 排队任务记录配置版本，运行中不切换；overview 返回配置版本，Harness 感知后重新请求 inventory/graph。
- 生产运行态 Agent 保持只读，配置更新走受控部署流程。

### 不变的边界

- 只读白名单和脚本边界保留，不把任意 Shell 开放为配置。
- 声明存在但无最近观测证据的服务显示为 `unknown`/`stale`，不得显示为 OK。
- 新写操作能力必须单独设计、审批和审计，不由扩展模型自动开放。
- 最终改动面目标维持原评估“最终边界”表格不变。
