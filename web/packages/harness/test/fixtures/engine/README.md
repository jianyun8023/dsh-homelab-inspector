# 采集引擎测试工作区

`test/collector/engine.test.js` 与 `test/collector/workspace.test.js` 以本目录为仓库根启动真实
`CollectorEngine`。它不连接任何设备，脚本输出固定的检查结果。

```text
engine/
  inventory.yaml           2 站点 / 3 节点 / 2 模块 / 1 个 scrutiny protectionJob
  checks/openwrt/check.sh  稳定 ok / warn 路径（module_end warn，退出码 1）
  checks/openwrt/hosts.conf 目标清单：parity-node-ok、parity-node-warn
  checks/proxmox-ve/check.sh      fail + target.error 路径（ssh_unreachable，退出码 2）
  checks/proxmox-ve/hosts.conf    目标清单：parity-node-fail；显示列为不可达的本地 URL
  lib/check-jsonl.sh       marker-v2 → JSONL 适配器（仓库根 lib 的副本）
  lib/check-output.sh      marker 输出辅助（副本，时间写法见下文）
```

## marker 时间

`lib/check-output.sh` 与仓库根同名文件协议一致，只有 marker 时间不同：

- 固定输出 9 位小数 `.000000001Z`。`target_results.observed_at` 按字符串比较，若 marker 只到秒，
  同一秒内 `"…43Z"` 会大于 `"…43.123Z"`，刚写入的结果会查不到。
- 同一模块进程内所有 target 共用一个 `observedAt`（`NESTWATCH_NOW_CACHE`）。
- 每个模块进入 `main` 时对齐到下一个整秒再采集，模块间的 `observed_at` 先后关系固定，
  历史排序不会因运行时抖动翻转。

节点 id 沿用 `parity-node-*`，测试按这些 id 断言。
