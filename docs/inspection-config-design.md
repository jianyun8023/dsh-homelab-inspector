# 插件自带巡检与可视化配置：设计

适用于 0.5.0，沿用 inventory v3 及现有数据库。详见[重构设计与验收矩阵](configuration-redesign-0.5.0.md)。

## 目标

- **插件自带巡检**：`dsh-homelab-inspector` 安装后不需要外部仓库、Docker 或独立采集服务；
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

## 从设备开始编辑

在设备详情或拓扑点“编辑此设备”，也可以在“巡检配置”中打开站点与设备、服务与集群、数据保护。接入向导可把设备、组件、上游关系和保护任务一起加入草稿。已登记的 ID 固定，使用连接与巡检页核对 SSH 别名、HTTP 地址和 Kubernetes context。改变展示地址不改变 SSH 身份。

任务表单按 provider 筛选来源和受约束的目标，支持覆盖与排除对象、RPO、保留策略和计划。仅在成员页变更集群归属。删除资源前需逐项处理强引用，自由文本不会跟随改名或迁移。

## 核对与应用

本窗口内切换页面会保留草稿。关闭窗口或刷新前请先导出。普通编辑按 YAML 原文范围修改，无法安全修改的结构转到高级 YAML。语法错误时可以保留原文继续修复。高级页还支持本地文件对比和无工具的 AI 草稿会话，提交对话前注意提示词包含清单。

校验不访问设备。“查看变更”按实际目标、保护任务、查询范围、资源和生成文件展示差异。风险项逐一确认后才可应用。服务端重新比对活动版本和磁盘原文摘要，拒绝覆盖其他修改。只改注释时可保存原文并保留语义版本。修改连接后可手动发起对应目标的只读巡检，保护任务结果需另看来源刷新。

## 恢复

- 变更历史按发布事件分页。比较历史版本后载入草稿，重新校验、核对并应用。历史只保存规范化语义，无法恢复旧注释或格式。需要原文时请提前导出。载入插件示例同样只产生草稿。
- 应用失败时恢复原文和受影响的派生文件。若恢复失败，暂停新采集并报告最后可用版本。若仅回读失败，重新读取核对版本，避免重复提交。
- 启动时工作区损坏但有可信快照，可在降级状态修复原文。没有可用快照时，先核对引擎设置中的路径，按[部署与回滚手册](ops-deployment-backup-upgrade-rollback.md)退出宿主、备份并用已审核的 v3 清单修复，保留数据库与手写规则。
- 五个配置方法见[采集引擎 API](collector-api.md)。只有 `config-save` 写配置，Agent 没有配置工具。插件不会同步私有仓库。
