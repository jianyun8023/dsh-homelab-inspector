# 群晖 DSM 巡检

通过 SSH 对群晖 DSM 做健康巡检。
硬盘 SMART 不在此重复检查，由 [../scrutiny](../scrutiny/README.md) 模块覆盖
（示例中 `lab-dsm` 以 `host_id=lab-dsm` 上报 Scrutiny）。

## 主机清单

| SSH 别名 | 位置 | 说明 |
| --- | --- | --- |
| `lab-dsm` | 主站 | 192.0.2.21, lab-pve 上的 VM 101（示例） |

`hosts.conf` 由 inventory 中声明了 `dsm` 组件的节点或服务生成，不入库：运行时在 workspace 中生成，
在源码仓库运行时用 `mise run inventory-write` 生成。新增主机时在 inventory 登记节点并在 `components` 中声明 `dsm`
（前提是 `~/.ssh/config` 已配置对应别名，群晖 SSH 端口通常是 2222）。

## 虚拟化 DSM 的注意事项

- 以 PVE VM 运行、数据盘 PCI 直通时，PBS 只备份虚拟引导盘，不包含直通数据盘；数据盘需要在 DSM 内独立备份。
- 单盘 Btrfs 卷或 linear 池没有冗余，`md` 显示 `[1/1] [U]` 只表示阵列完整，不提供磁盘冗余。
- 直通控制器由 DSM 持有后，宿主侧 Scrutiny 的采集结果受设备可见性和枚举顺序影响。
- 虚拟硬件环境常见 `numanod.service`、`sensors.service` 等残留单元失败，以及 `scemd` 对虚拟槽位的大量日志；它们不指向数据盘故障，但应清理或明确忽略。

## 用法

```sh
./checks/dsm/check.sh              # 巡检全部 DSM 主机
./checks/dsm/check.sh lab-dsm      # 只巡检指定主机(可多个)
make dsm-check            # 等价于全部巡检
```

退出码：`0` 全部正常，`1` 有 WARN，`2` 有 FAIL 或主机不可达。

## 检查项

| 项目 | 说明 | 默认阈值 |
| --- | --- | --- |
| ssh | 可达性 + 远端采集是否完整 | 不可达即 FAIL |
| load | 1 分钟负载 vs CPU 核数 | > 核数 x 2 为 WARN |
| memory | 可用内存占比 | < 10% 为 WARN |
| disk / | 系统分区 (md0) 占用 | >= 80% WARN，>= 90% FAIL |
| vol | 各 `/volume<N>` 占用 | >= 80% WARN，>= 90% FAIL |
| raid | `/proc/mdstat` 数据阵列（md2+）降级检测 | 有降级即 FAIL |

说明：
- md0（系统）/ md1（交换）是跨全部机箱槽位的 raid1，空盘位在 mdstat 中
  显示为 `_`（如 `[12/5] [UUUUU_______]`），属群晖设计常态，只展示不告警；
  真实磁盘故障会由数据阵列检查和 Scrutiny SMART 覆盖。
- 阈值可用环境变量覆盖：`MEM_WARN_PCT`、`DISK_WARN_PCT`、`DISK_FAIL_PCT`、`LOAD_WARN_FACTOR`。
