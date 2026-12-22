# DNS 服务器巡检

通过 SSH 对 DNS 服务器（AdGuard Home）做健康巡检，并实读 AGH 配置
（上游 DNS、bootstrap、重定向规则）供 DNS 管控面板对照，见
[../../docs/dns-control-plane.md](../../docs/dns-control-plane.md)。

## 服务器清单

| SSH 别名 | 位置 | 说明 |
| --- | --- | --- |
| `lab-dns` | 主站 | 192.0.2.53, AdGuard Home, PVE LXC 容器（示例） |

`servers.conf` 由 inventory 中声明了 `adguard-home` 组件的节点或服务生成，不入库：运行时在 workspace 中生成，
在源码仓库运行时用 `mise run inventory-write` 生成。新增服务器时在 inventory 登记节点并在 `components` 中声明 `adguard-home`
（前提是 `~/.ssh/config` 已配置对应别名）。

## 用法

```sh
./checks/adguard-home/check.sh            # 巡检全部 DNS 服务器
./checks/adguard-home/check.sh lab-dns    # 只巡检指定服务器(可多个)
make adguard-home-check   # 等价于全部巡检
```

退出码：`0` 全部正常，`1` 有 WARN，`2` 有 FAIL 或主机不可达。

## 检查项

| 项目 | 说明 | 判定 |
| --- | --- | --- |
| ssh | 可达性 + 远端采集是否完整 | 不可达即 FAIL |
| memory | 可用内存占比 | < 10% 为 WARN |
| disk / | 根分区占用 | >= 80% WARN，>= 90% FAIL |
| adguard | AdGuardHome 进程与版本 | 未运行即 FAIL |
| 监听 53 | DNS tcp/udp 53、DoT 853 监听 | 53 未监听即 FAIL |
| web 管理 | 管理界面 HTTP 状态码（端口从 AdGuardHome.yaml 读取） | 2xx/3xx 正常，无响应 WARN |
| dns 查询 | 从本机直接向服务器发 udp 53 查询（www.baidu.com） | 失败即 FAIL |
| 上游 DNS | 实读 AdGuardHome.yaml 的 upstream_dns | 信息级，取不到不告警 |
| 重定向 | 实读 rewrites 规则数与明细（另有 bootstrap dim 行） | 信息级，取不到不告警 |

说明：
- LXC 容器的 `/proc/loadavg` 反映的是宿主机负载，load 只展示不告警。
- 阈值可用环境变量覆盖：`MEM_WARN_PCT`、`DISK_WARN_PCT`、`DISK_FAIL_PCT`。
