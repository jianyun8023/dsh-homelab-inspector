# fnOS NAS 巡检

通过 SSH 对 fnOS（飞牛）NAS 做健康巡检。

## 主机清单

| SSH 别名 | 位置 | 说明 |
| --- | --- | --- |
| `lab-nas` | 主站 | 192.0.2.20, lab-pve 上的 VM 110，虚拟系统盘 + 直通 NVMe 数据盘（示例） |

`hosts.conf` 由 inventory 中声明了 `fnos` 组件的节点或服务生成，不入库：运行时在 workspace 中生成，
在源码仓库运行时用 `mise run inventory-write` 生成。新增主机时在 inventory 登记节点并在 `components` 中声明 `fnos`
（前提是 `~/.ssh/config` 已配置对应别名）。

## 用法

```sh
./checks/fnos/check.sh            # 巡检全部 fnOS 主机
./checks/fnos/check.sh lab-nas    # 只巡检指定主机(可多个)
make fnos-check           # 等价于全部巡检
```

退出码：`0` 全部正常，`1` 有 WARN，`2` 有 FAIL 或主机不可达。

## 检查项

| 项目 | 说明 | 默认阈值 |
| --- | --- | --- |
| ssh | 可达性 + 远端采集是否完整 | 不可达即 FAIL |
| load | 1 分钟负载 vs CPU 核数 | > 核数 x 2 为 WARN |
| memory | 可用内存占比 | < 10% 为 WARN |
| disk / | 系统盘占用 | >= 80% WARN，>= 90% FAIL |
| vol | fnOS 存储卷（`/vol<N>`、`/fs`，不含网络子挂载）占用 | >= 80% WARN，>= 90% FAIL |
| smart | 每块物理盘的 SMART 健康状态 | 非 PASSED 即 FAIL |
| systemd | 失败的 systemd 单元 | 有即 WARN 并列名 |
| docker | 容器运行数 | 只展示 |

通用镜像装在非原装硬件上时，常见的可忽略失败单元有：
`led-set.service`、`set_gpio-init.service`（原装 NAS 灯控/GPIO）、
`nut-monitor.service`、`nut-server.service`（无 UPS）、`swapfile.swap`。
忽略项按主机写在 `systemd-ignore.conf`（格式 `<ssh-alias>\t<unit> [unit ...]`），该文件不入库：
仓库只提供 [systemd-ignore.conf.example](systemd-ignore.conf.example)，运行时放在
workspace 的 `checks/fnos/` 下，本地运行时放在本目录。未列入清单的新失败单元仍会 WARN。

## 虚拟化 fnOS 的注意事项

- 以 PVE VM 运行、数据盘 PCI 直通时，PBS 只能备份虚拟系统盘，直通数据盘需要在 fnOS 内独立备份。
- 单块 NVMe 组成的 `md raid1 [1/1] [U]` 只表示阵列完整，不提供磁盘冗余。
- fnOS 内的 Scrutiny Collector 可能因 smartctl JSON 字段类型不兼容而上传失败；此时 Scrutiny 中的
  fnOS 记录是旧数据，修复前以本模块的 `smart` 检查和来宾内 `smartctl` 为准。
- 系统盘镜像可由 `fnos-image` 保护来源核对（目录 `<prefix>-YYYYMMDD-HHMMSS`，文件
  `<device><分区>.img.gz`），见[保护控制面](../../docs/protection-control-plane.md)。
