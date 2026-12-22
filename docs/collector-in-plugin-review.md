# 采集器并入插件：多角度复核与遗留问题

> 历史记录：本文描述 NestWatch 把 Go 采集器并入插件的过程，其中的 schema v6、迁移路径、Go/TS 对拍资产与容器部署（Compose、镜像、容器冒烟与部署脚本）已不再适用。当前数据库与升级约定见 [AGENTS.md](../AGENTS.md) 与 [组件模型设计](component-model.md)，运行方式见 [DSH Desktop 运行手册](ops-deployment-backup-upgrade-rollback.md)。

日期：2026-12-05。对象：Phase 0–4 交付后的工作树（`codex/native-dsh-panels`）。
性质：**本地复核记录**，不替代真机、容器与生产验证；不据此对 Homelab 当前健康下结论。

## 结论

- 功能主体、契约、数据模型与测试达到可交付状态；独立 reviewer 两轮复核后判定“可交付”。
- 剩余问题集中在**部署验证缺口**（docker-smoke、部署主机）、**真机/真实来源未验证**、
  **少数契约与性能边界**，均不阻塞代码合入，但阻塞“生产升级完成”的宣告。
- 本轮已修复的问题见文末“复核闭环”。

## 1. 功能与契约

| 项 | 现状 | 风险 | 建议 |
| --- | --- | --- | --- |
| `EngineStatus.state` 的 `starting`/`disabled` | `ctx.get()` 在插件激活前返回 undefined、卸载后服务消失，网关只能抛 `engine_unavailable` | 契约声明了 4 个状态，实际只观测到 `ready`/`failed` | 要么把 `starting`/`disabled` 从契约删除，要么由网关聚合；低优先级 |
| `nextScheduledAt` | 在 `failed`/`starting` 仍返回下一个整点 | 设置页可能显示“已排程”但引擎已失败 | 仅在 `ready` 且调度开启时返回；低 |
| Remote `signal` | 21 个方法接收 `signal` 但未向下传递（仅保护刷新用自己的 AbortController） | 浏览器取消不会中断 Prometheus/Loki/Scrutiny 查询，只能等内部 10s 超时 | 透传到来源查询；中 |
| 错误码 | 来源层 code 原样透传（`unconfigured`/`timeout`/`source_unavailable`），Typert 只透传 message | 文档与旧 `/v1` 错误码不再一一对应（文档已注明） | 保持现状，测试以 code 断言；低 |
| `run`/`target`/`history` 校验 | 已改为不 trim（`rawOptional`），空/带空格 module 被拒绝 | 与 Go 严格语义一致 | 已关闭 |

## 2. 数据与迁移

| 项 | 现状 | 风险 | 建议 |
| --- | --- | --- | --- |
| 真实旧 DB 迁移 | schema v1→v6 有单测（合成 schema），真实生产 DB 未在本轮迁移 | 生产卷里可能是 v4/v5 旧库，连续迁移路径未被真机证明 | 升级前在部署主机用备份副本演练 `Store.open` 并核对 `schema_migrations`；中高 |
| 时间戳精度 | 引擎写毫秒、脚本可带纳秒；查询边界用字符串比较 | 同一秒内 `.123456789Z` 与 `.123Z` 字典序可能错位（继承 Go 行为） | 统一写入精度（如毫秒）或查询前规范化；加边界测试；中 |
| 单写者约束 | 无进程锁；WAL 允许多连接 | 两个宿主共享 `dataDir` 时不会 fail-fast，可能交错写入 | 部署保证单实例；若要支持多实例再加锁；低 |
| 保留策略 | 365/30 天清理只在调度开启时执行（与 Go 一致） | `disableScheduler` 下 DB 持续增长 | 独立低频 retention timer，或文档明确“关闭调度需自行清理”；低中 |
| `config_snapshots.source_path` | 存仓库相对路径（如 `inventory.yaml`） | 与旧库字段含义一致，但外部脚本易误判为绝对路径 | docker-smoke 已按相对路径断言；文档注明；低 |

## 3. 安全边界

| 项 | 现状 | 风险 | 建议 |
| --- | --- | --- | --- |
| 宿主持有 SSH/kubeconfig + 子进程 | 已接受，缓解：只读挂载、uid 10002、inventory 白名单脚本、子进程不暴露 RPC/工具、只读根/cap_drop | 新增模块或脚本若接受外部参数，可能扩大边界 | 新增模块评审清单加入“参数只能来自 inventory 校验值”；保持 |
| 凭据注入 | 采集凭据与 `DEEPSEEK_API_KEY` 分开注入；密钥只走 env | 错误/日志若拼 URL 可能带 token（当前来源客户端不打印凭据） | 保持；新增来源时审查错误信息；低 |
| 容器加固 | 非 root、只读根、`cap_drop: ALL`、`no-new-privileges`、一次性 `volume-init` chown | 未在真实容器验证（docker-smoke 未跑） | 部署前必须跑 docker-smoke；高 |
| Secret/ConfigMap | 只读 metadata 代理，不把数据写入证据 | 代理路径白名单 `secrets|configmaps` 已限定 | 保持；中低 |

## 4. 部署与运维

| 项 | 现状 | 风险 | 建议 |
| --- | --- | --- | --- |
| `docker-smoke` | 本机无 Docker daemon，未执行 | 镜像构建、volume-init、容器内 typert 加载、只读根实际生效均未证明 | **部署前阻塞项**：在有 Docker 的机器执行；高 |
| 部署主机升级 | 未执行；`SSH_DIR` uid 需改 `10002:10001`，私钥 0600 | 升级后 ssh/kubectl 可能因权限失败；历史 DB 复用未演练 | 按 runbook 先备份卷、改 uid、再升级；高 |
| 镜像发布 | workflow 只发 harness；要求 digest/sha tag | 未验证新 workflow 的实际发布 | 合并后观察首次发布；中 |
| 回滚 | runbook 已改为单服务；`collector-data` 卷保留 | 旧 Go collector 镜像不再构建，回滚只能回到旧 tag | 保留旧镜像 tag 与卷备份；中 |
| 可观测性 | 引擎失败只在设置页/engine-status 可见 | 无告警/指标，夜间失败可能无人发现 | 后续可加 `/health` 或指标导出；低中 |

## 5. 性能与资源

| 项 | 现状 | 风险 | 建议 |
| --- | --- | --- | --- |
| SQLite 同步执行 | `DatabaseSync` 在事件循环上执行；历史/图查询可能较大 | 大 DB 下查询会阻塞 Web/WS 响应 | 用生产规模 DB 做基准；必要时把重查询移到 worker；中 |
| 巡检子进程 | 串行队列、单次 180s 超时、stdout/stderr 各 16 MiB 截断 | 单目标卡住会拖慢整轮（串行设计，与 Go 一致） | 保持；文档注明；低 |
| 保护刷新 | 15 分钟独立 ticker，失败写 unknown 不伪造 | 来源不可达时每 15 分钟重试一次 | 已有 `NESTWATCH_DISABLE_PROTECTION_REFRESH`；低 |
| 内存 | 投影按需构建、历史分页 | 当前数十节点规模无压力 | 保持；低 |

## 6. 测试与验证

| 项 | 现状 | 风险 | 建议 |
| --- | --- | --- | --- |
| 单元/契约测试 | 412 项（410 pass / 2 skip=对拍） | 覆盖面足够，但 skip 不能当通过 | 保持 |
| Go/TS 对拍 | Go 源码删除后无法复跑；golden 保留 | 历史“零差异”结论不可复现 | 保留资产与说明；低 |
| 旧 DB 迁移集成 | 缺真实旧库样本测试 | 生产迁移风险 | 用生产备份副本做一次性演练；中高 |
| 性能/并发 | 缺大 DB、并发请求测试 | 阻塞事件循环的规模未知 | 加基准；中 |
| 定时器正向路径 | 已测 `startProtectionRefresh` 周期与停止；engine 级“关闭调度仍刷新”仅手工验证 | 回归可能漏 | 补 engine 集成断言；低 |

## 7. 文档一致性

- 已同步：AGENTS、README、collector-api、implementation、实施进展、ops runbook、
  测试数（412）、dsh 版本（0.2.2-rc.3）、错误码、`inventory.state`、调度/保护开关。
- 历史文档仍保留 Go 时代描述（`docs/go-component-feasibility.md`、
  `docs/collection-service-dependency-extensibility-assessment.md`、
  `docs/tplink-module-and-cockpit-plan.md`、`checks/tplink/README.md` 部分段落）。
  它们记录当时事实，未改写；阅读时以 AGENTS 与源码为准。
- 私有配置库中的复核报告与 implementation 的“事件记录”保持一致。

## 8. 交付与流程

- 工作树包含 146 项改动：既有原生面板/工具卡/巡检清单的进行中改动 + 本次采集器并入。
  按 5 个提交拆分：巡检清单与 k8s、原生面板与工具卡、插件内采集引擎、单服务部署与删除 Go、
  文档与证据。
- 中间提交不保证各自独立通过门禁（改动在文件内交织）；**最终树**已通过 `mise run verify-ci`、
  `mise run inventory-check`、`mise run test-ui`、部署产物逐入口导入。
- 未提交密钥；`.env`、`web/dist`、`lib/` 等按 `.gitignore` 排除。

## 复核闭环（本轮已修复）

1. 部署产物缺运行时依赖（cordis/zod）→ 移入 dependencies，新增 `deploy-deps` 静态测试。
2. protection 刷新退化为 24h → 独立 15 分钟 ticker + 显式关闭开关。
3. service 目标异常被 overview 过滤 → 当前目标集合包含 services。
4. metrics/logs 未校验登记 selector → 精确校验并返回 `invalid_observability_selector`。
5. docker-smoke 断言错误、设置页未解包 RemoteResult、config-snapshot 未做派生清单校验、
   `EngineStatus.inventory` 缺 state、run/target/history trim 语义、tarball 陈旧、文档过期。
