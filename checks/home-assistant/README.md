# hass/ - Home Assistant OS (HAOS) 巡检

巡检 Home Assistant OS，示例 inventory 中两站点各一台：

| 主机 | 位置 | 说明 |
| --- | --- | --- |
| `lab-hass` | 主站 192.0.2.30 | HAOS，SSH 端口 22222 |
| `edge-hass` | 异地站 198.51.100.30 | HAOS，SSH 端口 22222 |

`hosts.conf` 由 inventory 的 `checks[home-assistant].targets` 生成，不入库。设备离线后重新加入巡检时，
单次采集结果只证明当次状态，不代表长期健康；拓扑只登记 LAN 关系，不根据 ARP 猜测实际 AP。

## 检查项

| 项 | 说明 | 告警 |
| --- | --- | --- |
| ssh | 连接可达 | FAIL |
| load | load1 > nproc × 2 | WARN |
| memory | 可用 < 10% | WARN |
| disk /mnt/data | 数据分区 ≥ 80% WARN, ≥ 90% FAIL | 按级别 |
| ha core | 版本 + boot 开关 + 有可用更新 | boot 关/有更新 WARN |
| supervisor | 版本 + healthy | unhealthy FAIL |
| addons | 插件状态(非 started 逐个列出) | WARN |

> HAOS 根分区 `/` 是只读 squashfs（恒 100% 属正常），磁盘水位以 `/mnt/data` 为准。

## 用法

```sh
make home-assistant-check # 巡检全部 HAOS
./checks/home-assistant/check.sh             # 同上
./checks/home-assistant/check.sh lab-hass    # 指定主机
./checks/home-assistant/check.sh edge-hass
```

## 阈值覆盖

```sh
DISK_WARN_PCT=70 ./checks/home-assistant/check.sh
```
