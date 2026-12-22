# Backup & Sync 保护控制面

更新时间：2026-12-22

## 目标与边界

Backup & Sync 页面是 NestWatch 的保护事实投影，不是“控制器有响应就算备份成功”的状态灯。
它把声明的保护范围、来源配置、实际执行、对象结果、证据、覆盖缺口、下一次计划和恢复验证
放到同一个只读控制面中。当前只允许：

```text
观察来源 -> 持久化观测 -> 计算状态/覆盖 -> 展示与审计钻取
```

当前没有重试、恢复、删除、重启、配置修改或自动修复接口；也没有把恢复验证伪装成已完成。
`recovery_verifications` 表和投影 API 为真实恢复演练记录预留审查入口，尚无真实演练记录时
页面明确显示 `unknown / never_verified`。

## 数据链路

DSH 插件内的 `CollectorEngine` 在启动时、之后每 15 分钟以及点“刷新来源”时按当前
workspace 清单（`<dataDir>/workspace/inventory.yaml`）登记的任务采集。保存新清单后，下次刷新
会使用新定义。首次安装用包内示例模板初始化，升级保留 workspace 内的用户清单；模板中新增的
`protectionJobs` 不会自动并入已有清单，需要在配置页自行登记。

- `src/collector/sources/protection.ts` 负责刷新、超时、错误观测和连续快照去重。
- `src/registry/sources.ts` 绑定各个来源。Proxmox、Argo CD、Reflector、Scrutiny 遥测分别在
  `src/collector/sources/` 下的 `proxmox-pbs.ts`、`argocd.ts`、`reflector.ts` 和 `scrutiny-telemetry.ts`。
  共享时间处理、执行证据和命令入口分别在 `protection-time.ts`、`protection-evidence.ts` 和 `protection-command.ts`。
- `src/collector/sources/backups.ts` 通过宿主的 subprocess 执行插件内固定的 SSH 和 kubectl
  只读命令。站点差异只经下文的 `params` 与 `included[].id` 提供，以位置参数传入，不拼进
  远端脚本正文。
- 只在飞牛上通过自带 Python 标准库以 SQLite 只读模式查询备份任务、目标名称和执行统计。
  HA 在设备上筛选包含 Home Assistant 的副本，OpenWrt 用设备已有的 rclone 配置列出登记的
  远端目录。密码、令牌、原始脚本和备份内容均不作为证据传回。
- 保护记录写入插件 SQLite 的 `protection_*` 表，页面通过 Typert Remote 读取投影。

## 契约

内部类型定义见 `web/packages/harness/src/collector/model.ts`。

- `ProtectionDefinition`：`jobId`、类别、来源/目标、时区、计划、RPO、保留策略、`included` 和
  `excluded`。它是经过审查的范围声明，不代表执行成功。
- `ProtectionExecution`：`executionId`、计划时间、开始/结束时间、`nextAt`、状态、条件、耗时、
  错误、`runId`、`observedAt`、执行级证据和受限原始证据。
- `ProtectionItem`：对象级成功/警告/失败/未知、时间、耗时、错误、`runId`、`observedAt` 和
  对象级证据。
- `ProtectionEvidence`：证据类型、引用、可选运行标识、观测时间和摘要。
- `ProtectionRecoveryVerification`：恢复演练对象、方法、结果、验证时间、证据和错误。

缺少来源字段时保持 `null`/`unknown`。例如 Argo CD 的 `operation.finishedAt` 不能替代最近
reconciliation 完成时间，因此 Argo/Reflector 的状态快照不会填充虚假的 `finishedAt`。
Kubernetes 原始响应也不会把 Secret/ConfigMap `data` 写入 raw evidence。

## 备份来源参数（`params`）

`protectionJobs[].params` 是可选映射，只接受各 provider 登记的字段，并严格按格式校验
（`src/collector/protection-params.ts`）。inventory 加载、`config-validate`/`config-save` 与每次
采集走同一套校验；格式不符或缺少必填字段时直接拒绝，不尝试修正，错误消息不回显参数值。
因此已有清单里下表 provider 的任务必须补齐 `params` 才能加载。其它 provider（如 `proxmox-pbs`、
`argocd`、`reflector`、`scrutiny`）不接受 `params`。

校验通过的值以位置参数传给插件内固定的远端脚本：脚本前加一行 `set -- '<quoted>' ...`，
每个值单引号转义，不做字符串拼接。SSH 来源（`source` 作为 SSH alias）与 kubectl context 名
必须匹配 `^[A-Za-z0-9][A-Za-z0-9._-]*$`（最长 63 字符），不能以 `-` 开头被当成命令行选项。
所有备份 provider 都要求至少一个 `included` 对象。

| provider | `params` | `included` 与计划 |
| --- | --- | --- |
| `fnos-remote` | `storageName`（存储名）、`taskName`（任务名） | 恰好 1 个对象，id 为数字任务 ID；每周计划从 `schedule`（如 `每周三 03:01`）推导并与设备任务的星期和时刻核对，周日计划尚未核实编码，会被拒绝 |
| `fnos-image` | `directory`（绝对路径）、`prefix`（镜像目录前缀，目录名为 `<prefix>-YYYYMMDD-HHMMSS`）、`device`（如 `nvme0n1`） | id 是分区后缀（如 `p1`），文件为 `<directory>/<dir>/<device><id>.img.gz`，取最新目录 |
| `dsm-hyper` | `targetDir`（Vault 目标目录名，如 `lab-dsm.hbk`）、`folders`（绝对路径列表）、`scheduleTask`（计划任务号，正整数） | 恰好 1 个对象，id 为数字 Hyper Backup 任务 ID |
| `dsm-rsync` | `taskName`（计划任务名） | 恰好 1 个对象，id 为 DSM 计划任务号 |
| `dsm-cloud` | `database`（Cloud Sync `config.sqlite` 绝对路径） | id 为数字会话 ID，可登记多个 |
| `openwrt-rclone` | `remote`（rclone `name:path`）、`script`（备份脚本绝对路径）、`rcloneConfig`（rclone 配置绝对路径） | 恰好 1 个对象；`schedule` 必须是每日单一时刻，crontab 行按它推导为 `<分> <时> * * * <script>` 核对 |
| `scrutiny-backup` | `namespace` | 恰好 1 个对象，id 为 CronJob 名 |
| `ha-backups` | 无 | id 是备份位置名（如 `.local`、`nas`）；设备只返回各位置的大小与加密标记，位置筛选在宿主端完成 |
| `k3s-etcd` | 无 | id 为控制节点名，按节点核对定时快照 |

路径只允许 `/` 开头的字母、数字与 `@._/-`，不得包含 `..` 段。示例见仓库根
`inventory.example.yaml` 的 `protectionJobs`。

## 状态语义

| 状态 | 计算条件 |
| --- | --- |
| `ok` | 有完成时间和执行级证据；在 RPO 内；所有登记必需对象均成功 |
| `warn` | 接近 RPO、部分覆盖、来源只能给状态快照、证据不足或已观测但没有完成时间 |
| `fail` | 来源报告失败、对象失败、漏跑或最新成功执行超过 RPO |
| `unknown` | 来源不可用、没有执行证据、没有可用对象结果或无法判断 |

`stale` 是附加的陈旧投影，不会覆盖已有 `fail`。配置存在、控制器 Healthy、对象列表非空
都不能单独产生 `ok`。inventory 的排除项会以 `warn` 覆盖缺口呈现，而不会被解释为执行失败
或“没有这个对象”。

## 示例登记范围

仓库根 `inventory.example.yaml` 登记了下列虚构任务，用来说明各来源核对的事实与缺口；
真实站点的任务登记在 workspace 清单中。

| 任务 | 来源事实 | 明确范围/缺口 |
| --- | --- | --- |
| 主站 PVE → PBS | 每日 02:00，登记 5 个 CT/VM | 直通盘和数据库逻辑备份作为排除项登记 |
| 异地 PVE → PBS | 每日 02:30、22:30；VM 201/202 | 只声明这两个 VM |
| fnOS 系统盘镜像 | 最近同一目录的 p1–p3 非空镜像 | 网盘副本、内容校验与直通盘未覆盖 |
| 相册 → 云盘 | 每周三 03:01，任务库核对文件、忽略数、字节和错误码 | 来源执行结果，未读取云端内容 |
| 主站 / 异地 Home Assistant | 每日浮动，26 小时保护时限 | 主站 `nas`，异地 `.local` 和 `nas_edge`，按同一份副本核对 |
| 主站 / 异地 OpenWrt | 每日 01:00，WebDAV 两个独立目录 | 只列配置包元数据 |
| DSM Hyper Backup | 每日 03:00，任务 2 最近成功版本及结果 | 主站 DSM 到异地 Vault，限定 photo、docker 和 homes |
| DSM Docker 副本 | 每日 02:43，计划任务 7 | 同机 rsync，未核对文件内容 |
| DSM Cloud Sync | 会话及连接错误码、暂停状态 | 仅同步，不作为备份完成证据 |
| K3s etcd | 每日 00:00、12:00，两个控制节点 | 只看定时快照，按最旧节点判断时效，不含 PVC |
| Scrutiny 备份 | 每日 03:15，指定 CronJob 的 Job 结果 | 未执行恢复 |
| Argo CD GitOps | 1800s + Webhook | PVC 业务数据不属于配置同步，状态需 reconciliation 时间证据 |
| Reflector Secret/ConfigMap | 事件驱动 | 当前没有对象级完成时间和错误证据 |
| fnOS Scrutiny 上传 | 每 15 分钟 | 这是遥测上传，不计入备份成功；按 collectorDate 和设备状态判断 |

Kubernetes PVC 和数据库逻辑备份缺口是显式登记项，不能因为对应 VM 或 GitOps 配置存在而
推断已经保护。

## API 与页面

只读方法详见 [Collector API](collector-api.md)。总览支持按备份、同步、观测、失败或未知筛选任务。
详情同时展示当前证据与窗口内的历史。飞牛、HA、OpenWrt、DSM rsync 在来源有记录时可回填近 30 天，
来源记录 ID 或副本标识相同则复用。HA、OpenWrt 远端目录、系统盘文件与 etcd 快照使用 `artifactAt`
标记副本时间，保留空的 `finishedAt`。仅能确认文件存在时保持提醒，超过保护时限显示超期。
数据库逻辑备份、未核对的网盘副本和恢复演练继续保留缺口。

## 来源核对方式

各来源的字段与状态映射在真实站点上用只读 SSH/kubectl/HTTP GET 抽查过，核对记录保存在私有配置库；
这些抽查没有执行恢复、重启、配置修改或其他基础设施写操作，也不能作为“Homelab 全部正常”的结论。
抽查得到的实现约束：

- PVE 的计划可能是 `2,22:30` 这类共用分钟写法，投影下一次执行时按两个时刻展开。
- Argo CD 的 `operation.finishedAt` 不能代表最近 reconciliation，对象保留为 `warn`，不填实际完成时间。
- Reflector 只能找到受管 Secret/ConfigMap 的 `reflected-version`/`reflects` 线索，没有对象级完成
  时间和错误证据，状态为 `warn`；Secret 数据不持久化。
- Scrutiny 中同一主机可能同时存在新旧 collectorDate 和没有 collectorDate 的失败记录，不能把整个
  遥测任务显示为绿色。

## 未覆盖风险

- 尚无真实恢复演练记录，所有任务恢复状态仍为 `unknown / never_verified`；“PBS 中存在快照”
  不等于 DSM/fnOS 或数据库可恢复。
- PBS 的系统盘快照不覆盖 DSM/fnOS PCI 直通数据盘；数据库逻辑备份仍没有来源和 RPO 证据。
- Argo CD 与 Reflector 需要来源侧提供 reconciliation/复制完成时间和对象级错误，才能严格计算
  1 小时 RPO；当前页面会保留警告。
- Scrutiny 的旧/缺失 collectorDate 与设备状态问题需要在来源侧修复或补充明确的对象映射；
  当前实现按真实字段显示失败/未知。
- 当前历史 API 按 24h/7d/30d 查询原始执行记录，尚未实现最多 365 天的服务端分桶；这不影响
  本控制面的三档时间窗。

## 2026-09-07：观测存储与读取边界

- Argo/Reflector/Scrutiny 连续相同状态快照复用执行记录，仅更新最近观测时间；对象版本、
  完成时间、状态或来源错误变化保留新记录。A→B→A 是三次状态段，不把最后的 A 合并回最初记录。
  PVE/PBS 有来源任务 ID 的真实执行保留原身份。
- 历史保留 365 天，原始输出/保护 raw evidence 保留 30 天。清理时保留每个保护任务和
  图资源/关系的最新证据、全部未关闭异常；已关闭异常与配置审计按 365 天清理。
  最新证据保留不意味着健康，仍按原采集时间判断 stale/RPO。
- 保护 overview/detail 返回 `totalCount`、`returnedCount`、`truncated`，描述窗口内执行记录。
  `protection-history` 返回带上述元数据的 `{ executions, ... }` 对象。
  overview 每任务至多 200 条，detail/history 至多 200 条；时间轴和最近失败基于返回页，UI 显式提示截断。
- Reflector 通过短生命周期、私有 Unix Socket 上的 `kubectl proxy` 请求
  `PartialObjectMetadataList`，只接受元数据响应，406/非元数据对象不回退为全量读取。
  分页读取 Secrets/ConfigMaps 后只保留受管对象及 `reflected-version`、`reflects` 两项注解。
  任意 annotation（尤其 `last-applied-configuration`）不会进入持久化证据。
- 元数据请求控制传输格式，不改变 kubeconfig 的 RBAC；现有 `secrets:list` 权限仍可读取
  完整 Secret，且元数据本身也可能含敏感注解。生产权限隔离需要单独的来源侧脱敏接口或
  专用凭据/范围设计，本次没有修改集群权限。

接口依据：[Kubernetes 元数据读取](https://kubernetes.io/docs/reference/using-api/api-concepts/#metadata-only-fetches)。
本地测试覆盖 Accept 协商、分页、拒绝完整对象、注解过滤及真实 kubectl 到本地 API fixture 的代理链路；
尚未在 Homelab API Server 上复验此元数据请求。
