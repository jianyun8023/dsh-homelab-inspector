# DNS 集中管控与设备 DNS 关系分析

> 数据来源声明：本文以仓库根 `inventory.example.yaml` 的虚构两站点为例说明 DNS 链路与面板口径。
> 实际站点的链路以 `checks/adguard-home/check.sh`、`checks/openwrt/check.sh` 实机巡检为准；
> 旧文档与实采不一致时以实采为准。站点实采记录保存在私有配置库。

## 示例 DNS 链路

```text
客户端（主站 LAN：lab-router dnsmasq 通过 DHCP option 6 下发路由器本机与 AGH 两个 DNS；
       未设 option 6 的站点默认下发本机）
  -> AdGuard Home  lab-dns  192.0.2.53  (PVE CT 105, 53/853 监听)
       上游: udp://192.0.2.1:5335
       bootstrap: 公网 DNS
       重定向: 若干条 `域名 = 答案` 规则
  -> mosdns  lab-router  192.0.2.1:5335
       上游: 公网 DNS / DoH / DoT
  -> 公网 DNS
```

异地站独立成链：`edge-router` 的 mosdns 上游同为公网 DNS，**不依赖主站的 lab-dns**。
`k3s-gw`（K3s 网关）的 mosdns 可以在配置中禁用，此时巡检如实报告未启用。

## 各设备 DNS 角色

| 节点 | 角色 | 依据 |
| --- | --- | --- |
| lab-dns (192.0.2.53) | 面向全网的 DNS 入口（AdGuard Home），上游回指主站 mosdns:5335 | checks/adguard-home/check.sh 实采 |
| lab-router (192.0.2.1) | mosdns 分流，监听 5335 供 AGH 回指；自身上游为公网 DoH/DoT | checks/openwrt/check.sh 实采 |
| edge-router (198.51.100.1) | 异地站本地 mosdns，上游同为公网，独立于主站 DNS 链 | checks/openwrt/check.sh 实采 |
| k3s-gw (203.0.113.1) | mosdns 已禁用，DNS 角色待定 | checks/openwrt/check.sh 实采 |

inventory 中只登记实采验证过的依赖边，示例为
`lab-dns -> lab-router (kind: dns, label: 上游 DNS :5335)`。

## DNS 管控面板数据口径

驾驶舱「DNS」页（`web/packages/harness/src/client/components/Dns.jsx`）展示两类数据：

- **登记关系**：inventory 中 `kind: dns` 的边，人工维护，表达已验证的依赖。
- **实采对照**：dns 模块的 `上游 DNS` / `bootstrap` / `重定向`（计数）/ `重定向规则`
  （逐条 `域名 = 答案`）/ `dns 查询` / `服务摘要`，openwrt 模块的 `mosdns` / `mosdns 监听`
  （逐条 addr:port）/ `mosdns 上游` / `DHCP 下发` 检查项，由小时调度自动刷新。
  两者不一致即漂移，面板如实展示，不做自动修复；采集失败的节点在卡片内联展示
  失败原因（如 ssh_unreachable），不伪造正常。

管控入口目前为置灰占位：写操作（改 rewrite、改上游）未获授权，扩展前须按 AGENTS.md「项目目标与权限边界」中基础设施写操作的要求先设计并获得确认。

## 已知空白（未采集，不得当成事实）

- `DHCP 下发` 只采集 dnsmasq 下发给客户端的 option 6。仍未采集的是：客户端若选用
  路由器本机 dnsmasq 作为 DNS，dnsmasq 自身的上游指向（可能回指 AGH 或 mosdns）。
- mosdns 完整配置（分流规则、hosts、缓存）只提取了 `addr:` 上游行与监听地址。
- AGH 的过滤规则、客户端设置、查询日志分析不在本面板范围。
- 拓扑图、外部文档或 CMDB 中记载的 DNS 依赖若与实采不符，以实采为准，
  不把文档记载直接登记为 inventory 的 `kind: dns` 边。
