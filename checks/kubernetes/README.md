# Kubernetes 集群巡检

通过 kubectl 对集群做健康巡检，含 k3s 专属检查。

## 集群清单

| context | 位置 | 说明 |
| --- | --- | --- |
| `k3s` | 异地站 | k3s，示例成员 `k3s-node-1`、`k3s-node-2`（控制节点）与 `k3s-node-3`（存储节点）；`k3s-node-1` 是 [../proxmox-ve](../proxmox-ve/README.md) `edge-pve` 上的 VM |

目标以 inventory 的 `checks[kubernetes].targets` 为准，生成 `clusters.conf`（不入库；运行时在 workspace 中生成，
在源码仓库运行时用 `mise run inventory-write` 生成）。集群行是
`context<TAB>说明`；成员行是 `node ID<TAB>说明<TAB>context`，context 从唯一的
`cluster-member` 父节点解析，父节点也必须声明 `kubernetes` 组件。
成员的 inventory ID 必须与 Kubernetes Node 名称一致。

每个成员节点分别记录 Ready、
MemoryPressure、DiskPressure、PIDPressure 以及存在时的 NetworkUnavailable。
Ready 非 True 为 FAIL；压力为 True/Unknown 为 WARN；请求失败或必要条件缺失为采集失败。
调度封锁只作说明。集群级 GitOps、Pod、PVC 和事件结果仍归集群目标 `k3s`，不复制到成员。

成员的 `node-exporter`、`kube-state-metrics` 节点标签和 Scrutiny `host_id` 分别登记在 inventory
的 `observability` 中；这三类 selector 分别提供主机资源指标、Kubernetes 节点信息和磁盘/SMART
指标。只有存在可区分到单节点的 Loki 标签时才登记日志 selector（示例中只有 `k3s-node-2`），
其他节点不按名称猜测日志映射。

## 关键依赖

示例 inventory 用显式连线登记集群的单点依赖：

- 网关 `k3s-gw` 的 TCP 80/443 单点 DNAT 到 `k3s-node-2`（`ingress` 连线）；即使 Traefik 的
  ServiceLB 运行在全部节点上，外部入口也不会因此自动成为多节点。
- NFS PVC 依赖存储节点 `k3s-node-3`（`storage` 连线）；固定在某个节点的 local-path PVC
  同样是该节点的单点依赖。PVC 数量随集群变化，按需在 inventory 中更新连线说明。
- `cluster-member` 是集群成员语义，不把物理节点误画成网关的虚拟来宾。

## 部署配置

集群若以 Argo CD 管理 GitOps 工作负载，日常变更应在清单仓库完成并推送，随后确认 GitOps 已收敛：

```sh
kubectl --context k3s -n argocd get applications
./checks/kubernetes/check.sh k3s
```

凭据从运行环境注入，不应新增明文 Secret 到 Git。

## 用法

```sh
./checks/kubernetes/check.sh              # 巡检全部集群
./checks/kubernetes/check.sh k3s          # 只巡检指定集群(可多个)
./checks/kubernetes/check.sh k3s-node-3   # 只巡检该节点
make kubernetes-check     # 等价于全部巡检
```

退出码：`0` 全部正常，`1` 有 WARN，`2` 有 FAIL 或集群不可达。

## 检查项

| 项目 | 说明 | 判定 |
| --- | --- | --- |
| api | apiserver 可达性与 server 版本 | 不可达即 FAIL |
| nodes | 节点 Ready 比例，封锁节点单独提示 | 有 NotReady 即 FAIL |
| pressure | 节点 Memory/Disk/PID 压力 | 有压力即 WARN |
| readyz | `/readyz?verbose` 全量健康项（k3s） | 有失败项即 FAIL |
| etcd | 嵌入式 etcd voter 成员（k3s） | 存在非 voter 节点为 WARN |
| addons | HelmChart addon 状态（k3s） | Failed=True 为 WARN |
| gitops | Argo CD Application 同步与健康状态 | OutOfSync/非 Healthy 为 WARN，Degraded/Missing 为 FAIL |
| pods | 全部命名空间 Pod 状态 | CrashLoop/ImagePull 等 FAIL，其他异常 WARN |
| restarts | 24h 内发生重启的 Pod | 有即 WARN |
| pvc | PVC 绑定状态 | 未 Bound 为 WARN |
| events | API 当前保留的 Warning 事件对象，列出前 5 条 | 超过 EVENT_WARN_COUNT 时 WARN，查询失败时 FAIL |

k3s 专属项（readyz/etcd/addons）按 server 版本自动识别，普通 k8s 集群自动跳过。

节点级时序数据通过 `homelab_observability_context` 取得已登记 selector，再由
`homelab_metrics_read` 读取。常用事实来源包括 `node_uname_info`、
`node_cpu_seconds_total`、`node_memory_MemAvailable_bytes`、`kube_node_info`、
`kube_node_status_condition` 和 `scrutiny_device_status`；巡检 message 不作为结构化指标使用。

可用环境变量：`KUBE_TIMEOUT`（kubectl 请求超时，默认 10s）、`EVENT_WARN_COUNT`（默认 5，取值 0 到 999999999，设为 0 即有事件就告警）。事件的保留时间由集群决定。
