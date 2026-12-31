# 插件内采集引擎 API

采集器已并入 `dsh-homelab-inspector` 插件（Phase 4）。引擎是宿主进程内的 Cordis Service
`CollectorEngine`（`ctx.nestwatchCollector`），对外只通过 Typert Remote 暴露；
**不存在** `/v1` HTTP 路由、Unix Socket、collector 容器、`NESTWATCH_COLLECTOR_*` 环境变量
或 18400 回环桥接。历史实现在 git 中保留。

- 引擎源码：`web/packages/harness/src/collector/`
- 网关：`web/packages/harness/src/index.ts` 的 `HomelabGateway`，每个 Remote 方法直接
  委托 `ctx.nestwatchCollector`，方法名与返回形状与旧 `/v1` 时代一致
- 浏览器白名单：`web/packages/harness/src/client/homelab-api.js`
- 测试：`web/packages/harness/test/collector/`

## Remote 方法

服务名 `homelab`，方法名即 Typert invocation id。除 `ack-anomaly`/`unack-anomaly` 只更新
NestWatch 内部确认状态、`config-save` 写 NestWatch 内部配置外，其余方法都是
只读；`run` 只会把只读巡检加入队列。配置写入只由驾驶舱 UI 调用，**不注册为 Agent 工具**。

| Remote 方法 | 用途 |
| --- | --- |
| `homelab/engine-status` | 引擎只读诊断：状态、真实路径、inventory 摘要（含 active/degraded）、最近 run、下次计划、错误 |
| `homelab/overview` | 节点状态、stale、当前/排队任务和未恢复异常（含 `config`） |
| `homelab/inventory` | 版本化站点、节点、边、组件与推导出的巡检绑定 `checks`（含 `config`） |
| `homelab/graph` | 声明服务/关系与最新观测的只读合并投影（含 `config`） |
| `homelab/target` | 单节点最新模块结果、checks 与模块原始输出 |
| `homelab/history` | 最多 365 天的 target result，服务端按粒度分桶并返回完整性元数据 |
| `homelab/projection` | 按历史 run 的完成时刻重建驾驶舱投影（见历史投影） |
| `homelab/storage` | Scrutiny 磁盘清单与温度历史 |
| `homelab/storage-device` | Scrutiny 设备原始历史（驾驶舱使用） |
| `homelab/storage-read` | AI 使用的硬盘摘要或范围化原始读取 |
| `homelab/observability-context` | 目标节点的一跳拓扑、巡检异常和可观测性标签映射 |
| `homelab/metrics-read` | 目标绑定的 Prometheus 摘要或原始指标读取 |
| `homelab/logs-read` | 目标绑定的 Loki 趋势或原始日志读取 |
| `homelab/protection` | Backup & Sync 当前投影、计划/实际时间轴、覆盖缺口和最近失败 |
| `homelab/protection-job` | 单个保护任务的当前状态、执行详情、恢复验证和审计事件 |
| `homelab/protection-history` | 单个保护任务的 24h/7d/30d 执行历史 |
| `homelab/protection-execution` | 单次保护执行及对象级结果、证据和原始来源 |
| `homelab/config-read` | 读取当前 inventory YAML、来源（bundled/user）、运行状态、version/digest、原文 sourceDigest、路径、组件能力、数据源是否已配置和 providerForms |
| `homelab/config-validate` | 不落盘校验配置，返回结构化 issues、changed/textChanged、impact、reviewKeys、基线与生成清单预览 |
| `homelab/config-save` | 核对 yaml、baseVersion、baseSourceDigest 和 acknowledged，重新校验并发布。失败时尝试恢复文件 |
| `homelab/config-history` | 按发布事件倒序分页，支持 beforeSequence 和 limit，返回各版本的可恢复状态 |
| `homelab/config-draft` | 读取历史版本或内置模板作为候选 YAML，不写工作区 |
| `homelab/run` | 将只读巡检加入手动优先队列 |
| `homelab/run-status` | 查询任务生命周期 |
| `homelab/ack-anomaly` | 将未恢复异常标记为暂不处理（7d/30d/forever） |
| `homelab/unack-anomaly` | 取消异常的暂不处理标记 |

[配置工作区](inspection-config-design.md)是唯一的配置写入口。基线变化返回 `base_changed`，未确认风险项返回 `review_required`。若补偿失败，返回 `recovery_required` 并暂停新采集。

已登记的只读 Agent 工具（`src/tools.ts`）直接调用 `ctx.homelab` 上同名的网关方法（如 `runStatus`、`observabilityContext`），
与 UI 走同一批 Remote 实现，没有任何传输分支。

## 引擎状态（`engine-status`）

设置页用它替代旧的“测试已保存连接”。所有字段都来自实际启动状态，不用默认值伪装就绪：

```ts
interface EngineStatus {
  state: 'disabled' | 'starting' | 'ready' | 'failed'
  repoRoot: string
  dataDir: string
  databasePath: string
  inventoryPath: string
  inventory: { version: string, digest: string, state: 'active' | 'degraded', nodes: number, targets: number, modules: number } | null
  lastRun: { id: number, status: 'queued' | 'running' | 'finished' | 'failed', startedAt: string | null, finishedAt: string | null, error: string | null } | null
  nextScheduledAt: string | null
  error: string | null
}
```

- `state=failed` 表示引擎未就绪（inventory 无效、数据库打不开等），`error` 给出原因；
  此时其它 Remote 方法以显式错误失败，不返回空数据。
- `state=disabled` 表示引擎已卸载（宿主关闭或插件被卸载），此时没有任何方法可用。
- `disableScheduler: true` 或 `NESTWATCH_DISABLE_SCHEDULER=1` 只关闭定时调度，引擎仍是
  `ready`，`nextScheduledAt` 为 `null`；手动 `run` 仍可用。环境变量只加严，显式 `false`
  不能覆盖它。
- `disableProtectionRefresh: true` 或 `NESTWATCH_DISABLE_PROTECTION_REFRESH=1` 关闭启动与
  15 分钟的保护来源刷新（UI 验收、离线或来源不可达时使用）；关闭后保护投影显示上一次
  观测，不会伪造新结果。
- `nextScheduledAt` 来自引擎向 DSH 注册的下次整点回调。调度已关闭或引擎启动失败时为 `null`。

## 错误语义

引擎用类型化错误表达失败，不静默降级：

- `EngineUnavailableError`（`code` 如 `engine_unavailable`）：引擎未启动或未就绪。
- `EngineRequestError`（`code` + 内部 `status`）：请求级错误，`code` 与旧 `/v1` 错误码
  保持一致，例如 `run_not_found`、`run_not_finished`、`invalid_run_id`、
  `anomaly_not_found`、`anomaly_closed`、`invalid_observability_selector`；可观测性/存储
  来源错误沿用来源层的类型化 code（如 `unconfigured`、`timeout`、`source_unavailable`）。

Typert 只把错误消息透传给 Browser 与 Agent 工具，不再有 HTTP 状态码 envelope；
旧文档中的 `{"error":{"code":...}}` 结构已随 `/v1` 删除。`code` 仍用于测试与日志。

## 巡检事件与采集时间（JSONL v2）

巡检脚本与引擎同步使用 `schemaVersion: 2`；这与 Remote 方法版本、inventory
结构版本（当前 3）是独立契约。引擎拒绝旧版或混合版本事件，不按文案推断目标错误。

- `target_start.observedAt` 是引擎所在主机开始该目标巡检的 UTC 时间；
  `target_end.observedAt` 是该目标检查及本地结果处理结束的 UTC 时间。
- 两者必填，采用以 `Z` 结尾的 RFC3339 时间；Shell 当前输出到秒，解析器支持小数秒。
  结束时间不得早于开始时间。同一秒完成的目标允许具有相同时间。
- 目标结果、该目标的图观测以及异常开启/关闭时间使用 `target_end.observedAt`。
  历史窗口、时间桶与 stale 判断沿用该事件时间；模块 `observedAt` 仍记录模块落库时间。
  这些时间是本次巡检尝试的时间，不代表上游快照、SMART 样本或设备自身的测量时间。
- `target_end.error` 必须为 `null`、`ssh_unreachable`、`collector_error` 或 `invalid_output`。
  非空错误必须伴随 FAIL；健康检查本身失败仍可为 `status=fail,error=null`。
  SSH 无法成功执行属于 `ssh_unreachable`，已返回但缺少采集完成标识属于 `collector_error`。
- 9 个适配模块使用 `marker-v2`：目标开始/结束 marker 在脚本运行时携带目标和时间；
  检查 marker 依次携带 level、稳定 check key、label、目标错误码和 message。
  展示文字只作为 note，不兼容旧 marker 或从文本反推检查结果。Gateway、Scrutiny
  直接发出相同的 JSONL v2 事件。

数据库已有目标时间字段，无需迁移或重写历史。旧记录保留原先的模块落库时间；
超时、进程启动失败、无效输出等无法得到完整事件的路径仍由引擎记录失败检测时间，
不伪造目标完成时间。升级必须把插件与全部巡检脚本作为同一制品发布。

## 配置版本传播

`overview`、`inventory` 和 `graph` 在同一请求快照上返回 `config` 元数据，其中
`config.version` 是规范化 inventory 内容的完整版本标识，`state` 为 `active` 或
`degraded`。`run` 的入队响应以及 `run-status`、overview 中的 `running`/`queued`
记录返回 `configVersion`；它表示该任务入队时绑定的快照，配置重新加载不会改变排队或
运行中任务的版本。脚本在独立目录中使用该快照生成的目标清单。保存或重置配置后，后续存储查询与
保护刷新同时切换来源。启动时配置无效且存在校验通过的历史快照时，保留原文件，展示降级快照，
暂停巡检和保护刷新，直到保存有效配置。无有效快照时启动失败。

## 服务关系图投影

`graph` 以当前 `inventory.yaml` 的 `services` 和 `relations` 为声明边界，
再叠加引擎已持久化的最新显式观测。投影语义固定如下：

- 声明没有对应观测时，服务或关系为 `status=unknown`、`condition=unknown`，不会因声明存在而显示为 OK。
- 观测时间距本次请求超过 2 小时时，`condition=stale` 且 `stale=true`；旧观测的 `fail`/`warn` 保持原状态，旧的 OK 只提升为 `status=warn`，不会重新变成健康。
- 同一资源取 `observedAt` 最新的一条观测；时间戳相同时按持久化插入顺序（更大的内部行 id）确定选择。服务观测按 `resourceId` 归并，关系观测按 `relationFrom + relationTo` 归并。
- `services`/`relations` 始终由当前声明驱动。观测本身不会创建未声明的服务或关系；删除声明后，它们立即从对应数组消失。`observations` 仍保留最新显式观测作为审计依据，不代表未声明资源会被投影为图节点或边。

每个已匹配的服务或关系通过 `observation` 暴露 `runId`、`observedAt`、来源
`module`/`target` 以及结构化 `evidence`；没有匹配观测时该字段为 `null`。

## 异常确认（暂不处理）

ack 是人工标记，只挂在未关闭的 anomaly occurrence 上，不改变 `lastStatus`、节点 counts 或历史真值：

```json
{"id": 91, "duration": "7d", "note": "已知设备下电，等待备件"}
```

- `duration` 必须为 `7d`、`30d` 或 `forever`；`note` 可选。未知字段会被拒绝。
- `forever` 的 `ackExpiresAt` 为 `null`；到期不做后台清理，投影读取时按当前时间判定，`acknowledged` 自动回到 `false`，`ackExpiresAt`/`ackNote` 仍可见。
- 异常恢复（occurrence 关闭）后 ack 随行失效；再次异常是新的 occurrence，必须重新确认。
- 成功返回更新后的 anomaly 投影；未开启的 occurrence 抛 `anomaly_not_found`，已关闭的抛 `anomaly_closed`。
- target 级采集失败（如 `ssh_unreachable`）登记为 `checkId = "target.error"` 的异常，恢复后自动关闭；check 级异常语义不变。

## Prometheus / Loki 查询

引擎可选地直连 Prometheus 和 Loki；数据源地址与凭据只来自 DSH 宿主进程环境（含 `$DSH_HOME/.env`），
浏览器与 Agent 工具都不接触它们：

```text
NESTWATCH_PROMETHEUS_URL=https://prometheus.example.com
NESTWATCH_PROMETHEUS_BEARER_TOKEN=
NESTWATCH_LOKI_URL=https://loki.example.com
NESTWATCH_LOKI_BEARER_TOKEN=
NESTWATCH_LOKI_TENANT_ID=
NESTWATCH_GRAFANA_URL=https://grafana.example.com
```

`NESTWATCH_GRAFANA_URL` 可选，填 Grafana 根地址；配置后节点详情显示“在 Grafana Explore 打开”链接，
不配置则不显示。

未配置数据源时，巡检和拓扑投影仍可用，查询方法以 `unconfigured` 失败；target 或 selector
未在 inventory 登记时以 `invalid_observability_selector` 拒绝。

上游查询超时为 10 秒。请求必须携带 inventory target，并从
`observability-context` 原样选择该 target 已登记的 selector；引擎拒绝未登记 selector，
并根据类型化参数构造 PromQL/LogQL，不接受任意查询表达式。

Prometheus 请求指定单个 `metric`，可增加不覆盖 selector 的精确 `labels`，并选择
`raw|rate|increase`。`summary` 最长 365 天，返回每个 series 的首末值、变化、极值、平均值、
回退次数、时间桶和证据点；`raw` 支持 `min/max`、`step`、`limit` 和顺序过滤。step 至少 15 秒，
单次最多 20 个 series、5,000 个上游点；raw 超出预算会直接失败并要求收紧范围，不把截断结果冒充原始全集。

Loki `trend` 最长 30 天，由引擎构造 `count_over_time` 并返回分桶计数；`raw` 最长 6 小时，
支持额外标签、正文包含/正则、方向和最多 200 行。单行最多 2 KiB、总正文最多 128 KiB；raw 的
`complete` 固定为 false，因为有限行查询不能证明完整匹配总数。所有响应保留真实 query、时间、
`warnings`、`truncated` 和 `queriedAt`。

`observability-context` 只返回 inventory 中明确登记的 selector。selector 的标签集合内部为 AND，
同一数据源的多个 selector 为 OR；拓扑相邻只用于选择查询上下文，不代表已证明的因果关系。

selector 必须先在真实 Prometheus/Loki 上用只读 labels/values、series 或 PromQL 查询确认命中，
再登记到 inventory；没有命中真实流/指标的设备保持“未映射”，不按地址或主机名推测。下表是
`inventory.example.yaml` 中的示例映射：

| 节点 | Prometheus | Loki |
| --- | --- | --- |
| `lab-pve` | `job=pve-exporter, id=node/lab-pve`；`job=nut-exporter, instance=192.0.2.10:3493`；`job=scrutiny-external-api, host_id=lab-pve` | `host=lab-pve` |
| `lab-nas` | `job=node-exporter, instance=lab-nas`；`job=scrutiny-external-api, host_id=fnOS` | `hostname=lab-nas` |
| `lab-dsm` | `job=scrutiny-external-api, host_id=lab-dsm` | `host=lab-dsm` |
| `lab-dns` | 未映射 | `host=lab-dns` |
| `lab-proxy` | 未映射 | `host=lab-proxy` |
| `edge-pve` | `job=scrutiny-external-api, host_id=edge-pve` | 未映射 |
| `k3s` | 三台节点的 `job=node-exporter, instance=203.0.113.{11,12,13}:9100`；`job=kube-state-metrics`；三台节点的 `job=scrutiny-external-api, host_id=<节点名>` | `cluster=k3s` |
| `k3s-node-1` | `job=node-exporter, instance=203.0.113.11:9100`；`job=kube-state-metrics, node=k3s-node-1`；`job=scrutiny-external-api, host_id=k3s-node-1` | 未映射 |
| `k3s-node-2` | `job=node-exporter, instance=203.0.113.12:9100`；`job=kube-state-metrics, node=k3s-node-2`；`job=scrutiny-external-api, host_id=k3s-node-2` | `hostname=k3s-node-2` |
| `k3s-node-3` | `job=node-exporter, instance=203.0.113.13:9100`；`job=kube-state-metrics, node=k3s-node-3`；`job=scrutiny-external-api, host_id=k3s-node-3` | 未映射 |
| `lab-router`、`lab-ap`、`lab-desktop`、`lab-hass`、`edge-router`、`edge-hass`、`k3s-gw` | 未映射 | 未映射 |

K3S 成员的三个 selector 分工明确：`node-exporter` 提供 CPU、内存、文件系统与网络等主机
时序指标；`kube-state-metrics` 的 `node` 标签提供节点版本、内核、系统、Pod CIDR、condition
与容量/可分配资源等 Kubernetes 信息；Scrutiny 的 `host_id` 提供磁盘设备与 SMART 指标，
不代表这些设备运行着 Scrutiny 服务。Scrutiny 服务自身的 API/Exporter 与 Web、InfluxDB、
collector/agent 日志流是另一组标签，不与磁盘 `host_id` 混用。Scrutiny 返回的已退役主机或空
`host_id` 记录不登记；Home Assistant 日志若只有 `homeassistant`/`hassio_*` 流、没有可区分
站点的主机标签，也不登记到任一节点。

数据源迁移或标签变化后，只有重新验证新数据源命中才可改写 selector。端点地址与凭据只通过
DSH 宿主进程的环境变量注入，不写入 inventory 或本仓库。

## 硬盘摘要与原始下钻

`storage-read` 最长读取 365 天 Scrutiny SMART 快照。`mode` 默认为
`summary`；通用字段为 `temp`、`deviceStatus`、`powerOnHours`、`powerCycleCount`。
NVMe 盘另有 `dataUnitsRead`、`dataUnitsWritten`、`controllerBusyTime`、`percentageUsed`、
`mediaErrors`、`unsafeShutdowns`；ATA/SATA 盘另有 `sectorsRead`、`sectorsWritten`
（SMART 242/241 逻辑块计数，乘响应中的 `logicalBlockSize` 得字节数）、`reallocatedSectors`（5）、
`pendingSectors`（197）、`offlineUncorrectable`（198）、`crcErrors`（199）、`commandTimeouts`（188）。
选错协议字段会得到整体缺失的摘要（`missingCount` 等于快照数）。

```json
{
  "source": "smart",
  "id": "disk-1",
  "mode": "raw",
  "start": "2026-06-01T00:00:00Z",
  "end": "2026-08-29T00:00:00Z",
  "fields": ["temp", "mediaErrors"],
  "ranges": {"temp": {"min": 50, "max": 80}},
  "limit": 100,
  "order": "desc"
}
```

多个 `ranges` 条件按 AND 匹配，边界包含；字段为空值时不满足数值范围。raw 响应区分
`matchedCount`、`returnedCount` 和 `truncated`，summary 则返回缺失数、回退次数、分桶与证据点。

## Backup & Sync 只读查询

保护控制面只读，不提供重试、恢复、删除或任何基础设施写操作。`protection`、
`protection-job`、`protection-history` 可选 `window=24h|7d|30d`；`protection` 和任务详情
还可选 `refresh=true|false`。`refresh=true` 会在当前请求中按 `inventory.yaml` 的 provider
白名单重新读取来源，来源失败仍会持久化该任务的 `unknown` 观测并在响应中返回
`refreshError`，不会把上一次成功记录伪装成当前成功。

```json
{"window": "24h", "refresh": true}
{"jobId": "pve-main-pbs", "window": "7d"}
{"jobId": "pve-main-pbs", "window": "30d"}
{"executionId": "pbs-2026-09-07T02:00:00Z"}
```

响应中的 `ProtectionJob` 是 inventory 声明、来源配置观测和执行投影的组合；
`ProtectionExecution`、`ProtectionItem`、`ProtectionEvidence` 的时间、状态、错误和
`runId` 分开保存。`message` 不承载这些结构化字段。详情里的 `rawEvidence` 仅作为来源
原文入口，Kubernetes 来源会先去掉 Secret/ConfigMap 数据字段。

`ProtectionJob` 中与状态判断相关的字段：

- `evidenceLevel`：`state` / `artifact` / `execution`，由 provider 决定，只说明来源能证明什么；
- `latest`：最近一次尝试，可能是失败或尚无结果的执行；
- `lastSuccess`：最近一个恢复点（成功或提醒，且有完成时间或副本时间），状态快照来源为 `null`；
- `reason`：原因代码（如 `current`、`awaiting_result`、`latest_failed`、`rpo_exceeded`、
  `source_error`、`coverage_gap`），界面负责翻译；`detail` 是来源给出的原文，可能为 `null`。
  `recentFailures` 中由当前投影补出的失败条目同样带 `reason`。

判断规则见[保护控制面](protection-control-plane.md#状态语义)。

备份文件和快照的 `ProtectionEvidence.artifactAt`、时间轴条目的 `artifactAt` 是可选的
副本时间。它们可用于判断副本超期，不能替代执行完成时间或恢复验证。窗口按执行完成时间、
副本时间、开始时间、观测时间依次取可用值，并限定观测本身也在窗口内。同批回填按来源任务开始时间
选最新执行，缺少开始时间时按完成时间或副本时间。当前状态按最近尝试与最近恢复点独立计算，
历史窗口为空时仍能显示过期的最后副本。飞牛、HA、OpenWrt 和 DSM rsync 可回填来源保留的
近 30 天记录。计划支持每周指定日和 PVE 的共用分钟写法，例如 `2,22:30`。

由插件内固定脚本采集的备份 provider（`fnos-remote`、`fnos-image`、`dsm-hyper`、`dsm-rsync`、
`dsm-cloud`、`openwrt-rclone`、`scrutiny-backup`、`ha-backups`、`k3s-etcd`）通过
`protectionJobs[].params` 接收站点参数。`params` 只接受各 provider 登记的字段并严格校验，
校验失败时 inventory 加载与 `config-save` 都会被拒绝；校验通过的值以 `set -- '<quoted>' ...`
位置参数传给远端脚本，不做字符串拼接。SSH 来源与 kubectl context 名必须匹配
`^[A-Za-z0-9][A-Za-z0-9._-]*$`。各 provider 的字段与 `included` 规则见
[保护控制面文档](protection-control-plane.md#备份来源参数params)。

## 创建只读巡检

请求体最多 64 KiB，未知字段会被拒绝。空对象 `{}` 表示全量巡检；模块巡检：

```json
{"module":"adguard-home","target":null}
```

目标巡检：

```json
{"module":"adguard-home","target":"lab-dns"}
```

`module` 和 `target` 必须来自启动时验证过的 inventory，不能只提供 target。成功响应：

```json
{"id":42,"position":2}
```

队列位置包括当前正在运行的任务，当前任务不会被抢占。引擎串行调用宿主的 `ctx.subprocess.spawn`
执行包内同步的 `checks/<module>/check.sh`。脚本默认超时为 180 秒，可通过 `checkTimeoutSeconds` 调整。
stdout 与 stderr 各保留前 16 MiB。超时或卸载时宿主终止进程组。Remote 不接受命令、脚本路径或环境变量。

## 历史查询

请求支持 `module`、`target`、`since`/`start`、`end`/`until`、`bucket`/`granularity` 和 `limit`：

```json
{"module": "dns", "target": "lab-dns", "since": "2026-08-01T00:00:00Z", "end": "2026-08-30T00:00:00Z", "bucket": "1d", "limit": 100}
```

- 时间范围为 `[start,end]`；缺省 `end` 为当前时间，缺省 `start` 为 `end-365d`。时间必须是 RFC3339，不能位于未来；早于 365 天时按 365 天边界处理。
- `bucket`/`granularity` 支持 `auto`、`1h`、`1d`、`1w`。`auto` 对不超过 48h/60d 的窗口分别选择小时/日桶，否则选择周桶。
- `limit` 为 1—200，默认 100。
- 未知字段、未知 module/target 或不匹配的绑定都会以请求错误失败。

响应是对象而非裸数组：`results` 是受 `limit` 限制的回放明细，含 `runId`、`observedAt`、
`checks` 和 `configVersion`。列表中的 `rawOutput` 固定为 null；节点详情仍可按需读取最近巡检
原始输出。`target` 允许巡检绑定中的节点或服务（例如 `smart`），并校验可选 module 的绑定关系。

`buckets` 在 SQL 中独立聚合整个窗口，不受明细 `limit` 影响，`bucketsComplete=true`。
每桶提供 `count`、最差 `status`、各状态计数，以及最差状态的一条代表性证据
（`evidenceMode=representative`，保留 `runId`、`observedAt`、`checkId`、`configVersion`）。
证据不是桶中全部检查的副本。周桶从 UTC 周一开始；末桶结束时间受查询 end 限制。
`totalCount` 是窗口内总记录数；`returnedCount`、`truncated`、`complete` 描述回放明细分页，
不能用明细是否完整来判断桶统计是否完整。无历史时两个列表均为空，不推断为健康。

## 历史投影（按 run 重建）

`projection` 把该 run `finished_at` 这个时刻当作 as-of 时间，重建整个
驾驶舱投影 `OverviewProjection`（不携带实时配置 `config`），用于 Time Machine 按 run 回放：

- 每个绑定 `(module,target)` 取 `observed_at <= t` 的最近一条 `target_result`；该 run 未覆盖到的
  目标自动回退到更早 run 的结果（“该时刻前最近一次”）。
- 节点 `status`/`stale`/`updatedAt` 的计算与 `overview` 完全一致，但 stale（>2h）判定用 `t`
  代替当前时间。
- 异常取 `opened_at <= t AND (closed_at IS NULL OR closed_at > t)` 的 occurrence；ack 状态按 `t`
  判定，不使用当前时间。
- `running` 为 `null`、`queued` 为 `[]`（历史时点没有队列）。`generatedAt = t`。

边界：

- run 不存在 → `run_not_found`；run 尚未 `finished_at`（queued/running）→ `run_not_finished`；
  非法 id → `invalid_run_id`。
- 只重建到 Overview 级；节点「详情 at-time」（`target` 的历史版本）不在本次范围。

## run 与结果语义

run 状态为 `queued`、`running`、`finished` 或 `failed`。`finished` 只表示引擎正常完成任务；其中的 check 仍可能是 WARN/FAIL。`failed` 表示超时、进程启动、无效输出、持久化或引擎生命周期错误。

`valid=true` 表示至少一个模块产生了无 `module_end.error` 的有效结果，不代表该模块健康。设备健康必须读取 target/check 的 `ok|warn|fail`。

## 存储与保留

- 单个数据目录只允许一个宿主实例；多实例共享目录会触发 SQLite 锁。
- schema 为 v6，迁移按 v1→v6 顺序在事务中执行；历史 `collector.db` 直接复用。
- 保留策略（`applyRetention`）：`module_results.raw_output` 与
  `protection_executions.raw_evidence` 超过 30 天清空；`runs`（已结束）、
  `graph_observations`、`protection_executions`、`config_audit_events` 与已关闭
  `anomaly_occurrences` 超过 365 天删除，每个资源保留最新一条图观测/保护执行。
  具体 SQL 以 `src/collector/store.ts` 为准。

## 覆盖与保护历史补充（2026-09-07）

Overview、历史投影和 graph 的节点 `status` 可以是 `unmonitored`：表示没有巡检绑定，
`stale=false`、`updatedAt=null`，单独进入 `counts.unmonitored`，不计入 OK/WARN/FAIL。
已有绑定但未返回结果的节点仍是 WARN/STALE；此扩展不改变 JSONL 检查事件的三种健康状态。

保护 overview/detail 增加 `totalCount`、`returnedCount`、`truncated`；保护 history 方法
返回 `{ executions, totalCount, returnedCount, truncated }`。这些字段描述窗口内执行记录分页，
不代表恢复演练记录或最近失败列表的完整性。
