# collector-parity 夹具

Go Collector 与 TS 采集引擎（Phase 0）的对拍基线。它不连接任何真实设备，
只验证两套引擎在同一份 inventory、同一份 SQLite 上产出相同的端点 JSON 与行。

## 目录

```text
collector-parity/
  inventory.yaml                 2 站点 / 3 节点 / 2 模块 / 1 个 scrutiny protectionJob
  checks/openwrt/check.sh        稳定 ok / warn 路径（module_end warn, exit 1）
  checks/openwrt/hosts.conf      目标清单：parity-node-ok、parity-node-warn
  checks/pve/check.sh            fail + target.error 路径（ssh_unreachable, exit 2）
  checks/pve/hosts.conf          目标清单：parity-node-fail
  lib/check-jsonl.sh             marker-v2 → JSONL 适配器（仓库根 lib 的副本）
  lib/check-output.sh            marker 输出辅助（副本，见下方时间说明）
  golden/meta.json               夹具摘要、runId、端点 key、行数
  golden/endpoints.json          /v1 端点响应快照
  golden/rows.json               runs/module_results/target_results/check_results/
                                 anomaly_occurrences 行
```

## 为什么模块叫 openwrt / pve

`internal/config` 启动时会执行 `inventorygen.Build + Check`，模块名必须命中
`internal/inventorygen` 的 renderer allowlist（openwrt/pve/fnos/dsm/dns/gateway/
hass/ups 是 `ssh_hosts_v1`）。因此夹具直接复用 `openwrt`、`pve` 两个名字，
并让 `hosts.conf` 第一列与 inventory targets 一致。`pve` 的显示列写成
`http://127.0.0.1:9`，使同一份 conf 也能被 `internal/scrutiny.New` 当作实例清单
解析（`cmd/collector` 要求 inventory 中存在 scrutiny protectionJob 绑定）。
该 URL 不可达，只用于来源初始化，不产生真实网络依赖。

## marker-v2 时间

`lib/check-output.sh` 与仓库根同名文件协议一致，差异只在 marker 时间：

- 固定输出 9 位小数 `.000000001Z`。Go 侧 `target_results.observed_at` 是
  RFC3339Nano 字符串，而 `formatTime(now)` 会裁掉尾随 0；若 marker 只到秒，
  同一秒内 `"…43Z"` 会按字符串比较大于 `"…43.123Z"`，导致
  `LatestTargetAt(now)` / `BuildProjectionAt` 查不到刚写入的结果。
- 同一模块进程内所有 target 共用一个 `observedAt`（`NESTWATCH_NOW_CACHE`）。
- 每个模块进入 `main` 时对齐到下一个整秒再采集，因此模块间的 `observed_at`
  先后关系固定，`/v1/history` 的 `observed_at DESC` 排序不会因运行时抖动翻转。

检查项、标签、消息全部固定，只有秒级时间随运行变化；对拍脚本会把这些时间
归一化为 `<timestamp>`。

## 生成与比较

```bash
cd web/packages/harness
mise exec -- node scripts/collector-oracle.js --update   # 覆盖 golden
mise exec -- node scripts/collector-oracle.js            # 重新生成并与 golden 比较
mise exec -- node scripts/collector-parity.js            # Go oracle + TS 引擎逐字段比较
```

从仓库 `web/` 目录运行时：

```bash
cd web
mise exec -- node packages/harness/scripts/collector-oracle.js --update
mise exec -- node packages/harness/scripts/collector-parity.js
```

`collector-oracle.js` 用 `mise exec -- go build` 构建真实 Go Collector（`GOCACHE`
使用临时目录），以本目录为 `NESTWATCH_REPO_ROOT`、临时数据目录和 Unix Socket 启动，
触发一次全模块 run 后导出端点与数据库行。`collector-parity.js` 先确认 TS 引擎入口，
再复用同一个数据目录调用 TS 引擎；TS 入口契约见脚本头部注释。

## 当前可比较范围

默认 golden 覆盖：`/v1/health`、`/v1/inventory`、`/v1/overview`、`/v1/graph`、
`/v1/nodes/{id}`、`/v1/history`（全局 + 每模块 + 每目标）、`/v1/runs/{id}`、
`/v1/projections/{id}`、`/v1/observability/context?target=`，以及
runs/module_results/target_results/check_results/anomaly_occurrences 五张表的行。

`/v1/storage` 与 `/v1/protection` 默认不进入 golden：前者依赖外部 Scrutiny，
后者包含 executionId/刷新时间。需要时用 `--include-storage` / `--include-protection`
重新生成 golden，并确保 TS 侧 `collectParitySnapshot` 同步实现这些端点 key，
否则对拍会按缺失字段报差异。

## 归一化字段

对拍前统一替换为占位符：所有 RFC3339 UTC 时间（`generatedAt`、`loadedAt`、
`observedAt`、`queuedAt`/`startedAt`/`finishedAt`、history `start`/`end`、`nextAt`、
`ackExpiresAt` 等）以及 `rawOutput` 内嵌 JSONL 中的时间。`runId` 默认保留（两套
引擎读同一个 DB），需要时可加 `--normalize-run-id`；`--include-protection` 时
executionId 也会归一化。
