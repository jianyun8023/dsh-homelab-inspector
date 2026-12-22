# UPS 巡检模块

检查连接在服务器上的 UPS（不间断电源）健康状态，通过 NUT（Network UPS Tools）的 `upsc` 命令采集。

## 覆盖主机

| 主机 | 位置 | 说明 |
|------|------|------|
| lab-pve | 主站 (192.0.2.10) | PVE 宿主机，NUT 已配置（示例） |

`ups.conf` 由 inventory 的 `checks[nut].targets` 生成，不入库。

## 检查项

| 检查项 | 阈值 | 级别 |
|--------|------|------|
| NUT 可达性 | upsc 无响应或未安装 | FAIL |
| UPS 状态 | `LB`（低电量） | FAIL |
| UPS 状态 | `OB`（市电中断/电池供电） | WARN |
| UPS 状态 | `RB`（需要更换电池） | WARN |
| 电池电量 | < 15% | FAIL |
| 电池电量 | < 30% | WARN |
| 剩余时间 | < 5 分钟 | FAIL |
| 剩余时间 | < 10 分钟 | WARN |
| UPS 负载 | > 95% | FAIL |
| UPS 负载 | > 80% | WARN |

输入电压、温度、设备型号作为信息展示（dim 行），不触发告警。

## 用法

```sh
./checks/nut/check.sh               # 巡检全部 UPS 主机
./checks/nut/check.sh lab-pve       # 只巡检指定主机
SSH_OPTS="-o ConnectTimeout=5" ./checks/nut/check.sh   # 自定义 ssh 参数
CHARGE_WARN_PCT=40 ./checks/nut/check.sh               # 覆盖阈值
```

## 说明

- 兼容 Debian/PVE（`/usr/bin/upsc`）与 Synology DSM（`/usr/syno/bin/upsc`）两种路径。
- 自动探测 UPS 设备名：优先 `upsc -l` 列表，兜底尝试 `ups` / `auto` 常见名称。
- 巡检脚本只读不写，通过 `ssh <alias> 'sh -s'` 一次连接完成采集。
- 退出码：`0` 全部正常，`1` 有 WARN，`2` 有 FAIL 或主机不可达。
- 没有可用 UPS/NUT 的主机不要登记到本模块的巡检绑定；之后重新接入时应作为新的受控配置并完成
  真机验收，不能沿用旧健康结论。
