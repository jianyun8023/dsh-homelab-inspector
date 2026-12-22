# DeepSeek Harness 公开案例调研

调研日期：2026-08-24

## 调研目标与范围

本次调研从互联网查找 DeepSeek Harness 的公开实践案例，优先关注 X 和 GitHub，并筛选对 NestWatch 以下目标有直接参考价值的内容：

- Harness 外部管控入口与远程访问安全。
- 生产运行态 Agent 的权限隔离、审计和可观测性。
- 开发态 Agent 的 Harness 插件迭代、自主进化和人工审查闭环。
- 阶段二异常诊断会话、跨会话知识和历史能力。
- 未来受控写操作的类型化工具、审批、验证和回退设计。

结论是：可核验的公开案例主要集中在 GitHub。X 的公开搜索索引很弱，直接访问帖子返回 403，且调研环境没有可用的登录态浏览器，因此未将无法读取的 X 帖子正文或回复作为事实依据。

## 总体结论

DeepSeek Harness 的官方扩展模型与 NestWatch 当前方向基本一致：业务能力通过插件、类型化工具、服务和事件接入，而不是修改 Agent Loop；Web UI 通过 Host/Browser Bundle 扩展；权限策略应由工具注册、执行门禁和独立 profile 保证。

目前最值得 NestWatch 参考的社区案例包括：

| 案例 | 实现内容 | 对 NestWatch 的价值 |
| --- | --- | --- |
| 官方 Examples | Headless、JSON-RPC、ACP、MCP Memory、Web Cordis、Web Schedule | 提供权威组合方式与扩展边界 |
| DSH Remote | 手机、桌面和 Web 远程访问，端到端加密，白名单 API | 最接近 NestWatch 的外部管控入口 |
| LoongSuite OTel | 将 Agent、LLM 和 Tool 生命周期导出为 OpenTelemetry | 可补强运行态 Agent 审计和性能观测 |
| Continual Evolve | 版本化、审计、人工审批、基准评估、确定性回滚 | 与 Harness 自主进化闭环高度吻合 |
| Robotic Harness | 类型化工具、风险等级、审批、预检、执行和证据包 | 可作为未来受控写操作的设计参考 |
| Diff Review | 在 Harness 内查看 diff、评论、暂存、提交和反馈给 Agent | 适合开发态 Agent 的人工审查门禁 |
| Side Chat | 从当前消息 fork 子会话，保留主会话并隔离支线讨论 | 可借鉴阶段二异常诊断会话 |
| Knowledge SQLite | SQLite FTS5 跨会话知识和模型工具 | 可保存运维知识，但不能充当状态真值源 |

## 官方案例与扩展机制

[官方 Examples](https://github.com/deepseek-ai/deepseek-harness/blob/master/examples/README.md) 提供以下可运行案例：

- `mcp-memory`：通过通用 MCP 客户端接入第三方记忆服务。
- `headless-agent`：一次性、非交互式 Agent，可输出机器可读结果。
- `jsonrpc-agent`：通过 Python SDK 和 JSON-RPC 驱动无人值守 Agent。
- `web-cordis`：Agent 可以检查和修改当前进程内的 Cordis 插件树。
- `web-schedule`：持久化、Session 级定时提醒。
- `acp-agent`：Agent Client Protocol 服务，支持会话、权限和取消。

[官方 Extension Cookbook](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/cookbook/extension-cookbook.md) 展示了以下扩展点：

- 使用 `tools/pre-execute` 实现权限门禁。
- 使用 `tools/result` 观察不可变的最终工具结果并形成审计。
- Tool、UI、Hook、MCP、Skill、Memory、Scheduled Task 等插件形态。
- UI 从 `session/event` 获取真实事件，并通过 `followup` 或 `steer` 驱动输入。
- 插件注册行为由 `ctx.effect` 管理，使卸载和热重载能够正确清理资源。

对 NestWatch 的直接启示：

- 当前 `trusted-host RPC + Browser Bundle + readonly tools` 的方向符合官方模型。
- 自主进化应修改 Harness 插件和配置层，不应修改 Agent Loop。
- 运行态 Agent 的权限限制不能只写在 prompt 中，必须由 preset、工具目录和执行门禁共同保证。
- Collector 数据契约应继续作为 UI 和 Agent 的只读真值边界。

## DSH Remote：外部管控入口参考

[liguobao/deepseek-harness-remote](https://github.com/liguobao/deepseek-harness-remote) 是目前与 NestWatch 外部管控目标最接近的社区案例。

其访问链路为：

```text
手机 / 桌面 / Remote Web
  <-> 认证、端到端加密通道
Remote Host Plugin
  <-> 白名单 Harness API
Harness 会话、权限、工具和工作区
```

值得参考的设计：

- Host 只建立出站连接，不要求暴露公网监听端口。
- 不提供直接 Shell、PTY、通用 Tool RPC 或远程桌面。
- 只转发白名单 Harness API。
- Server membership 和本地固定的对端身份必须同时通过。
- UI 明确显示在线、离线、Relay、降级等连接真值。
- 删除设备会撤销其凭据、成员关系和活跃连接。

对 NestWatch 的启示：

- 将来需要手机远程访问时，应设计能力受限的 Harness API 代理，而不是远程 Shell。
- 外部入口必须展示真实连接状态和权限状态。
- 远程层不得绕过原有 Harness preset 和审批流程。
- 当前 P0 仍应优先完成 Nginx 同机部署和真实端到端验证，不建议现在直接引入新的远程中继层。

该项目声明兼容 `dsh-v0.1.1-rc.2`，与 NestWatch 当前固定版本接近，但仍属于独立社区项目，不能将项目自述等同于生产安全证明。

## LoongSuite：Agent 可观测性与审计

[loongsuite/dsh-plugin](https://github.com/loongsuite/dsh-plugin) 将 Harness 原生事件转换为 OpenTelemetry GenAI trace：

```text
ENTRY
└── AGENT
    └── STEP
        ├── LLM
        └── TOOL
```

它记录 Agent turn/step、LLM 请求与重试、延迟、TTFT、token、工具调用、错误、取消和子 Agent 父子关系，并通过 OTLP 导出到兼容后端。项目默认关闭 prompt、源码、工具参数和工具结果正文采集，避免敏感内容默认流入外部观测系统。

NestWatch 可以先借鉴其数据模型，不必立即引入完整 OTel：

- 给运行态 Agent 增加结构化审计记录。
- 关联 Harness Session、turn、tool、Collector `runId`。
- 区分模型建议、工具请求、Collector 接受、实际完成结果。
- 内容采集默认关闭或严格脱敏。
- 后续确有需要时再评估 OTLP 导出。

这能为“UI、运行态 Agent 工具和 Collector 返回一致的 runId、时间、checkId 与状态真值”提供更完整的审计依据。

## Continual Evolve：自主进化参考

[ZK-Andy/dsh-continual-evolve](https://github.com/ZK-Andy/dsh-continual-evolve) 实现了版本化、可审计、可回滚的 Harness 状态进化机制。

其闭环为：

```text
从会话轨迹提出改进
  -> Schema 和范围校验
  -> 全局修改人工审批
  -> 原子写入、快照、版本和审计事件
  -> 固定基准评估
  -> 接受或确定性回滚
```

关键设计包括：

- 模型负责提出候选，代码负责保证安全属性。
- 本地状态和跨会话全局状态分离。
- 全局修改需要人工批准。
- 每次修改保留来源、证据和结果。
- 候选改进必须相对基线不退化。
- 回滚使用已生成的逆操作，不让模型重新猜测。
- 空状态不注入 prompt，避免无效 token 消耗。

NestWatch 应借鉴这种机制，而不是把插件直接装进生产 profile：

- UI 进化候选应绑定 commit 或 diff。
- 保存需求、变更、构建输出、测试结果和浏览器证据。
- 基准至少覆盖桌面、手机、无数据、Collector 不可用、FAIL 和 STALE。
- 只有全部门禁通过才标记为可审查候选。
- 人工接受后才允许进入后续部署流程。
- 生产 `homelab-readonly` preset 不得加载 evolution 工具。

## Robotic Harness：受控写操作参考

[dsh-robotic-harness](https://github.com/dingkaihu63/dsh-robotic-harness) 面向机器人和具身智能场景，提供大量类型化工具，并区分资产检查、仿真、故障注入、预检、请求审批、启动、暂停、安全取消、状态查询、完成和证据导出。

其 Python Worker 通过一次性子进程执行，Worker 失败不会直接导致 DSH 进程退出；实验结果保存 telemetry、报告和证据。

未来 NestWatch 获准实现受控写操作时，可以采用类似工具序列：

```text
service_restart_prepare
service_restart_request_approval
service_restart_execute
service_restart_verify
service_restart_finalize
```

每个动作至少应包含：

- 明确目标、动作类型和风险等级。
- 前置条件与预检。
- 审批 token 或操作单号。
- 幂等键、超时和并发策略。
- 执行后健康验证。
- 结构化证据和失败结果。
- 回退或不可回退阻断规则。

禁止把通用 `shell(command)` 简单包装后当作类型化工具。该项目自身也标记为早期 Demo、硬件覆盖有限，因此只适合借鉴设计。

## Diff Review：开发态审查工作台

[Civitasv/dsh-plugin-diff-review](https://github.com/Civitasv/dsh-plugin-diff-review) 在 Harness Web 中提供代码变更评审工作台，支持：

- 查看最后一轮、未暂存、已暂存、指定 commit 或分支的 diff。
- 单栏或双栏 diff。
- 文件和 hunk 级暂存、取消暂存和丢弃。
- 对 diff 行添加评论并集中反馈给 Agent。
- 显示本轮文件变更摘要。
- 提交和推送操作。

NestWatch 最值得借鉴的是开发态审查闭环：

```text
UI 需求
  -> Agent 修改
  -> 展示本轮 diff
  -> 构建、测试、浏览器证据
  -> 人工评论
  -> Agent 修订
  -> 人工接受
```

由于该插件具有丢弃、提交和推送等高权限能力，只能考虑开发 profile，绝不能进入 `homelab-readonly`。

## Side Chat：异常诊断会话参考

[AHGGG/dsh-side-chat](https://github.com/AHGGG/dsh-side-chat) 可以从选中的消息位置 fork 一个真实子 Session：子会话继承此前事件、模型配置、preset 和 workspace；主会话不切换；关闭时归档子 Session。

需要注意，子会话产生的文件和命令副作用是真实的，不会在关闭面板时自动回滚。因此 NestWatch 不能直接照搬开发态权限模型。

阶段二的 AI 异常诊断可以借鉴其支线会话概念，但应增加：

- 每个异常周期绑定一个诊断 Session。
- 绑定 anomaly ID、首次和最近 `runId`、目标和 `checkId`。
- 恢复后关闭该异常周期。
- 再次异常时创建新 Session。
- 生产诊断 Session 仍然只加载只读工具。
- 不继承开发态 workspace 和编辑能力。

## SQLite 跨会话知识

[NinjaSln-labs/dsh-plugins](https://github.com/NinjaSln-labs/dsh-plugins) 中的 `dsh-knowledge-sqlite` 使用 SQLite FTS5 trigram 索引实现跨会话知识检索，并通过 `ctx.knowledge` 和 `knowledge_*` 工具接入 Agent。

可以考虑用于：

- 保存设备手册摘要。
- 保存已经审核过的故障处理知识。
- 保存运维 SOP 和已知限制。
- 根据错误码或 `checkId` 检索相关知识。

不能用于：

- 生成或覆盖设备当前健康状态。
- 把历史经验当成实时采集结果。
- 在未引用 `runId` 和时间的情况下判断当前故障。
- 自动把模型结论写回 Collector 真值库。

## 对 NestWatch 的建议优先级

关于已经实施的 Node.js / Go / Bash 边界、Go Collector 和 Action Executor 安全边界，另见 [NestWatch 技术决策](go-component-feasibility.md)。

建议先吸收案例中的设计，不急于安装第三方插件：

1. 借鉴 DSH Remote 的白名单 API 和连接状态真值，完成真实外部访问验证。
2. 借鉴 LoongSuite，为运行态 Agent 增加 Session、Tool 和 `runId` 审计关联。
3. 借鉴 Continual Evolve，设计 UI 自主进化的版本、证据、基准、审批和回滚机制。
4. 借鉴 Diff Review，为开发态 Agent 输出可审查 diff 和完整验证证据。
5. 阶段二再采用 Side Chat 式异常周期诊断会话。
6. 受控写操作获得用户明确批准后，再采用 Robotic Harness 式类型化动作和审批状态机。

现阶段不建议：

- 不把社区插件直接装进生产 `homelab-readonly` profile。
- 不为了远程访问引入通用 Tool RPC、PTY 或 Shell。
- 不让自主进化自动部署生产。
- 不把记忆、AI 诊断或历史推断混入 Collector 当前状态真值。
- 不忽略版本兼容；社区插件针对的 Harness release candidate 版本并不一致。

## 生态与安全风险

官方 GitHub 已建立 [Show Your Plugins](https://github.com/deepseek-ai/deepseek-harness/discussions/categories/show-your-plugins) 分类，[`dsh-plugin` topic](https://github.com/topics/dsh-plugin) 也包含大量项目，但仓库标签、README 和安装成功不能证明插件质量或安全性。

社区已经发布一份[第三方插件安全审计讨论](https://github.com/deepseek-ai/deepseek-harness/discussions/454)。对 NestWatch 而言，所有第三方 Harness 插件都应按可执行代码对待：

- 审查源码、依赖、安装脚本和 profile patch。
- 锁定明确版本、tag 或 commit。
- 区分生产运行态和开发态 profile。
- 在隔离的 `DSH_HOME` 和测试环境验证。
- 验证真实 ToolRuntime 行为，而不是只验证 bundle 能组合或页面能打开。
- 检查工具注册、权限门禁、最终结果审计和卸载清理。
- 禁止把插件凭据、模型内容或基础设施秘密发送到未审核的第三方服务。

当前官方 npm `@deepseek-ai/dsh` 的 latest 为 `0.1.1-rc.2`，详见 [npm 版本页](https://www.npmjs.com/package/%40deepseek-ai/dsh?activeTab=versions)。Harness 仍是 Developer Preview，应继续固定版本并为升级执行完整构建、测试、浏览器和部署冒烟验证。

## X 调研限制

本次只确认到 [DeepSeek Harness 官方 X 发布帖](https://x.com/deepseek_ai/status/2087887408440164663) 的链接。由于 X 对非登录访问返回 403，公开搜索引擎也未返回足够的帖子正文，调研环境没有可用浏览器会话，因此：

- 未引用该帖子正文或回复中的具体说法。
- 未根据 X 的点赞、转发或作者声称判断案例成熟度。
- 未将无法回溯到 GitHub 原仓库的 X 项目列入案例结论。

后续如需补充 X 社区案例，应在可用的登录态浏览器中搜索 `"DeepSeek Harness"`、`dsh-plugin`、`@deepseek-ai/dsh`，再回到项目的 GitHub 原仓库核验源码、兼容版本、权限边界和测试证据。
