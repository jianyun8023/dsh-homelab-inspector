# NestWatch 全面验证计划

日期：2026-12-05。目标：把“插件内采集引擎 + 可视化配置 + 宿主内运行”尚未覆盖的验证项逐项补齐，
每项都有可复现步骤、验收标准和证据归档；不以 fixture/截图替代真机结论。

> 2026-12-22 更新：容器部署路径已从仓库删除，插件只在 DSH 宿主中运行，生产是 DSH Desktop 的
> `desktop` profile。依赖容器的 V8 已改写，V9（容器冒烟）与 V10（镜像发布）已删除，新增 V20
> （DSH Desktop 安装冒烟）；V17/V18 改为按 [DSH Desktop 运行手册](ops-deployment-backup-upgrade-rollback.md)
> 执行。下文“进展”保留 2026-12-05 的记录。

## 进展（2026-12-05）

Phase A 与当时的 Phase B（容器冒烟，现已删除）已执行；各 Phase 的验证报告与站点记录保存在私有配置库。

- 已完成：V6（执行器输出上限）、V7（配置路径穿越）、V19（文档链接）、V14 部分（配置表单增删 +
  无效 YAML 校验）。当时还完成了容器冒烟与容器内工具集 dump，容器路径删除后这两项结论不再适用。
- 修复：验收脚本 dialog/定位稳定性；当时针对容器冒烟的修复已随容器路径删除。
- 第二轮（Phase A 剩余 + C + D 部分）：V1 调度补跑、V3 纳秒精度、V4 双引擎/并发、
  V5 真实生产规模库性能、V11 真实只读巡检、V12 真实 Prometheus/Loki/Scrutiny/TP-Link/Kubernetes
  来源、V13 TP-Link 真机、V2 真实生产库副本兼容。
- 仍待：V15/V16、V17/V18。V20 与改写后的 V8 在本文中没有执行记录。

## 0. 现状与原则

已覆盖（本地）：

- 436 项单元/契约测试（434 pass / 2 skip=Go 对拍），覆盖 store/schema v1→v6、inventory、
  JSONL v2、projection、sources（mock）、executor/runner、config-snapshot、config API、
  workspace、config-model、部署依赖与包装。
- `mise run test-ui`：桌面/手机、暗色、P0 边界、真实引擎投影、巡检配置页渲染与保存禁用。
- 浏览器手工验收：ego lite 完成配置页全流程（读/改/保存/持久化/YAML/重置）与设置页；
  Chrome + magpie 完成 AI 草稿（草稿经服务端校验）。
- 独立 reviewer 两轮复核（4 个阻塞项已关闭）。

原则：

1. 只读验证不写设备；任何写操作（部署、重启、恢复）必须先获得明确授权。
2. 每项验证记录环境、命令、时间、runId/checkId 或版本摘要；失败就是失败，不用 fixture 冒充。
3. 外部依赖（设备网络、DSH Desktop 环境）不可用时标记“阻塞”，不标“通过”。

## 1. 覆盖矩阵与缺口

| ID | 维度 | 现状 | 缺口 | 验证方式 | 前置 | 验收标准 | 优先级 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| V1 | 引擎生命周期 | 单测覆盖 start/stop/失败/配置热重载 | 重启恢复、运行中 dispose、调度补跑/整点/保留策略定时器未做集成验证 | 引擎级集成测试（真实 SQLite + fixture 脚本 + mock 时钟/timer） | 无 | 重启后 queued/running 正确收敛；dispose 中止子进程；补跑/整点/24h 保留各触发一次 | P0 |
| V2 | 旧库拒绝 | `test/collector/store.test.js` 覆盖：非本版本创建的库（含 NestWatch v6）一律拒绝且文件不被改写 | 不再提供迁移，旧库不导入 | 用旧库副本在临时目录 `Store.open`，确认报错且文件字节不变 | 旧库备份副本 | 显式报错，文件 SHA-256 不变 | P1 |
| V3 | 时间戳/精度边界 | normalize 修复 + 基本测试 | 毫秒/纳秒混合、同秒边界、跨时区 | 表驱动测试：写入不同精度 observed_at，查询边界前后各 1ms | 无 | 不丢行、不误判 stale；边界用例全绿 | P0 |
| V4 | 单写者/并发 | 无 | 两个引擎共享 dataDir；并发 RPC | 双进程打开同一 DB + 20 并发 overview/history/config-read | 无 | 第二个进程明确失败或加锁；并发无错误、P95 延迟记录 | P1 |
| V5 | 大库性能 | 无基准 | 100k runs/1M 事件下启动、overview、history、graph | 生成器造 100k runs，测冷启动/查询/内存；记录基线 | 无 | 冷启动 < 5s、overview < 300ms、history 80 < 800ms（开发机基线） | P1 |
| V6 | 执行器边界 | 超时/取消/正常路径 | 16 MiB 输出截断、超长输出不阻塞、脚本退出码映射 | 新增 executor 测试（大输出、SIGKILL、编码） | 无 | 截断且进程继续被读取；退出码/error 正确 | P0 |
| V7 | 配置保存原子性 | 单测覆盖保存/回滚 | 保存时运行中队列、并发保存、磁盘只读、路径穿越 | 注入只读目录/并发 save/恶意 conf 路径 | 无 | 失败回滚、无半写、路径逃逸被拒绝 | P0 |
| V8 | 安全边界 | bundle preset 测试、boundary 测试 | 已安装插件的 profile 中 `homelab-readonly` 实际加载的工具、密钥泄漏扫描 | 在 desktop profile 中用 `homelab-readonly` 会话核对模型工具清单 + `grep` 日志与数据目录中的密钥 | DSH Desktop | 只有 persona、仅搜索 Web 与 Homelab 只读工具，无 shell/fs/编辑/Web Fetch/子 Agent/后台作业；无密钥进日志 | P0 |
| V11 | 真实巡检（只读） | 未执行 | 11 个模块 × 真实目标、JSONL v2、退出码、不可达/超时 | `make check` + 各模块 `--format=jsonl` | 设备网络 + 只读授权 | 每个目标有结论/显式 error；无写操作；证据含 runId/时间 | P0 |
| V12 | 真实来源 | mock 单测 | Scrutiny/Prometheus/Loki/PBS/ArgoCD/Reflector 真实查询 | 真实来源只读查询，记录 warnings/truncated/complete | 凭据 + 只读授权 | 查询成功或显式失败；不伪造 complete | P1 |
| V13 | TP-Link 真实 API | fixture 单测 | 真机登录/加密/采集 | 真实 TP-Link 只读采集一次 | 设备密码 + 授权 | 返回真实设备信息；失败有显式 error | P2 |
| V14 | UI 全分区 | 配置页渲染 + 名称编辑 | 每个分区增删改、校验错误、YAML 失败、重置、移动/暗色 | Playwright 扩展：7 分区操作 + 错误注入 | 无 | 每分区可编辑并保存；错误可见；390px 无溢出 | P0 |
| V15 | UI 失败/空态 | 部分覆盖 | 引擎 failed、inventory 无效、config API 失败 | 注入失败 fixture + 浏览器断言 | 无 | 显式错误，不显示伪造正常 | P1 |
| V16 | AI 草稿 | 手工 Chrome 验证 | 自动化验收（草稿可解析）、多模型、Ego 崩溃 | 脚本化：点草稿→发送→提取 YAML→服务端校验；记录模型/耗时 | magpie | 草稿可解析且保留原配置；失败有明确提示 | P1 |
| V17 | 升级/回滚 | 本文无执行记录 | DSH Desktop 备份→升级→验证→回滚 | 按运行手册第 5–7 节执行 | 维护窗口授权 | 升级后 engine ready、数据目录复用、SSH 可用；回滚可恢复 | P0 |
| V18 | 备份恢复 | 本文无执行记录 | 数据目录与 profile 文件备份/恢复、恢复后数据一致 | 退出应用后备份 `~/.dsh/nestwatch` 与 profile 的 `package.json`、`pnpm-lock.yaml`、`cordis.patch.yml`，恢复后核对 | 维护窗口授权 | run 数/异常/ack 一致 | P1 |
| V19 | 文档一致性 | 已同步 | 命令/路径/边界随实现漂移 | 脚本核对文档中的命令/路径存在 | 无 | 引用路径全部存在；命令可执行 | P2 |
| V20 | DSH Desktop 安装冒烟 | 本文无执行记录 | CLI 与设置页安装、首次启动建库、workspace 初始化、宿主工具与 SSH 可用 | 按运行手册第 3 节在 desktop profile 安装 tgz，查看 设置 → NestWatch 与 `~/.dsh/nestwatch`，手动触发一次只读巡检 | DSH Desktop + 只读授权 | engine ready；schema homelab-inspector v1；workspace 已初始化；巡检结果无缺少命令或主机密钥错误 | P0 |

V9（容器冒烟）与 V10（镜像发布）随容器部署删除，编号不再复用。

## 2. 分阶段执行计划

### Phase A（立即，无外部依赖，约 1–2 天）

- V1 引擎生命周期集成测试；V6 执行器边界；V7 配置保存原子性/路径穿越；V3 时间戳边界。
- V14 UI 全分区 Playwright 扩展（7 分区增删改、YAML 解析失败、重置、390px/暗色）。
- V19 文档路径核对脚本。
- 产出：新增测试 + Phase A 报告（归档到私有配置库）；`mise run verify-ci` 全绿。

### Phase B（需要 DSH Desktop，约半天）

原计划的容器冒烟与镜像发布已随容器部署删除。这一阶段改为在 DSH Desktop 上执行：

- V20 安装冒烟：按运行手册第 3 节安装 tgz，核对 `homelab/engine-status`、数据目录与 schema，
  并手动触发一次只读巡检。
- V8 在 desktop profile 中核对 `homelab-readonly` 实际加载的模型工具，扫描日志中的密钥。
- 产出：安装包版本、`engine-status` 只读响应、工具清单记录。

### Phase C（需要只读设备/来源授权，约 1 天）

- V11 全量只读巡检（11 模块），逐目标 JSONL v2 + 退出码 + 不可达/超时；
- V12 真实 Scrutiny/Prometheus/Loki/Protection 查询（记录 warnings/truncated）；
- V13 TP-Link 真机一次。
- 产出：每模块证据（runId、时间、checkId、原始 JSONL 摘要），明确“只读、未写入”。

### Phase D（需要 DSH Desktop 维护窗口，约半天）

- V2 生产 DB 副本迁移演练；V17 备份→升级→验证→回滚；V18 恢复演练；V4/V5 在生产规模下复测。
- 产出：升级/回滚记录、DB 行数与版本核对、回滚后服务状态。

### Phase E（可选，约 0.5 天）

- V16 AI 草稿自动化（多模型、耗时、失败提示）；ego lite 崩溃跟踪（升级 ego lite 后复测）；
  V15 失败态 UI；V12 复测。

## 3. 需要用户提供/授权

1. **DSH Desktop 环境**：可安装插件的 desktop profile，用于 Phase B。
2. **只读巡检授权**：明确允许对 inventory 全部目标执行只读 `check.sh`（会访问设备/来源，
   不写配置）；以及 Scrutiny/Prometheus/Loki 凭据可用。
3. **DSH Desktop 维护窗口**：授权退出应用、备份数据目录与 profile 文件、安装新版本，必要时回滚。

## 4. 证据与退出条件

- 每个 Phase 结束在私有配置库归档一份报告：环境、命令、结果、失败项、未验证项；
  截图/JSONL 摘要按需归档。含站点信息的证据不提交到本仓库。
- Phase A 完成即更新 `mise run verify-ci` 覆盖；Phase B–D 的结论必须标注环境边界，
  不得用本地 fixture 替代真机或 DSH Desktop 上的结论。
- 全部 P0 项通过（或明确阻塞并记录）后，才可把“生产升级完成”登记为完成。
