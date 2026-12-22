# OpenWrt 软路由巡检

通过 SSH 对 OpenWrt 软路由做健康巡检。
示例中两站点的路由器运行 mosdns（可选 OpenClash），并通过 WireGuard `wg0` 组网互联
（拓扑见[根 README](../../README.md#示例拓扑)）。

## 主机清单

| SSH 别名 | 位置 | IP | 备注 |
| --- | --- | --- | --- |
| `lab-router` | 主站 | 192.0.2.1 | 主站软路由 |
| `edge-router` | 异地站 | 198.51.100.1 | 异地站软路由 |
| `k3s-gw` | 异地站 | 203.0.113.1 | k3s 网段网关，edge-pve 上的 VM |

`hosts.conf` 由 inventory 中声明了 `openwrt` 组件的节点或服务生成，不入库：运行时在 workspace 中生成，
在源码仓库运行时用 `mise run inventory-write` 生成。新增路由器时在 inventory 登记节点并在 `components` 中声明 `openwrt`
（前提是 `~/.ssh/config` 已配置对应别名）。

## 用法

```sh
./checks/openwrt/check.sh                  # 巡检全部主机
./checks/openwrt/check.sh lab-router       # 只巡检指定主机(可多个)
make openwrt-check        # 等价于全部巡检
```

退出码：`0` 全部正常，`1` 有 WARN，`2` 有 FAIL 或主机不可达，可直接接入 cron / 监控。

## 检查项

| 项目 | 说明 | 默认阈值 |
| --- | --- | --- |
| ssh | 可达性 + 远端采集是否完整 | 不可达即 FAIL |
| load | 1 分钟负载 vs CPU 核数 | > 核数 x 2 为 WARN |
| memory | 可用内存占比 | < 10% 为 WARN |
| overlay | 可写分区占用 | >= 80% WARN，>= 90% FAIL |
| wan | WAN 口状态与公网 IP | down 即 FAIL |
| ping gw / net | 网关与 223.5.5.5 延迟 | 不可达即 FAIL |
| dns | 域名解析 | 失败为 WARN |
| wg | WireGuard 接口与 keepalive 对端握手时效 | 有接口但 keepalive 对端超时为 WARN |
| mosdns | 进程与 UDP 监听 | 已启用未运行 FAIL，无监听 WARN |
| mosdns 上游 | 实读 mosdns 配置中的上游 addr 列表 | 信息级，取不到不告警 |
| openclash | 内核进程 + API `/version` | 已启用未运行 FAIL，API 无响应 WARN |
| 代理出口 | 经 mixed_port 请求 generate_204（自动带代理认证） | 非 204 为 WARN |
| conntrack | NAT 连接数占用 | >= 80% WARN，>= 90% FAIL |
| temp | SoC 温度（取最高 thermal zone） | >= 80°C WARN，>= 90°C FAIL |

说明：
- WireGuard 只强制检查带 persistent-keepalive 的对端（站点互联），
  按需接入的客户端对端不计入告警；超时阈值默认 300s，可用 `WG_STALE_S` 覆盖。
  uci 中未配置 wireguard 接口的设备不报"无活动接口"。
- mosdns / openclash 未安装的路由器会自动跳过对应检查；
  服务自身 uci 配置禁用（`mosdns.config.enabled='0'` / `openclash.config.enable='0'`）时
  视为有意关闭，只作展示不告警；已启用但未运行报 FAIL。

阈值均可用环境变量覆盖，例如：

```sh
TEMP_WARN_C=70 OVERLAY_WARN_PCT=70 ./checks/openwrt/check.sh
```

## 定时巡检示例

```cron
# 每小时巡检一次，异常时输出(可接邮件/通知)
0 * * * * /path/to/dsh-homelab-inspector/checks/openwrt/check.sh || true
```
