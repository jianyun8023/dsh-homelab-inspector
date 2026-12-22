# Proxmox VE 宿主机巡检

通过 SSH 对 PVE 宿主机做健康巡检。

## 宿主机清单

| SSH 别名 | 位置 | 说明 |
| --- | --- | --- |
| `lab-pve` | 主站 | 192.0.2.10；VM：DSM、开发桌面、fnOS；CT：PostgreSQL、DNS 等（示例） |
| `edge-pve` | 异地站 | 198.51.100.10；VM：k3s-gw、k3s-node-1（示例） |

`hosts.conf` 由 inventory 中声明了 `proxmox-ve` 组件的节点或服务生成，不入库：运行时在 workspace 中生成，
在源码仓库运行时用 `mise run inventory-write` 生成。新增宿主机时在 inventory 登记节点并在 `components` 中声明 `proxmox-ve`
（前提是 `~/.ssh/config` 已配置对应别名）。硬件基线与各宿主机的状态记录保存在私有配置库。

## 备份与运维注意事项

- PBS 备份只包含来宾的虚拟磁盘；PCI 直通给 DSM/fnOS 的数据盘不会进入 PVE 快照，必须在来宾或
  其他存储上独立备份。
- 数据库容器的 PVE 快照只保证文件系统/崩溃一致性，不能替代数据库逻辑备份。
- `storage` 检查覆盖 PBS 存储的可用性和容量占用，不检查最近一次备份是否成功或是否过期；
  备份执行结果由 `proxmox-pbs` 保护来源投影，见[保护控制面](../../docs/protection-control-plane.md)。
- 来宾 `onboot=0` 时，PVE 重启后需要人工启动；宿主与来宾共用单块系统盘时，本地虚拟磁盘没有镜像冗余。
- 使用 DKMS 驱动（如 `i915-sriov-dkms`）的宿主，升级内核后要复核模块构建、VF 和网络链路。

## 用法

```sh
./checks/proxmox-ve/check.sh            # 巡检全部宿主机
./checks/proxmox-ve/check.sh lab-pve    # 只巡检指定宿主机(可多个)
make proxmox-ve-check     # 等价于全部巡检
```

退出码：`0` 全部正常，`1` 有 WARN，`2` 有 FAIL 或主机不可达。

## 检查项

| 项目 | 说明 | 默认阈值 |
| --- | --- | --- |
| ssh | 可达性 + 远端采集是否完整 | 不可达即 FAIL |
| load | 1 分钟负载 vs CPU 核数（宿主机真实负载） | > 核数 x 2 为 WARN |
| memory | 可用内存占比 | < 10% 为 WARN |
| disk / | 根分区占用 | >= 80% WARN，>= 90% FAIL |
| vm / ct | 虚拟机/容器运行数，停止的列出名字（可能是故意关机，不告警） | 只展示 |
| storage | `pvesm status` 各存储池占用与状态 | 非 active FAIL，>= 80% WARN，>= 90% FAIL |

其他说明：
- 头部展示 PVE 版本、uptime 和当前 CPU 最高的进程（用于解释负载来源）。
- 阈值可用环境变量覆盖：`LOAD_WARN_FACTOR`、`MEM_WARN_PCT`、`DISK_WARN_PCT`、
  `DISK_FAIL_PCT`、`STORAGE_WARN_PCT`、`STORAGE_FAIL_PCT`。
