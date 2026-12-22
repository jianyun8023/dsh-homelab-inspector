# NestWatch Node.js / Go / Bash 技术决策

决策日期：2026-08-24
状态：已实施；本文替代此前的“Go 兼容实现、影子运行和迁移”设想。

## 结论

NestWatch 采用明确的三语言边界：

| 边界 | 技术 | 当前职责 |
| --- | --- | --- |
| Harness 集成和人机交互 | Node.js / JavaScript | DeepSeek Harness Host 插件、`trusted-host` RPC、只读 Agent 工具、Browser Bundle 与 UI |
| 受控、长期运行的基础设施服务 | Go | Collector 调度、队列、进程管理、JSONL 校验、SQLite、投影、Unix Socket API；预留 Action Executor 内部骨架 |
| 异构设备采集 | Bash 3.2 / POSIX sh | inventory 白名单内的 12 个 `checks/*/check.sh`，通过 SSH、kubectl 和 HTTP API 读取设备真值 |

旧 Node Collector 和 JavaScript contracts 已直接删除。当前阶段不提供旧数据库迁移、旧 API、旧环境变量、双写、影子运行或回退实现；旧 `collector.db` 必须删除后由 Go Collector 建立新库。

## 为什么这样划分

Node.js 留在 Harness 边界，因为 Cordis 插件、Tool Registry、Web RPC 和 Browser Bundle 都是其原生运行环境。把这一层跨进程改写为 Go 会制造额外桥接，并不能增强真值边界。

Go 承担 Collector，因为它适合单二进制常驻服务、串行状态机、进程组信号、context 超时、Unix Socket、SQLite 和多架构容器。Go 服务不接受任意命令，只能执行启动时从 `inventory.yaml` 严格解析出的模块和目标。

Bash 保留在采集边界，因为被采集设备包含 BusyBox ash、Debian dash、OpenWrt 等异构环境。远端仅需 POSIX sh，本地脚本仍可独立排障，也不需要分发多架构 Agent。

## 当前数据链路

```text
浏览器
  -> lab-proxy（HTTPS；当前入口尚未启用 Basic Auth）
  -> DeepSeek Harness（Node.js）
       -> trusted-host RPC
       -> /run/nestwatch/collector.sock（0660）
       -> Go Collector
            -> inventory 白名单
            -> check.sh --format=jsonl [target]
            -> SSH / kubectl / HTTP API
            -> 严格 JSONL 校验
            -> SQLite 与只读投影
```

生产 Agent 固定为 `homelab-readonly`，可调用五个登记的 Homelab 工具和一个只读 `web_search` 工具。
它没有 Shell、文件编辑、Web Fetch 或子 Agent 能力；Collector 也没有写基础设施的接口。

## Go Collector 已实现范围

- 启动时严格校验 `inventory.yaml`、站点/节点/连线、模块名、配置目标顺序、脚本路径和可执行权限。
- 全局单执行队列；当前任务不被抢占，结束后手动队列优先于定时队列。
- 启动后一小时内没有有效结果时补跑；之后按整点调度。
- 默认每模块 3 分钟超时；向整个进程组发送 TERM，2 秒后仍未退出则 KILL。
- stdout/stderr 分别最多采集 16 MiB，避免失控输出耗尽内存。
- 严格验证 JSONL 事件顺序、目标集合、字段类型、重复 `checkId`、汇总状态和进程退出码。
- SQLite 使用 CGO-free `modernc.org/sqlite`，只保留阶段一需要的表。
- 原始输出保留 30 天，结构化 run 保留 365 天；异常周期不依赖已清理 run 的外键。
- Collector 重启时将遗留 queued/running run 标记为 `collector_restarted`。
- Collector shutdown 时取消当前进程组并将剩余队列标记为 `collector_shutdown`。
- 通过 `/v1` Unix Socket HTTP API 提供健康、inventory、overview、节点详情、历史和只读巡检任务生命周期。

## 真值与失败语义

以下状态不能混淆：

- `check.status=fail`：设备指标真实失败。
- `target_end.error=ssh_unreachable`：本次采集链路失败。
- `run.status=failed`：Collector 执行、超时、契约或持久化失败。
- `stale=true`：结果缺失或超过两小时。

采集错误和无效 JSONL 会投影为 FAIL，但不会关闭或伪造恢复既有异常周期。STALE 只会把 OK/WARN 提升为 WARN，绝不能遮蔽已有 FAIL。

## Action Executor 边界

`internal/action` 只有不可外部调用的类型骨架：Registry、风险等级、审批验证、幂等、前置检查、执行、验证、回退和审计接口。当前没有：

- 注册 action；
- HTTP/RPC endpoint；
- 独立二进制或 Compose 服务；
- Harness 工具；
- 生产基础设施写权限。

因此当前合法闭环仍然是：

```text
观察 -> 诊断 -> 触发只读巡检 -> 验证结果 -> 留下审计数据
```

只有用户确认首批动作与安全模型后，才可以将类型化 action 接入生产链路；任意 Shell 永远不能成为接口。

## 版本与配置

- Go：`1.26.6`，由 `mise.toml` / `mise.lock` 锁定。
- Module：旧私有仓库的模块路径（Go 源码已删除）。
- YAML：`go.yaml.in/yaml/v3 v3.0.5`。
- SQLite：`modernc.org/sqlite v1.57.0`。
- Harness Node/pnpm 继续由 mise 锁定。

Collector 只识别：

| 环境变量 | 默认值 |
| --- | --- |
| `NESTWATCH_REPO_ROOT` | 当前工作目录 |
| `NESTWATCH_DATA_DIR` | `${repo}/web/.data` |
| `NESTWATCH_COLLECTOR_SOCKET` | `${data}/collector.sock` |
| `NESTWATCH_CHECK_TIMEOUT` | `3m` |
| `NESTWATCH_DISABLE_SCHEDULER` | 非 `1` 时启用 |

## 仍待真实验证

代码和自动测试通过不等于 Homelab 正常。当前入口已使用 HTTPS，Basic Auth 仍未启用；公网访问前必须先补齐认证设计。全部 inventory 真实目标的文本/JSONL、WARN/FAIL、超时和不可达路径仍需按范围持续验证。未连接设备前不得宣称当前基础设施正常或异常。
