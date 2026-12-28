# 插件内采集引擎

把原 Go Collector 的职责搬进 `dsh-homelab-inspector` 宿主进程。设计见
[`docs/collector-in-plugin-design.md`](../../../../../docs/collector-in-plugin-design.md)，
实施计划与模块契约见
[`docs/collector-in-plugin-implementation.md`](../../../../../docs/collector-in-plugin-implementation.md)。

## 约定

- `engine.ts` 导出 `CollectorEngine extends Service`，以 `ctx.nestwatchCollector` 注册。
  引擎注入 `dsh-base` 提供的 `timer`、`subprocess` 和 `credentials`。启动和卸载由 `ctx.effect` 管理。
- `ctx.timeout` 对齐整点，`ctx.interval` 刷新保护来源、执行保留策略。调度只触发本地代码，不产生模型对话。
- 引擎随插件 `apply()` 无条件挂载；没有独立的 Collector 进程、Socket 或 HTTP 采集路径。
- 模块与 Go 包一一对应，函数名、SQL、字段语义尽量保持同名，便于对照和回退。
- SQLite 用 `node:sqlite`，HTTP 用全局 `fetch`。数据目录默认由 `resolveDshHome` 解析到 `$DSH_HOME/nestwatch`。
- 时间统一用 UTC ISO 字符串（与 Go 的 `time.RFC3339Nano` 输出一致），
  比较/排序按字符串即可。
- 数据库 schema 保持 v6；迁移按 Go 侧版本顺序执行，不允许删库切换。
- `executor.ts` 经 `ctx.subprocess.spawn` 执行 `checks/<module>/check.sh --format=jsonl <targets>`。
  脚本从包内 `resources/` 同步到工作区。TP-Link 的入口固定为包内 `scripts/tplink-collector.js`。
  只在该模块执行前解析固定的 DSH 凭据引用 `NESTWATCH_TPLINK_PASSWORD`，不缓存密码。
  保护来源的 SSH、kubectl 和短时元数据代理同样由宿主启动、终止，子进程只接收白名单环境变量。
- 所有对外响应必须符合 `src/types.ts` 的 Typert 契约；测试以 `../lib/collector/`
  产物为准（`pnpm --filter dsh-homelab-inspector test` 会先构建）。

## 目录

```text
src/collector/
  engine.ts        采集引擎 Service（生命周期、对外 API、调度接线）
  config.ts        配置解析（repoRoot / dataDir / inventoryPath / 超时）
  contracts.ts     引擎内部类型与对外 API 契约
  inventory.ts     inventory.yaml 解析、校验、目标派生
  contract.ts      marker-v2 JSONL 解析与校验
  executor.ts      子进程执行（进程组、超时、输出上限、env 白名单）
  runner.ts        运行队列、调度、结果落库
  store.ts         SQLite（schema v6、迁移、查询、保留策略）
  projection/      overview / graph / history / protection 投影
  sources/         scrutiny / observability / protection / tplink
  inventorygen.ts  从 inventory 生成模块目标清单（替代 cmd/inventory-gen）
```

## 禁止事项

- 不把 SSH/kubeconfig 内容写进日志、错误消息或 UI。
- 不用缓存、fixture 或默认值冒充“当前正常”；无数据、失败、stale 必须显式表达。
- 不在引擎里执行模型传入的任意命令；只执行 inventory 白名单中的固定脚本。
- 不存在独立的 Collector 进程、Socket 或桥接端口；引擎就在宿主进程内。
