# 插件自带巡检与可视化配置：设计

日期：2026-12-05。状态：已实施（服务端 + 客户端），验证边界见文末。

## 目标

- **插件自带巡检**：`@homelab/harness` 安装后不需要外部仓库、Docker 或独立采集服务；
  巡检脚本、默认 inventory 与生成器随插件分发。
- **可视化配置**：在 DeepSeek 桌面端或 Web 驾驶舱里编辑站点、节点、服务及其组件、
  可观测性 selector、保护任务与连线；表单为主，高级 YAML 兜底，AI 辅助生成草稿。
- **保存即生效**：保存时校验、原子写入、重新生成目标清单、热重载配置快照；无效配置不落盘。

## 资源与数据布局

```text
插件包 resources/                  # 构建时由 scripts/sync-resources.js 从仓库根复制
  inventory.yaml                   # 默认模板，来自仓库根 inventory.example.yaml（虚构示例）
  check.sh  lib/  checks/          # 巡检脚本与 shell 库；不含 checks/*/*.conf
dataDir/                           # $DSH_HOME/nestwatch（默认 ~/.dsh/nestwatch）
  collector.db                     # SQLite（schema homelab-inspector v1）
  workspace/
    inventory.yaml                 # 真实站点配置（首次用模板初始化，可视化编辑写这里，升级不覆盖）
    check.sh  lib/  checks/        # 每次启动从插件资源同步，升级即生效
    checks/<module>/*.conf         # 由 inventory 生成，保存配置时重写
    checks/fnos/systemd-ignore.conf      # 手写忽略规则（可选），仓库只提供 *.conf.example
    checks/scrutiny/ignored-devices.conf
```

仓库只提交虚构的 `inventory.example.yaml`；真实 inventory、忽略规则与验证证据保存在
私有配置库。在源码仓库直接运行根入口（`make check`、`./check.sh`、`mise run inventory-*`）时，
真实清单放在仓库根 `inventory.yaml`，生成的 conf 也写在仓库内，两者都被 `.gitignore` 忽略。

- 引擎启动：`prepareWorkspace()` 同步脚本 → 首次复制模板 inventory → 生成 conf →
  以 `workspace/` 为 repoRoot 打开快照、队列与执行器。
- DSH Desktop 与 DSH Web：未配置 `repoRoot` 时默认使用包内 `resources/`；workspace 落在
  `$DSH_HOME/nestwatch`。插件只在 DSH 宿主中运行，没有容器部署。

## 配置 API（Typert Remote）

| 方法 | 语义 |
| --- | --- |
| `config-read` | 返回当前 inventory YAML、来源（bundled/user）、version、digest、路径和 `providerForms` |
| `config-validate` | 不落盘校验；返回 `issues`、`changed`、将生成的 conf 预览、warnings |
| `config-save` | 校验 → 原子写 inventory → 重生成 conf → 热重载快照 → 审计；失败回滚 |
| `config-reset` | 恢复插件自带默认 inventory（走同一保存流程） |

- 写操作只由浏览器 UI 调用，**不注册为 Agent 工具**；生产模型仍只有只读工具。
- 路径限定在 workspace 内；校验失败不修改文件；保存失败恢复原 inventory 与 conf。
- 配置版本变化会发布新的 active 快照（`config_snapshots`/`config_audit` 记录）。

## 界面

- 驾驶舱新增“巡检配置”页（`panel-routes` 的 `config`）。
- 分区表单：站点 / 节点（含组件、坐标、可观测性 selector）/ 服务（含组件）/
  保护任务 / 连线与关系；行内增删改。
- 高级 YAML：原始文本编辑，与表单互转；解析失败只提示不覆盖。
- 校验反馈：字段错误列表、`changed`、生成文件数与 warnings；`ok && changed` 才可保存。
- 恢复默认：二次确认后调用 `config-reset`。
- AI 辅助：描述 → 启动 `homelab-config-draft` 会话（只挂 persona、无工具），提示词携带
  当前 inventory；模型输出 YAML 草稿（TODO 占位），用户粘贴到高级编辑器再校验保存。
  会话打开后提示词预填在输入框，按发送才会调用模型；不自动写入。

## 边界与未验证

- 可视化配置是 NestWatch 内部配置写，不是设备写操作；不改变 Agent 只读边界。
- 字段级错误目前来自服务端校验消息（单条），表单定位到分区的精度有限。
- 保护任务根据 `config-read` 返回的 `providerForms` 选择来源节点、限定服务目标、编辑专属参数和覆盖/排除对象。没有服务约束的目标保留自由文本。保留策略仍用高级 YAML 维护。
- 表单只接收注册表的字段名、控件类型、来源与目标约束、对象数量范围。保存前仍由服务端按同一份 provider 规则校验。切换 provider 需要移除不兼容参数时先确认。
- 未验证（2026-12-05）：桌面真机安装、真实设备巡检、生产旧库迁移。当时列出的容器冒烟已随容器部署删除。
