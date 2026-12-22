# gateway/ - nginx 反代网关巡检

巡检 nginx 反代网关（示例中为主站 `lab-proxy`，192.0.2.80，lab-pve 上的 LXC），
网关承载 `*.example.com` 等站点（如 `harness.example.com`），由 nginx + nginx-ui 管理。
`hosts.conf` 由 inventory 的 `checks[gateway].targets` 生成，不入库。

## 检查项

| 项        | 说明                                              | 告警                       |
| --------- | ------------------------------------------------- | -------------------------- |
| ssh       | 连接可达                                          | FAIL                       |
| load      | load1 > nproc × 2                                 | WARN                       |
| memory    | 可用 < 10%                                        | WARN                       |
| disk /    | ≥ 80% WARN, ≥ 90% FAIL                            | 按级别                     |
| nginx     | systemd 状态 / `nginx -t` / 80/443 监听           | 异常 FAIL                  |
| nginx-ui  | systemd 状态 / 9000 监听                          | 未运行 WARN                |
| 后端可达  | 解析所有 `proxy_pass` 的 IP:port，`nc` 探测       | 有 down 则 WARN            |
| upstream  | 解析 `nginx -T` 中 upstream 块成员并 `nc` 探测    | 有 down 则 WARN            |
| 站点 http | 对精确 server_name 逐个 `curl -H Host` 探测状态码 | 非 2xx/3xx/401/403 则 WARN |

直连后端与 upstream 目标来自 `/etc/nginx/sites-enabled/`、`/etc/nginx/conf.d/`
及 `nginx -T` 全量配置（包括 k3s Traefik 入口、PVE `backend_server` 这类 upstream 块）。
站点 HTTP 探测跳过通配 server_name 与 localhost。

## 用法

```sh
make gateway-check          # 巡检全部网关
./checks/gateway/check.sh          # 同上
./checks/gateway/check.sh lab-proxy      # 指定主机
```

## 阈值覆盖

```sh
MEM_WARN_PCT=15 ./checks/gateway/check.sh
```

## JSONL 图观测

`--format=jsonl` 在保留原有检查事件、`checkId`、退出码和失败语义的同时，
为每个已解析且配置语法正常的 `proxy_pass`、`upstream` 成员和精确站点域名
输出 `endpoint_observed` 与 `relation_observed` 事件。`resourceId` 由网关目标、
来源类型、名称和 host:port 稳定派生；关系证据包含 URL、来源名称及 `up/down` 状态。
上游不可达或站点返回异常状态映射为 `warn`。SSH 不可达或 `nginx -t` 配置错误时
不会生成端点/关系健康观测；配置错误另以网关 `service_status=fail` 事件保留证据，
便于 projection 展示 `unknown`/`stale` 真值边界。
